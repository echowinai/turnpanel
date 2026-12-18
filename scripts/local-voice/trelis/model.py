"""MLX port of the Trelis streaming TTS tick: talker step, code predictor, and stateful audio decoder.

One 80 ms tick is a single lazily built graph (talker step, first-codebook sampling, 15 residual
codebooks, waveform decode), so it can be compiled and evaluated once per frame on Apple silicon.
"""

from __future__ import annotations

import mlx.core as mx
import mlx.nn as nn

CPU = mx.default_device() == mx.cpu
NEG_INF = float("-inf")


def _rot(x: mx.array) -> mx.array:
    half = x.shape[-1] // 2
    return mx.concatenate([-x[..., half:], x[..., :half]], axis=-1)


def _rope(pos: mx.array, inv_freq: mx.array, dtype) -> tuple[mx.array, mx.array]:
    """pos: scalar or [L] -> cos, sin of shape [head_dim] or [L, head_dim]."""
    freqs = pos.astype(mx.float32)[..., None] * inv_freq
    emb = mx.concatenate([freqs, freqs], axis=-1)
    return mx.cos(emb).astype(dtype), mx.sin(emb).astype(dtype)


class RMSNorm(nn.Module):
    def __init__(self, dims: int, eps: float) -> None:
        super().__init__()
        self.weight = mx.ones((dims,))
        self.eps = eps

    def __call__(self, x: mx.array) -> mx.array:
        return mx.fast.rms_norm(x, self.weight, self.eps)


class Attention(nn.Module):
    """Qwen3 attention: per-head q/k RMSNorm, RoPE, grouped-query attention."""

    def __init__(
        self, dim: int, heads: int, kv_heads: int, head_dim: int, eps: float
    ) -> None:
        super().__init__()
        self.heads, self.kv_heads, self.head_dim = heads, kv_heads, head_dim
        self.groups = heads // kv_heads
        self.scale = head_dim**-0.5
        self.q_proj = nn.Linear(dim, heads * head_dim, bias=False)
        self.k_proj = nn.Linear(dim, kv_heads * head_dim, bias=False)
        self.v_proj = nn.Linear(dim, kv_heads * head_dim, bias=False)
        self.o_proj = nn.Linear(heads * head_dim, dim, bias=False)
        self.q_norm = RMSNorm(head_dim, eps)
        self.k_norm = RMSNorm(head_dim, eps)

    def qkv(self, x: mx.array, cos: mx.array, sin: mx.array):
        b, length, _ = x.shape
        q = self.q_norm(
            self.q_proj(x).reshape(b, length, self.heads, self.head_dim)
        ).transpose(0, 2, 1, 3)
        k = self.k_norm(
            self.k_proj(x).reshape(b, length, self.kv_heads, self.head_dim)
        ).transpose(0, 2, 1, 3)
        v = (
            self.v_proj(x)
            .reshape(b, length, self.kv_heads, self.head_dim)
            .transpose(0, 2, 1, 3)
        )
        q = q * cos + _rot(q) * sin
        k = k * cos + _rot(k) * sin
        return q, k, v

    def attend(
        self, q: mx.array, k: mx.array, v: mx.array, mask: mx.array | None
    ) -> mx.array:
        """q [B, H, L, hd]; k, v [B, KV, S, hd]; mask additive [L, S] or [1, S]."""
        b, _, length, hd = q.shape
        g = self.groups
        act = q.dtype
        if k.dtype != act:
            q = q.astype(k.dtype)
            mask = mask.astype(k.dtype) if mask is not None else None
        # Heads 2i and 2i+1 share key/value head i, so fold the group into the query length.
        qg = q.reshape(b, self.kv_heads, g * length, hd)
        if mask is not None and mask.shape[0] != 1:
            mask = mx.concatenate([mask] * g, axis=0)
        out = mx.fast.scaled_dot_product_attention(
            qg, k, v, scale=self.scale, mask=mask
        )
        out = (
            out.reshape(b, self.heads, length, hd)
            .transpose(0, 2, 1, 3)
            .reshape(b, length, self.heads * hd)
        )
        return self.o_proj(out.astype(act))


class MLP(nn.Module):
    def __init__(self, dim: int, hidden: int) -> None:
        super().__init__()
        self.gate_proj = nn.Linear(dim, hidden, bias=False)
        self.up_proj = nn.Linear(dim, hidden, bias=False)
        self.down_proj = nn.Linear(hidden, dim, bias=False)

    def __call__(self, x: mx.array) -> mx.array:
        return self.down_proj(nn.silu(self.gate_proj(x)) * self.up_proj(x))


class Layer(nn.Module):
    def __init__(
        self,
        dim: int,
        hidden: int,
        heads: int,
        kv_heads: int,
        head_dim: int,
        eps: float,
    ) -> None:
        super().__init__()
        self.self_attn = Attention(dim, heads, kv_heads, head_dim, eps)
        self.mlp = MLP(dim, hidden)
        self.input_layernorm = RMSNorm(dim, eps)
        self.post_attention_layernorm = RMSNorm(dim, eps)


class TrelisTTS(nn.Module):
    def __init__(self, cfg: dict) -> None:
        super().__init__()
        t = cfg["talker_config"]
        c = t["code_predictor_config"]
        self._cfg = cfg
        self.dim = t["hidden_size"]
        self.vocab = t["vocab_size"]
        self.cp_vocab = c["vocab_size"]
        self.n_groups = t["num_code_groups"]
        self.codec_eos = t["codec_eos_token_id"]
        self.talker_layers = [
            Layer(
                self.dim,
                t["intermediate_size"],
                t["num_attention_heads"],
                t["num_key_value_heads"],
                t["head_dim"],
                t["rms_norm_eps"],
            )
            for _ in range(t["num_hidden_layers"])
        ]
        self.talker_norm = RMSNorm(self.dim, t["rms_norm_eps"])
        self.codec_head = nn.Linear(self.dim, self.vocab, bias=False)
        self.cp_layers = [
            Layer(
                c["hidden_size"],
                c["intermediate_size"],
                c["num_attention_heads"],
                c["num_key_value_heads"],
                c["head_dim"],
                c["rms_norm_eps"],
            )
            for _ in range(c["num_hidden_layers"])
        ]
        self.cp_norm = RMSNorm(c["hidden_size"], c["rms_norm_eps"])
        self.cp_heads = [
            nn.Linear(c["hidden_size"], self.cp_vocab, bias=False)
            for _ in range(self.n_groups - 1)
        ]
        # Plain arrays, filled by load_weights: projected text embeddings, codec embeddings, decoder weights.
        self.text_table = mx.zeros((1, self.dim))
        self.codec_embedding = mx.zeros((1, self.dim))
        self.cp_embedding = mx.zeros((self.n_groups - 1, 1, self.dim))
        self.dec = {}
        self._inv_freq = 1.0 / (
            t["rope_theta"]
            ** (mx.arange(0, t["head_dim"], 2).astype(mx.float32) / t["head_dim"])
        )
        self._cp_inv_freq = 1.0 / (
            c["rope_theta"]
            ** (mx.arange(0, c["head_dim"], 2).astype(mx.float32) / c["head_dim"])
        )
        sup = [
            i >= self.vocab - 1024 and i != self.codec_eos for i in range(self.vocab)
        ]
        self._sup_with_eos = mx.array(sup)
        self._sup_no_eos = mx.array(
            [s or i == self.codec_eos for i, s in enumerate(sup)]
        )
        self._dec_inv_freq = 1.0 / (
            10000.0 ** (mx.arange(0, 64, 2).astype(mx.float32) / 64)
        )

    @property
    def dtype(self):
        """Activation dtype. Always float32: one code-predictor activation reaches 1e5, beyond half precision."""
        return mx.float32

    @property
    def cache_dtype(self):
        return self.codec_embedding.dtype

    # ----- talker -----

    def embed_codes(self, codes: mx.array) -> mx.array:
        """codes [..., 16] -> summed embeddings [..., D]."""
        out = self.codec_embedding[codes[..., 0]]
        for i in range(self.n_groups - 1):
            out = out + self.cp_embedding[i][codes[..., i + 1]]
        return out.astype(mx.float32)

    def talker_prefill(self, x: mx.array, ks: list, vs: list, start: int):
        """Run [1, L, D] through the talker, writing keys/values at [start, start+L). Returns (h, ks, vs)."""
        length = x.shape[1]
        end = start + length
        cos, sin = _rope(mx.arange(start, end), self._inv_freq, x.dtype)
        qpos = mx.arange(start, end)[:, None]
        kpos = mx.arange(end)[None, :]
        mask = mx.where(kpos <= qpos, 0.0, NEG_INF).astype(x.dtype)
        ks, vs = list(ks), list(vs)
        for i, layer in enumerate(self.talker_layers):
            q, k, v = layer.self_attn.qkv(layer.input_layernorm(x), cos, sin)
            ks[i] = mx.concatenate(
                [ks[i][:, :, :start], k.astype(ks[i].dtype), ks[i][:, :, end:]], axis=2
            )
            vs[i] = mx.concatenate(
                [vs[i][:, :, :start], v.astype(vs[i].dtype), vs[i][:, :, end:]], axis=2
            )
            x = x + layer.self_attn.attend(
                q, ks[i][:, :, :end], vs[i][:, :, :end], mask
            )
            x = x + layer.mlp(layer.post_attention_layernorm(x))
        return self.talker_norm(x), ks, vs

    def talker_step(self, x: mx.array, ks: list, vs: list, pos: mx.array):
        """One token [1, 1, D] at position `pos` (int32 scalar array) over fixed-capacity caches."""
        cap = ks[0].shape[2]
        slots = mx.arange(cap)
        write = (slots == pos)[None, None, :, None]
        mask = mx.where(slots <= pos, 0.0, NEG_INF).astype(x.dtype)[None, :]
        cos, sin = _rope(pos, self._inv_freq, x.dtype)
        new_k, new_v = [], []
        for i, layer in enumerate(self.talker_layers):
            q, k, v = layer.self_attn.qkv(layer.input_layernorm(x), cos, sin)
            kc = mx.where(write, k.astype(ks[i].dtype), ks[i])
            vc = mx.where(write, v.astype(vs[i].dtype), vs[i])
            new_k.append(kc)
            new_v.append(vc)
            x = x + layer.self_attn.attend(q, kc, vc, mask)
            x = x + layer.mlp(layer.post_attention_layernorm(x))
        return self.talker_norm(x), new_k, new_v

    # ----- code predictor -----

    def predict_residual(
        self, h: mx.array, c0_emb: mx.array, force: mx.array | None = None
    ):
        """Greedy codebooks 1..15 from the talker state. Returns (codes [15], summed embedding [1, 1, D]).

        `force` (15 codes) feeds given codes forward while still reporting the predictions, for evaluation.
        """
        dt = h.dtype
        cos_all, sin_all = _rope(mx.arange(self.n_groups + 1), self._cp_inv_freq, dt)
        x = mx.concatenate([h, c0_emb], axis=1)
        mask = mx.array([[0.0, NEG_INF], [0.0, 0.0]]).astype(dt)
        ks, vs = [], []
        for layer in self.cp_layers:
            q, k, v = layer.self_attn.qkv(
                layer.input_layernorm(x), cos_all[0:2], sin_all[0:2]
            )
            ks.append(k)
            vs.append(v)
            x = x + layer.self_attn.attend(q, k, v, mask)
            x = x + layer.mlp(layer.post_attention_layernorm(x))
        h_last = self.cp_norm(x[:, 1:2])
        codes = []
        total = c0_emb
        n_res = self.n_groups - 1
        for g in range(n_res):
            tok = mx.argmax(self.cp_heads[g](h_last)[0, 0], axis=-1)
            codes.append(tok)
            if force is not None:
                tok = force[g]
            x = self.cp_embedding[g][tok].reshape(1, 1, -1).astype(dt)
            total = total + x
            if g + 1 < n_res:
                p = 2 + g
                for i, layer in enumerate(self.cp_layers):
                    q, k, v = layer.self_attn.qkv(
                        layer.input_layernorm(x), cos_all[p], sin_all[p]
                    )
                    ks[i] = mx.concatenate([ks[i], k], axis=2)
                    vs[i] = mx.concatenate([vs[i], v], axis=2)
                    x = x + layer.self_attn.attend(q, ks[i], vs[i], None)
                    x = x + layer.mlp(layer.post_attention_layernorm(x))
                h_last = self.cp_norm(x)
        return mx.stack(codes), total

    # ----- sampling -----

    def sample_c0(
        self,
        logits,
        seen,
        gumbel,
        allow_eos,
        temperature: float,
        top_k: int,
        rep: float,
    ):
        logits = logits.astype(mx.float32)
        sup = mx.where(allow_eos, self._sup_with_eos, self._sup_no_eos)
        logits = mx.where(sup, NEG_INF, logits)
        if rep != 1.0:
            logits = mx.where(
                seen, mx.where(logits < 0, logits * rep, logits / rep), logits
            )
        if temperature <= 0.0:
            return mx.argmax(logits, axis=-1)
        logits = logits / temperature
        if 0 < top_k < logits.shape[-1]:
            kth = mx.min(mx.topk(logits, top_k, axis=-1), axis=-1, keepdims=True)
            logits = mx.where(logits < kth, NEG_INF, logits)
        return mx.argmax(logits + gumbel, axis=-1)

    # ----- audio decoder (stateful, one frame in, 1920 samples out) -----

    def decoder_init_state(self) -> dict:
        d, dt = self.dec, self.dec["qtable"].dtype
        z = lambda *s: mx.zeros(s, dtype=dt)  # noqa: E731
        st = {
            "step": mx.array(0, dtype=mx.int32),
            "tk": [z(1, 16, 72, 64) for _ in range(8)],
            "tv": [z(1, 16, 72, 64) for _ in range(8)],
            "pre": z(1, 2, 512),
            "up": [z(1, 6, 1024) for _ in range(2)],
            "din": z(1, 6, 1024),
            "trans": [],
            "res": [],
            "out": z(1, 6, 96),
        }
        for i, rate in enumerate((8, 5, 4, 3)):
            c = 1536 // (2 ** (i + 1))
            st["trans"].append(z(1, rate, c))
            st["res"].append([z(1, 6 * dil, c) for dil in (1, 3, 9)])
        assert d["dec_in_w"].shape[0] == 1536
        return st

    @staticmethod
    def _conv(x, state, w, b, dilation: int = 1):
        cat = mx.concatenate([state, x], axis=1)
        if CPU:
            # On Linux use BLAS for the small, dilated causal convolutions.
            windows = mx.concatenate(
                [
                    cat[:, i * dilation : i * dilation + x.shape[1], :]
                    for i in range(w.shape[1])
                ],
                axis=-1,
            )
            y = windows @ w.reshape(w.shape[0], -1).T
        else:
            y = mx.conv1d(cat, w, dilation=dilation)
        return y + b, cat[:, -state.shape[1] :, :]

    @staticmethod
    def _upsample(x, w, stride):
        if not CPU:
            return mx.conv_transpose1d(x, w, stride=stride)
        # The decoder uses either disjoint or half-overlapping windows.
        c, k, d = w.shape
        windows = (
            (x @ w.reshape(c * k, d).T)
            .reshape(1, x.shape[1], c, k)
            .transpose(0, 1, 3, 2)
        )
        if k == stride:
            return windows.reshape(1, -1, c)
        assert k == 2 * stride
        a, b = mx.split(windows, 2, axis=2)
        return mx.concatenate(
            [a[:, :1], a[:, 1:] + b[:, :-1], b[:, -1:]], axis=1
        ).reshape(1, -1, c)

    @staticmethod
    def _snake(x, a, ib):
        s = mx.sin(x * a)
        return x + ib * (s * s)

    def decoder_step(self, codes: mx.array, st: dict):
        """codes [16] int -> (wav [1920], new state)."""
        d = self.dec
        dt = d["qtable"].dtype
        idx = mx.clip(codes, 0, 2047) + mx.arange(16) * 2048
        h = mx.sum(d["qtable"][idx], axis=0).reshape(1, 1, 512)
        h, pre = self._conv(h, st["pre"], d["pre_conv_w"], d["pre_conv_b"])

        # Sliding-window transformer over the last 72 frames, held in a ring buffer.
        step = st["step"]
        slots = mx.arange(72)
        write = (slots == (step % 72))[None, None, :, None]
        mask = mx.where(slots > step, NEG_INF, 0.0).astype(dt)[None, :]
        cos, sin = _rope(step, self._dec_inv_freq, dt)
        h = h @ d["tf_in_w"].T + d["tf_in_b"]
        tk, tv = [], []
        for i in range(8):
            p = d["tf"][i]
            hn = mx.fast.rms_norm(h, p["n1"], 1e-5)
            q = (hn @ p["q"].T).reshape(1, 1, 16, 64).transpose(0, 2, 1, 3)
            k = (hn @ p["k"].T).reshape(1, 1, 16, 64).transpose(0, 2, 1, 3)
            v = (hn @ p["v"].T).reshape(1, 1, 16, 64).transpose(0, 2, 1, 3)
            q = q * cos + _rot(q) * sin
            k = k * cos + _rot(k) * sin
            kc = mx.where(write, k, st["tk"][i])
            vc = mx.where(write, v, st["tv"][i])
            tk.append(kc)
            tv.append(vc)
            a = mx.fast.scaled_dot_product_attention(q, kc, vc, scale=0.125, mask=mask)
            a = a.transpose(0, 2, 1, 3).reshape(1, 1, 1024) @ p["o"].T
            h = h + p["ls1"] * a
            hn = mx.fast.rms_norm(h, p["n2"], 1e-5)
            h = h + p["ls2"] * (
                (nn.silu(hn @ p["gate"].T) * (hn @ p["up"].T)) @ p["down"].T
            )
        h = mx.fast.rms_norm(h, d["tf_norm"], 1e-5) @ d["tf_out_w"].T + d["tf_out_b"]

        ups = []
        for i in range(2):
            u = d["up"][i]
            h = self._upsample(h, u["tc_w"], stride=2) + u["tc_b"]
            cat = mx.concatenate([st["up"][i], h], axis=1)
            ups.append(cat[:, -6:, :])
            length = h.shape[1]
            dw = u["dw_b"] + sum(
                cat[:, j : j + length, :] * u["dw_w"][j] for j in range(7)
            )
            y = mx.fast.layer_norm(dw, u["ln_w"], u["ln_b"], 1e-6)
            y = nn.gelu(y @ u["pw1_w"].T + u["pw1_b"]) @ u["pw2_w"].T + u["pw2_b"]
            h = h + u["gamma"] * y

        w, din = self._conv(h, st["din"], d["dec_in_w"], d["dec_in_b"])
        trans, res = [], []
        for i, rate in enumerate((8, 5, 4, 3)):
            blk = d["blk"][i]
            w = self._snake(w, blk["a"], blk["ib"])
            raw = self._upsample(w, blk["tc_w"], stride=rate)
            out_len = w.shape[1] * rate
            head = raw[:, :rate, :] + st["trans"][i]
            trans.append(raw[:, out_len : out_len + rate, :])
            w = mx.concatenate([head, raw[:, rate:out_len, :]], axis=1) + blk["tc_b"]
            rs = []
            for j, dil in enumerate((1, 3, 9)):
                r = blk["res"][j]
                y = self._snake(w, r["a1"], r["ib1"])
                y, s = self._conv(
                    y, st["res"][i][j], r["c1_w"], r["c1_b"], dilation=dil
                )
                rs.append(s)
                y = self._snake(y, r["a2"], r["ib2"])
                w = w + (y @ r["c2_w"].T + r["c2_b"])
            res.append(rs)
        w = self._snake(w, d["out_a"], d["out_ib"])
        w, out = self._conv(w, st["out"], d["out_w"], d["out_b"])
        new = {
            "step": step + 1,
            "tk": tk,
            "tv": tv,
            "pre": pre,
            "up": ups,
            "din": din,
            "trans": trans,
            "res": res,
            "out": out,
        }
        return mx.clip(w.reshape(-1), -1.0, 1.0), new

    # ----- the whole tick -----

    def tick(
        self,
        tid,
        prev_sum,
        ks,
        vs,
        pos,
        seen,
        gumbel,
        allow_eos,
        dec_state,
        *,
        temperature,
        top_k,
        rep,
    ):
        x = prev_sum + self.text_table[tid].reshape(1, 1, -1).astype(mx.float32)
        h, ks, vs = self.talker_step(x, ks, vs, pos)
        c0 = self.sample_c0(
            self.codec_head(h)[0, 0], seen, gumbel, allow_eos, temperature, top_k, rep
        )
        c0c = mx.clip(c0, 0, self.cp_vocab - 1)
        rest, total = self.predict_residual(
            h, self.codec_embedding[c0c].reshape(1, 1, -1).astype(mx.float32)
        )
        codes = mx.concatenate([c0c.reshape(1), rest]).astype(mx.int32)
        wav, dec_state = self.decoder_step(codes, dec_state)
        seen = mx.logical_or(seen, mx.arange(self.vocab) == c0)
        return c0, codes, total, wav, ks, vs, seen, dec_state


def load(model_dir: str) -> TrelisTTS:
    import json
    from pathlib import Path

    from mlx.utils import tree_unflatten

    root = Path(model_dir)
    meta = json.loads((root / "config.json").read_text())
    model = TrelisTTS(meta["model_config"])
    weights = mx.load(str(root / "weights.safetensors"))
    q = meta.get("quantization")
    if q:

        def choose(p, m):
            b = q["bits"].get(p.split(".")[0], 0)
            return (
                {"bits": b, "group_size": q["group_size"]}
                if isinstance(m, nn.Linear) and b
                else False
            )

        nn.quantize(model, class_predicate=choose)
    tree = tree_unflatten(list(weights.items()))
    model.dec = tree.pop("dec")
    model.update(tree)
    if CPU:
        # MLX CPU emulates the packed projections and half-precision decoder.
        # Expand once on load so every tick can use native SGEMM.
        from mlx.utils import tree_map, tree_map_with_path

        def unpack(_path, layer):
            if not isinstance(layer, nn.QuantizedLinear):
                return layer
            w = mx.dequantize(
                layer.weight,
                layer.scales,
                layer.biases,
                group_size=layer.group_size,
                bits=layer.bits,
            )
            linear = nn.Linear(w.shape[1], w.shape[0], bias=False)
            linear.weight = w.astype(mx.float32)
            mx.eval(linear.weight)
            return linear

        model.update_modules(
            tree_map_with_path(
                unpack, model.leaf_modules(), is_leaf=lambda x: isinstance(x, nn.Module)
            )
        )
        model.dec = tree_map(lambda x: x.astype(mx.float32), model.dec)
        model.codec_embedding = model.codec_embedding.astype(mx.float32)
    mx.eval(model.parameters())
    model.eval()
    return model
