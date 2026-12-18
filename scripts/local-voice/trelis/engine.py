"""Streaming session logic for the MLX port: voice snapshot, text lead-in, per-tick stepping, barge-in.

Follows the demo Space's Qwen3TTSDelayedStreamsMouth for the "icl_multiturn" layout: the reference
clip is pinned once as a completed first turn, each new turn starts from that snapshot, text tokens
are fed one per 80 ms tick while audio is produced `lead_frames` ticks behind.
"""

from __future__ import annotations

import collections
import json
import time
from dataclasses import dataclass
from pathlib import Path

import mlx.core as mx
import numpy as np

from . import model as M

FRAME = 1920
SR = 24_000


@dataclass
class Config:
    lead_frames: int = 3
    temperature: float = 0.80
    top_k: int = 50
    repetition_penalty: float = 1.05
    min_post_eos_frames: int = 2
    max_post_eos_frames: int = 160
    capacity: int = 512
    max_capacity: int = 1024
    keep_recent: int = 512
    compile: bool = True
    decode_audio: bool = True


@dataclass
class Voice:
    name: str
    ks: list
    vs: list
    pinned_len: int
    dec_state: dict
    first_codec: mx.array


class Engine:
    def __init__(self, model_dir: str | Path, config: Config | None = None) -> None:
        from tokenizers import Tokenizer

        self.dir = Path(model_dir)
        self.cfg = config or Config()
        self.model = M.load(str(self.dir))
        self.tok = Tokenizer.from_file(str(self.dir / "tokenizer.json"))
        raw = json.loads((self.dir / "config.json").read_text())["model_config"]
        self.raw = raw
        self.t = raw["talker_config"]
        self.tts_pad, self.tts_bos, self.tts_eos = (
            raw["tts_pad_token_id"],
            raw["tts_bos_token_id"],
            raw["tts_eos_token_id"],
        )
        self.dt = self.model.dtype
        self.cache_dt = self.model.cache_dtype
        c = self.cfg

        def fn(*args):
            return self.model.tick(
                *args,
                temperature=c.temperature,
                top_k=c.top_k,
                rep=c.repetition_penalty,
            )

        self._tick = mx.compile(fn) if c.compile else fn

    # ----- text -----

    def encode(self, text: str) -> list[int]:
        return self.tok.encode(text, add_special_tokens=False).ids

    def text_emb(self, ids: list[int]) -> mx.array:
        return self.model.text_table[mx.array(ids)][None].astype(self.dt)

    def codec_emb(self, ids: list[int]) -> mx.array:
        return self.model.codec_embedding[mx.array(ids)][None].astype(self.dt)

    # ----- voices -----

    def load_voice(self, path: str | Path, language: str = "english") -> Voice:
        z = np.load(str(path))
        m, t, dt = self.model, self.t, self.dt
        ref_codes = mx.array(z["ref_codes"])
        ref_text = [int(i) for i in z["ref_text_ids"]]
        spk = mx.array(z["speaker_embed"]).astype(dt).reshape(1, 1, -1)

        role = self.text_emb(
            [self.raw["im_start_token_id"], self.raw["assistant_token_id"], 198]
        )
        meta = mx.concatenate(
            [
                self.codec_emb(
                    [
                        t["codec_think_id"],
                        t["codec_think_bos_id"],
                        t["codec_language_id"][language],
                        t["codec_think_eos_id"],
                    ]
                ),
                spk,
                self.codec_emb([t["codec_pad_id"]]),
            ],
            axis=1,
        )
        text_meta = self.text_emb([self.tts_pad] * (meta.shape[1] - 1) + [self.tts_bos])
        base = mx.concatenate([role, text_meta + meta], axis=1)

        # Completed first turn: reference text paired with the reference audio codes, then a fresh turn header.
        ref_emb = m.embed_codes(ref_codes)[None]
        ref_codec = mx.concatenate(
            [
                self.codec_emb([t["codec_bos_id"]]),
                ref_emb,
                self.codec_emb([t["codec_eos_token_id"]]),
            ],
            axis=1,
        )
        n = ref_codec.shape[1]
        ids = ref_text[: n - 1] + [self.tts_eos]
        ids = ids + [self.tts_pad] * (n - len(ids))
        pin = mx.concatenate(
            [
                base,
                self.text_emb(ids) + ref_codec,
                self.text_emb([self.raw["im_end_token_id"], 198]),
                base,
            ],
            axis=1,
        )
        pinned_len = pin.shape[1]

        cap = self.cfg.capacity
        while pinned_len + 64 > cap:
            cap *= 2
        shape = (1, t["num_key_value_heads"], cap, t["head_dim"])
        ks = [
            mx.zeros(shape, dtype=self.cache_dt) for _ in range(t["num_hidden_layers"])
        ]
        vs = [
            mx.zeros(shape, dtype=self.cache_dt) for _ in range(t["num_hidden_layers"])
        ]
        _, ks, vs = m.talker_prefill(pin, ks, vs, 0)

        # Warm the audio decoder on the reference codes so the first generated frame continues the voice.
        st = m.decoder_init_state()
        step = mx.compile(m.decoder_step) if self.cfg.compile else m.decoder_step
        for i in range(ref_codes.shape[0]):
            _, st = step(ref_codes[i], st)
            mx.eval(st)
        mx.eval(ks, vs)
        return Voice(
            Path(path).stem, ks, vs, pinned_len, st, self.codec_emb([t["codec_bos_id"]])
        )

    def session(self, voice: Voice, seed: int | None = None) -> "Session":
        return Session(self, voice, seed)


class Session:
    """One conversation. `tick()` advances 80 ms and returns 1920 samples (silence while not speaking)."""

    def __init__(self, engine: Engine, voice: Voice, seed: int | None = None) -> None:
        self.e, self.voice = engine, voice
        self.key = mx.random.key(
            seed if seed is not None else time.time_ns() & 0x7FFFFFFF
        )
        self.tick_ms: list[float] = []
        self.reset()

    def reset(self) -> None:
        v = self.voice
        self.ks, self.vs = v.ks, v.vs
        self.pos = v.pinned_len
        self.prev = v.first_codec
        self.dec = v.dec_state
        self.seen = mx.zeros((self.e.model.vocab,), dtype=mx.bool_)
        self.phase = "idle"
        self.lead_wait = 0
        self.lead: list[int] = []
        self.queue: collections.deque[int] = collections.deque()
        self.turn_end = False
        self.eos_fed = False
        self.post_eos = 0
        self.frames = 0

    def _grow_or_compact(self) -> None:
        cfg, cap = self.e.cfg, self.ks[0].shape[2]
        if cap < cfg.max_capacity:
            pad = [(0, 0), (0, 0), (0, cap), (0, 0)]
            self.ks = [mx.pad(k, pad) for k in self.ks]
            self.vs = [mx.pad(v, pad) for v in self.vs]
            return
        # At the limit: drop the oldest audio, keep the voice prefix, and rotate kept keys to their new positions.
        p = self.voice.pinned_len
        keep = min(cfg.keep_recent, self.pos - p, cap - p - 64)
        cut = self.pos - keep
        delta = cut - p
        freqs = -float(delta) * self.e.model._inv_freq
        emb = mx.concatenate([freqs, freqs])
        cos, sin = mx.cos(emb), mx.sin(emb)
        tail = [(0, 0), (0, 0), (0, cap - p - keep), (0, 0)]
        for i in range(len(self.ks)):
            k = self.ks[i][:, :, cut : self.pos].astype(mx.float32)
            k = (k * cos + M._rot(k) * sin).astype(self.e.cache_dt)
            self.ks[i] = mx.pad(mx.concatenate([self.ks[i][:, :, :p], k], axis=2), tail)
            self.vs[i] = mx.pad(
                mx.concatenate(
                    [self.vs[i][:, :, :p], self.vs[i][:, :, cut : self.pos]], axis=2
                ),
                tail,
            )
        self.pos = p + keep

    def _prefill(self, ids: list[int]) -> None:
        e = self.e
        if len(ids) > 128:
            # Normalizing a long number can expand one word to many tokens.
            for offset in range(0, len(ids), 128):
                self._prefill(ids[offset : offset + 128])
            return
        while self.pos + len(ids) + 2 >= self.ks[0].shape[2]:
            self._grow_or_compact()
        x = e.text_emb(ids) + e.codec_emb([e.t["codec_pad_id"]])
        _, self.ks, self.vs = e.model.talker_prefill(x, self.ks, self.vs, self.pos)
        self.pos += len(ids)

    def _start_speaking(self) -> None:
        lead, self.lead = self.lead, []
        if self.turn_end and not self.queue:
            # The whole reply is already here: give the talker all of it, end marker included.
            self._prefill(lead + [self.e.tts_eos])
            self.eos_fed = True
        elif len(lead) >= 2:
            self._prefill(lead[:-1])
            self.queue.appendleft(lead[-1])
        elif lead:
            self.queue.appendleft(lead[0])
        self.phase = "speaking"

    def tick(
        self,
        tokens: list[int] | None = None,
        turn_end: bool = False,
        barge_in: bool = False,
    ):
        """Returns (wav float32[1920] or None when silent, info dict)."""
        cfg = self.e.cfg
        if barge_in:
            self.reset()
            return None, {"phase": "barged_in", "eos": False}
        incoming = list(tokens or [])
        if self.phase == "finished":
            if not incoming:
                return None, {"phase": "finished", "eos": True}
            self.reset()
        if turn_end:
            self.turn_end = True
        if self.phase == "idle":
            if not incoming:
                return None, {"phase": "idle", "eos": False}
            self.phase = "lead_in"
        if self.phase == "lead_in":
            self.lead.extend(incoming)
            self.lead_wait += 1
            ready = (self.lead_wait > cfg.lead_frames or self.turn_end) and (
                self.lead or self.turn_end
            )
            if not ready:
                return None, {"phase": "lead_in", "eos": False}
            self._start_speaking()
        else:
            self.queue.extend(incoming)

        if self.eos_fed and self.post_eos >= cfg.max_post_eos_frames:
            self.phase = "finished"
            return None, {"phase": "finished", "eos": True}
        if self.queue:
            tid = self.queue.popleft()
        elif self.turn_end and not self.eos_fed:
            self.eos_fed = True
            self.phase = "draining"
            tid = self.e.tts_eos
        else:
            if self.eos_fed:
                self.phase = "draining"
            tid = self.e.tts_pad
        while self.pos + 2 >= self.ks[0].shape[2]:
            self._grow_or_compact()

        t0 = time.perf_counter()
        self.key, sub = mx.random.split(self.key)
        gumbel = mx.random.gumbel((self.e.model.vocab,), key=sub)
        allow_eos = self.eos_fed and self.post_eos >= cfg.min_post_eos_frames
        c0, codes, total, wav, ks, vs, seen, dec = self.e._tick(
            mx.array(tid),
            self.prev,
            self.ks,
            self.vs,
            mx.array(self.pos, dtype=mx.int32),
            self.seen,
            gumbel,
            mx.array(allow_eos),
            self.dec,
        )
        mx.eval(c0, codes, total, wav, ks, vs, seen, dec)
        if c0.item() == self.e.model.codec_eos:
            self.phase = "finished"
            return None, {"phase": "finished", "eos": True}
        self.ks, self.vs, self.seen, self.dec, self.prev = ks, vs, seen, dec, total
        self.pos += 1
        self.frames += 1
        if self.eos_fed:
            self.post_eos += 1
        out = np.array(wav.astype(mx.float32))
        self.tick_ms.append((time.perf_counter() - t0) * 1000.0)
        return out, {"phase": self.phase, "eos": False, "codes": codes}

    def say(self, text: str, max_ticks: int = 2000):
        """Speak a whole reply that is already known. Yields 80 ms float32 frames."""
        toks = self.e.encode(text)
        for i in range(max_ticks):
            wav, info = self.tick(toks if i == 0 else None, turn_end=True)
            if info["eos"]:
                return
            if wav is not None:
                yield wav
