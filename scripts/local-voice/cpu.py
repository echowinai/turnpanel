"""CPU adaptation of Cloudy’s Caramel-2 (Apache 2.0). Modified for PyTorch, int8 and streaming EQ."""

import json
import math
import re
from pathlib import Path

import numpy as np
import torch as t
import torch.nn.functional as F
from safetensors.torch import load_file
from tokenizers import Tokenizer

ROOT = Path(__file__).resolve().parent
WEIGHTS = ROOT / "weights"
VOICES = ("caramel-2-female", "caramel-2-male")
STYLES = {
    "normal": "",
    "thinking": "thoughtful and warm, speaking clearly with little pauses",
    "happy": "warm, smiling, cheerful tone",
    "excited": "joyful, warm and animated, speaking clearly at an easy pace",
    "serious": "serious, lower pitched, slow and restrained",
    "shout": "shouting loudly, projecting the voice over a long distance",
}
SCHEDULES = {
    "cosine125_180": ("cosine", 1.25, 1.80),
    "cosine130_185": ("cosine", 1.30, 1.85),
    "linear120_185": ("linear", 1.20, 1.85),
    "flat125": ("flat", 1.25, 1.25),
}
SAMPLE_RATE = 48000

BOS_ID = 1
AUDIO_START_ID = 101
PAUSE_TOKENS = {"<p:200>": 73442, "<p:500>": 73443, "<p:900>": 73444}
PAUSE_RE = re.compile("(" + "|".join(map(re.escape, PAUSE_TOKENS)) + ")")


# ---------------------------------------------------------------------------
# Tokenizer
# ---------------------------------------------------------------------------


class CaramelTokenizer:
    def __init__(self, path: Path):
        self._tok = Tokenizer.from_file(str(path))

    def encode(self, text: str) -> list[int]:
        text = re.sub(r"\s+", " ", text.strip())
        if not text:
            raise ValueError("Input text cannot be empty.")
        ids = [BOS_ID]
        for chunk in PAUSE_RE.split(text):
            if chunk in PAUSE_TOKENS:
                ids.append(PAUSE_TOKENS[chunk])
            elif chunk.strip():
                ids.extend(
                    self._tok.encode(chunk.strip(), add_special_tokens=False).ids
                )
        return ids


def _guidance_schedule(
    n_steps: int, name: str = "cosine125_180"
) -> tuple[np.ndarray, np.ndarray, int]:
    kind, lo, hi = SCHEDULES[name]
    t = np.linspace(1.0, 0.0, n_steps + 1, dtype=np.float32)
    t = t + (np.cos(math.pi / 2.0 * t) - 1.0 + t)
    zero = max(1, int((n_steps + 1) * 0.04))
    w = [0.0] * zero
    for i in range(n_steps - zero):
        u = i / max(1, n_steps - zero - 1)
        if kind == "cosine":
            u = (1.0 - math.cos(math.pi * u)) / 2.0
        elif kind == "flat":
            u = 0.0
        w.append(lo + (hi - lo) * u)
    return t, np.array(w, dtype=np.float32), zero


def snake(x, a):
    return x + (x * a).sin().square() / (a + 1e-9)


class Vocoder:
    def __init__(self):
        self.w = load_file(WEIGHTS / "vocoder.safetensors")
        for k, v in self.w.items():
            if k.endswith("up_w"):
                # Linear projection to two strides, followed by overlap-add.
                self.w[k] = v.transpose(0, 1).flatten(0, 1).contiguous().float()
            elif k.endswith("w3") or k == "in1.w":
                self.w[k] = v.float()
            elif v.ndim == 3 and v.shape[1] == 7:
                self.w[k] = v.transpose(1, 2).contiguous()

    def decode(self, x, state):
        w = self.w

        def causal(k, x, weight, b, d=1):
            n = 6 * d
            if k in state:
                x = t.cat([state[k], x], 1)
            else:
                x = F.pad(x, (0, 0, n, 0))
            state[k] = x[:, -n:].clone()
            return F.conv1d(
                x.transpose(1, 2), weight, b, dilation=d, groups=len(b)
            ).transpose(1, 2)

        x = causal("in", x.float(), w["in0.w"], w["in0.b"])
        x = F.linear(x.float(), w["in1.w"][:, 0]).float() + w["in1.b"]
        for i, s in enumerate([8, 6, 5, 2, 2, 2]):
            p = f"b{i}."
            x = snake(x * w[p + "sr_scale"] + w[p + "sr_bias"], w[p + "up_a"])
            z = F.linear(x.float(), w[p + "up_w"]).float().view(1, x.size(1), 2, s, -1)
            x = z[:, :, 0].contiguous()
            if i in state:
                x[:, 0] += state[i]
            x[:, 1:] += z[:, :-1, 1]
            state[i] = z[:, -1, 1].clone()
            x = x.flatten(1, 2) + w[p + "up_b"]
            for j, d in enumerate([1, 3, 9]):
                r = p + f"r{j}."
                y = causal(r, snake(x, w[r + "a0"]), w[r + "w1"], w[r + "b1"], d)
                x = (
                    x
                    + F.linear(snake(y, w[r + "a2"]).float(), w[r + "w3"][:, 0]).float()
                    + w[r + "b3"]
                )
        return (
            causal("out", snake(x, w["out.a"]), w["out.w"], w["out.b"])
            .tanh()
            .flatten()
            .numpy()
        )


def pack(w):
    scale = w.abs().amax(1).float().clamp_min(1e-8) / 127
    return (w.float() / scale[:, None]).round().char().T, scale


def mm(x, p):
    w, scale = p
    a = x.flatten(0, 1).float()
    s = a.abs().amax(1, keepdim=True).clamp_min(1e-8) / 127
    q = (a / s).round().char()
    # Some CPU backends lack PyTorch's int8 matrix kernel.
    if hasattr(t, "_int_mm") and t.backends.cpu.get_cpu_capability().startswith("AVX"):
        y = t._int_mm(q, w)
    else:
        y = q.float() @ w.float()
    return (y.float() * s * scale).to(x.dtype).view(*x.shape[:2], -1)


class SpeechEQ:
    """Keep filter history across 160 ms chunks. Start fresh for each line."""

    def __init__(self):
        from scipy.signal import butter, sosfilt

        self.filter = sosfilt

        # Cut sub-bass and gently reduce low-mid masking. Leave sibilants alone.
        def bell(hz, db, q):
            a = 10 ** (db / 40)
            w = 2 * math.pi * hz / SAMPLE_RATE
            alpha = math.sin(w) / (2 * q)
            b = -2 * math.cos(w)
            return np.array(
                [1 + alpha * a, b, 1 - alpha * a, 1 + alpha / a, b, 1 - alpha / a]
            ) / (1 + alpha / a)

        self.sos = np.vstack(
            [
                butter(2, 75, "highpass", fs=SAMPLE_RATE, output="sos"),
                bell(290, -2.8, 0.75),
                bell(2100, 1.2, 0.8),
            ]
        )
        self.state = np.zeros((len(self.sos), 2))

    def __call__(self, x):
        y, self.state = self.filter(self.sos, x, zi=self.state)
        return y.clip(-0.99, 0.99).astype(np.float32)


class Engine:
    def __init__(self, threads=6):
        t.set_num_threads(threads)
        SpeechEQ()  # Load filter dependency before the first request.
        self.tok = CaramelTokenizer(WEIGHTS / "tokenizer.json")
        self.voices = load_file(WEIGHTS / "voices.safetensors")
        self.voc = Vocoder()
        b = json.loads((WEIGHTS / "config.json").read_text())["backbone"]
        a = t.outer(
            t.arange(8192).float(),
            10000 ** (-t.arange(64) / 64) / t.tensor(b["rope_short_factor"]),
        ).repeat(1, 2)
        self.rope = a.cos(), a.sin()
        model = WEIGHTS / "model.safetensors"
        cache = WEIGHTS / "cpu-int8-v1.pt"
        if cache.exists() and cache.stat().st_mtime_ns >= model.stat().st_mtime_ns:
            self.w, self.layers = t.load(cache, mmap=True, weights_only=True)
            return
        self.w = w = {
            k.removeprefix("feat_decoder."): v for k, v in load_file(model).items()
        }
        self.layers = {}
        for name, n in [
            ("base_lm", 14),
            ("residual_lm", 4),
            ("feat_encoder.encoder", 12),
            ("estimator.decoder", 12),
        ]:
            layers = []
            for i in range(n):
                p = f"{name}.layers.{i}."

                def get(k):
                    return w.pop(p + k + ".weight")

                def fuse(prefix, keys):
                    return t.cat([get(prefix + k + "_proj") for k in keys])

                layers.append(
                    (
                        get("input_layernorm"),
                        fuse("self_attn.", "qkv"),
                        get("self_attn.o_proj"),
                        get("post_attention_layernorm"),
                        fuse("mlp.", ["gate", "up"]),
                        get("mlp.down_proj"),
                    )
                )
            self.layers[name] = [
                (a, pack(b), pack(c), d, pack(e), pack(f))
                for a, b, c, d, e, f in layers
            ]

        import tempfile

        with tempfile.NamedTemporaryFile(dir=WEIGHTS, delete=False) as tmp:
            t.save((w, self.layers), tmp)
            tmp.flush()
            Path(tmp.name).replace(cache)

    def linear(self, k, x):
        return F.linear(x, self.w[k + ".weight"], self.w.get(k + ".bias"))

    def stack(self, name, x, cache=None):
        B, L, _ = x.shape
        offset = cache[0][0].size(2) if cache else 0
        mask = (
            t.ones(L, L + offset, dtype=t.bool).tril(offset)
            if cache and L > 1
            else None
        )
        c, s = [a[offset : offset + L] for a in self.rope]

        def rotate(q):
            a, b = q.float().chunk(2, -1)
            return (q * c + t.cat([-b, a], -1) * s).to(q.dtype)

        def norm(x, w):
            return F.rms_norm(x, (x.size(-1),), w, 1e-5)

        for i, (na, qkv, o, nb, gu, down) in enumerate(self.layers[name]):
            z = mm(norm(x, na), qkv).view(B, L, 20, 128).transpose(1, 2)
            q, k, v = z.split([16, 2, 2], 1)
            if name != "residual_lm":
                q, k = rotate(q), rotate(k)
            if cache:
                k = t.cat((cache[i][0], k), 2)
                v = t.cat((cache[i][1], v), 2)
                cache[i] = (k, v)
            y = F.scaled_dot_product_attention(
                q, k.repeat_interleave(8, 1), v.repeat_interleave(8, 1), attn_mask=mask
            )
            x = x + mm(y.transpose(1, 2).reshape(B, L, -1), o)
            g, u = mm(norm(x, nb), gu).chunk(2, -1)
            x = x + mm(F.silu(g) * u, down)
        return norm(x, self.w[name + ".norm.weight"])

    @t.inference_mode()
    def stream(
        self,
        text,
        voice="female",
        tone="normal",
        steps=4,
        seed=None,
        *,
        eq=True,
        smooth=True,
    ):
        if seed is None:
            seed = 123 if voice == "female" else 201
        process = SpeechEQ() if eq else None
        from polish import Polish

        soften = Polish() if smooth and eq else None
        if steps < 2:
            raise ValueError("steps must be >= 2")
        lin = self.linear

        def cache(k):
            return list(zip(*(self.voices[f"caramel-2-{voice}.{k}{j}"] for j in "kv")))

        bc, rc = cache("b"), cache("r")
        ids = self.tok.encode((f"({STYLES[tone]})" if STYLES[tone] else "") + text) + [
            101
        ]
        if len(ids) > 4000:
            raise ValueError("Split into shorter sentences")
        h = self.stack("base_lm", self.w["base_lm.embed_tokens.weight"][ids][None], bc)
        r = self.stack(
            "residual_lm",
            lin("fusion_concat_proj", t.cat([h, t.zeros_like(h)], -1)),
            rc,
        )[:, -1:]
        h = h[:, -1:]
        times, ws, zero = _guidance_schedule(steps)

        def emb(k, val):
            a = 1000 * float(val) * t.exp(t.arange(512) * (-math.log(10000) / 511))
            x = t.cat((a.sin(), a.cos())).to(h.dtype)
            return lin(k + ".linear_2", F.silu(lin(k + ".linear_1", x)))

        dt = emb("estimator.delta_time_mlp", 0)
        table = [
            (emb("estimator.time_mlp", v) + dt).expand(2, 1, -1) for v in times[:-1]
        ]
        last = t.zeros(1, 4, 64, dtype=h.dtype)
        state = {}
        rng = t.Generator().manual_seed(seed)
        for i in range(min(4096, 6 * (len(ids) - 1) + 10)):
            mu = t.cat([lin("lm_to_dit_proj", h), lin("res_to_dit_proj", r)], 1)
            mu = t.cat([mu, t.zeros_like(mu)])
            cond = lin("estimator.cond_proj", last).expand(2, -1, -1)
            x = t.randn(1, 4, 64, generator=rng).to(h.dtype)
            for j in range(zero, steps):
                seq = t.cat(
                    [mu, table[j], cond, lin("estimator.in_proj", x).expand(2, -1, -1)],
                    1,
                )
                y = self.stack("estimator.decoder", seq)
                pos, neg = lin("estimator.out_proj", y[:, -4:]).float().chunk(2)
                base = neg * ((pos * neg).sum() / (neg.square().sum() + 1e-8))
                x = (
                    x
                    - float(times[j] - times[j + 1])
                    * (base + float(ws[j]) * (pos - base))
                ).to(h.dtype)
            last = x
            wav = self.voc.decode(x, state)
            wav = process(wav) if process else wav
            yield soften(wav) if soften else wav
            if i > 2 and lin("stop_head", F.silu(lin("stop_proj", h))).argmax().item():
                break
            cls = self.w["feat_encoder.special_token"][0]
            e = self.stack(
                "feat_encoder.encoder", t.cat([cls, lin("feat_encoder.in_proj", x)], 1)
            )
            e = lin("enc_to_lm_proj", e[:, :1])
            h = self.stack("base_lm", e, bc)
            h = lin(
                "fsq_layer.out_proj",
                (lin("fsq_layer.in_proj", h).tanh() * 9).round() / 9,
            )
            r = self.stack(
                "residual_lm", lin("fusion_concat_proj", t.cat([h, e], -1)), rc
            )
