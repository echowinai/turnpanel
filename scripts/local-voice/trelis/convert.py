"""Build Trelis weights with quantized transformers, projected text and audio codebooks."""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

import mlx.core as mx
import mlx.nn as nn
from mlx.utils import tree_flatten, tree_unflatten

from .model import TrelisTTS

ROOT = Path(__file__).resolve().parent.parent / "weights"


def conv_w(w: mx.array) -> mx.array:
    """torch Conv1d [out, in/groups, k] -> MLX [out, k, in/groups]."""
    return w.transpose(0, 2, 1)


def tconv_w(w: mx.array) -> mx.array:
    """torch ConvTranspose1d [in, out, k] -> MLX [out, k, in]."""
    return w.transpose(1, 2, 0)


def snake(d: dict, prefix: str) -> tuple[mx.array, mx.array]:
    return mx.exp(d[prefix + "alpha"]), 1.0 / (mx.exp(d[prefix + "beta"]) + 1e-9)


def convert_decoder(t: dict) -> dict:
    d = {
        k.removeprefix("decoder."): v for k, v in t.items() if k.startswith("decoder.")
    }
    tables = []
    for part, n in (("rvq_first", 1), ("rvq_rest", 15)):
        proj = d[f"quantizer.{part}.output_proj.weight"][:, :, 0]
        for i in range(n):
            cb = f"quantizer.{part}.vq.layers.{i}._codebook."
            emb = (
                d[cb + "embedding_sum"]
                / mx.maximum(d[cb + "cluster_usage"], 1e-5)[:, None]
            )
            tables.append(emb @ proj.T)
    out: dict = {
        "qtable": mx.concatenate(tables, axis=0),
        "pre_conv_w": conv_w(d["pre_conv.conv.weight"]),
        "pre_conv_b": d["pre_conv.conv.bias"],
        "tf_in_w": d["pre_transformer.input_proj.weight"],
        "tf_in_b": d["pre_transformer.input_proj.bias"],
        "tf_out_w": d["pre_transformer.output_proj.weight"],
        "tf_out_b": d["pre_transformer.output_proj.bias"],
        "tf_norm": d["pre_transformer.norm.weight"],
        "tf": [],
        "up": [],
        "dec_in_w": conv_w(d["decoder.0.conv.weight"]),
        "dec_in_b": d["decoder.0.conv.bias"],
        "blk": [],
    }
    for i in range(8):
        p = f"pre_transformer.layers.{i}."
        out["tf"].append(
            {
                "q": d[p + "self_attn.q_proj.weight"],
                "k": d[p + "self_attn.k_proj.weight"],
                "v": d[p + "self_attn.v_proj.weight"],
                "o": d[p + "self_attn.o_proj.weight"],
                "gate": d[p + "mlp.gate_proj.weight"],
                "up": d[p + "mlp.up_proj.weight"],
                "down": d[p + "mlp.down_proj.weight"],
                "n1": d[p + "input_layernorm.weight"],
                "n2": d[p + "post_attention_layernorm.weight"],
                "ls1": d[p + "self_attn_layer_scale.scale"],
                "ls2": d[p + "mlp_layer_scale.scale"],
            }
        )
    for i in range(2):
        p = f"upsample.{i}."
        out["up"].append(
            {
                "tc_w": tconv_w(d[p + "0.conv.weight"]),
                "tc_b": d[p + "0.conv.bias"],
                "dw_w": d[p + "1.dwconv.conv.weight"][:, 0, :].T,  # [7, C]
                "dw_b": d[p + "1.dwconv.conv.bias"],
                "ln_w": d[p + "1.norm.weight"],
                "ln_b": d[p + "1.norm.bias"],
                "pw1_w": d[p + "1.pwconv1.weight"],
                "pw1_b": d[p + "1.pwconv1.bias"],
                "pw2_w": d[p + "1.pwconv2.weight"],
                "pw2_b": d[p + "1.pwconv2.bias"],
                "gamma": d[p + "1.gamma"],
            }
        )
    for i in range(4):
        p = f"decoder.{i + 1}.block."
        a, ib = snake(d, p + "0.")
        blk = {
            "a": a,
            "ib": ib,
            "tc_w": tconv_w(d[p + "1.conv.weight"]),
            "tc_b": d[p + "1.conv.bias"],
            "res": [],
        }
        for j in range(3):
            r = f"{p}{j + 2}."
            a1, ib1 = snake(d, r + "act1.")
            a2, ib2 = snake(d, r + "act2.")
            blk["res"].append(
                {
                    "a1": a1,
                    "ib1": ib1,
                    "c1_w": conv_w(d[r + "conv1.conv.weight"]),
                    "c1_b": d[r + "conv1.conv.bias"],
                    "a2": a2,
                    "ib2": ib2,
                    "c2_w": d[r + "conv2.conv.weight"][:, :, 0],
                    "c2_b": d[r + "conv2.conv.bias"],
                }
            )
        out["blk"].append(blk)
    out["out_a"], out["out_ib"] = snake(d, "decoder.5.")
    out["out_w"] = conv_w(d["decoder.6.conv.weight"])
    out["out_b"] = d["decoder.6.conv.bias"]
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=str(ROOT / "trelis-src"))
    ap.add_argument("--tokenizer", default=str(ROOT / "decoder"))
    ap.add_argument(
        "--talker-bits", type=int, default=0, help="0 keeps float32 weights"
    )
    ap.add_argument("--cp-bits", type=int, default=0)
    ap.add_argument(
        "--head-bits",
        type=int,
        default=8,
        help="output heads, when anything is quantised",
    )
    ap.add_argument("--group-size", type=int, default=64)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    src = Path(args.src)
    cfg = json.loads((src / "config.json").read_text())
    t = mx.load(str(src / "model.safetensors"))
    dec = mx.load(str(Path(args.tokenizer) / "model.safetensors"))
    model = TrelisTTS(cfg)

    params: list[tuple[str, mx.array]] = []
    for prefix, mine in (
        ("talker.model.layers.", "talker_layers."),
        ("talker.code_predictor.model.layers.", "cp_layers."),
    ):
        for k, v in t.items():
            if k.startswith(prefix):
                params.append((mine + k.removeprefix(prefix), v))
    params.append(("talker_norm.weight", t["talker.model.norm.weight"]))
    params.append(("codec_head.weight", t["talker.codec_head.weight"]))
    params.append(("cp_norm.weight", t["talker.code_predictor.model.norm.weight"]))
    for i in range(15):
        params.append(
            (f"cp_heads.{i}.weight", t[f"talker.code_predictor.lm_head.{i}.weight"])
        )
    params.append(("codec_embedding", t["talker.model.codec_embedding.weight"]))
    params.append(
        (
            "cp_embedding",
            mx.stack(
                [
                    t[f"talker.code_predictor.model.codec_embedding.{i}.weight"]
                    for i in range(15)
                ]
            ),
        )
    )

    # Bake text_projection(text_embedding) into one [vocab, D] table.
    emb = t["talker.model.text_embedding.weight"]
    w1, b1 = (
        t["talker.text_projection.linear_fc1.weight"],
        t["talker.text_projection.linear_fc1.bias"],
    )
    w2, b2 = (
        t["talker.text_projection.linear_fc2.weight"],
        t["talker.text_projection.linear_fc2.bias"],
    )
    chunks = []
    for i in range(0, emb.shape[0], 8192):
        c = nn.silu(emb[i : i + 8192].astype(mx.float32) @ w1.T + b1) @ w2.T + b2
        mx.eval(c)
        chunks.append(c)
    params.append(("text_table", mx.concatenate(chunks, axis=0)))

    model.update(tree_unflatten(params))
    model.dec = convert_decoder(dec)
    del t, dec

    quant = None
    if args.talker_bits or args.cp_bits:
        bits = {
            "talker_layers": args.talker_bits,
            "cp_layers": args.cp_bits,
            "codec_head": args.head_bits,
            "cp_heads": args.head_bits,
        }

        def choose(p, m):
            b = bits.get(p.split(".")[0], 0)
            return (
                {"bits": b, "group_size": args.group_size}
                if isinstance(m, nn.Linear) and b
                else False
            )

        nn.quantize(model, class_predicate=choose)
        quant = {"bits": bits, "group_size": args.group_size}
        # Activations stay float32 (see model.dtype); lookup tables and the audio decoder go to half precision.
        half = lambda x: x.astype(mx.float16)  # noqa: E731
        model.text_table = half(model.text_table)
        model.codec_embedding = half(model.codec_embedding)
        model.cp_embedding = half(model.cp_embedding)
        from mlx.utils import tree_map

        model.dec = tree_map(half, model.dec)
    mx.eval(model.parameters())

    name = args.out or (f"t{args.talker_bits}-c{args.cp_bits}" if quant else "float32")
    out = ROOT / name
    out.mkdir(parents=True, exist_ok=True)
    mx.save_safetensors(
        str(out / "weights.safetensors"), dict(tree_flatten(model.parameters()))
    )
    (out / "config.json").write_text(
        json.dumps({"model_config": cfg, "quantization": quant}, indent=1)
    )
    from transformers import (
        AutoTokenizer,  # only to write tokenizer.json; run time uses `tokenizers`
    )

    tmp = out / "_tok"
    AutoTokenizer.from_pretrained(str(src), local_files_only=True).save_pretrained(
        str(tmp)
    )
    shutil.copy(tmp / "tokenizer.json", out / "tokenizer.json")
    shutil.rmtree(tmp)
    size = (out / "weights.safetensors").stat().st_size / 1e6
    print(f"{name}: {size:.0f} MB")


if __name__ == "__main__":
    main()
