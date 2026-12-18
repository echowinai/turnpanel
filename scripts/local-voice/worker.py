"""One request at a time on private pipes. No network or transcript storage.

Send {id, pcm} for transcription or {id, model, text, more?} for speech. Extend an
open line with {append: id, text, more}. A false more drains the decoder.
{cancel: id} wakes a waiting decoder and drops the rest of the line.
"""

import base64
import json
import os
import queue
import resource
import sys
import threading
import time
from functools import cache
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

from speech_detector import SpeechDetector, completed_transcript
from speech_guard import UnsafeSpeech, guarded
from trelis.en_spoken_normalizer import spoken

started_at = time.monotonic()
root = Path(__file__).resolve().parent
opts = ort.SessionOptions()
opts.intra_op_num_threads = min(
    4,
    len(os.sched_getaffinity(0))
    if hasattr(os, "sched_getaffinity")
    else os.cpu_count() or 1,
)
opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
asr = ort.InferenceSession(
    str(root / "weights" / "nano.onnx"), opts, providers=["CPUExecutionProvider"]
)
detector = SpeechDetector(root / "weights" / "silero_vad.onnx")
tok = Tokenizer.from_str(asr.get_modelmeta().custom_metadata_map["tokenizer"])
prompt = np.array(
    [
        [
            tok.token_to_id(w)
            for w in [
                "▁",
                "<|startofcontext|>",
                "<|startoftranscript|>",
                "<|pnc|>",
                "<|verbatim|>",
                "<|en|>",
            ]
        ]
    ],
    dtype=np.int64,
)


@cache
def load(model):
    if model == "soprano":
        from soprano import Soprano

        return Soprano(root / "weights", opts)
    if model != "trelis":
        raise ValueError("Unknown speech engine")
    from trelis.engine import Config, Engine
    from trelis.model import CPU

    tts = Engine(root / "weights" / "trelis", Config(compile=not CPU))
    return tts, tts.load_voice(root / "trelis/aoife.npz")


# A saved Trelis preference can outlive the full installation. Use only the
# installed local voice in that case, including for the server's warm request.
soprano_only = "--soprano-only" in sys.argv[1:]


def selected(model):
    return "soprano" if soprano_only and model == "trelis" else model


if len(sys.argv) > 1:
    load(selected(sys.argv[1]))


def recognize(data):
    x = np.frombuffer(data, dtype="<i2").astype("float32") / 32768
    if len(x) < 3200 or np.max(abs(x)) < 0.004:
        return "", False
    if not detector.accepts(x):
        return "", False
    ids = asr.run(["token_ids"], dict(audio=x[None, :], prompt=prompt))[0]
    return completed_transcript(tok, ids), True


def respond(**fields):
    print(json.dumps(fields), flush=True)


class Line:
    def __init__(self):
        self.parts = queue.Queue()
        self.stopped = threading.Event()

    def render(self, model):
        if self.stopped.is_set():
            return
        if model == "soprano":
            yield from load(model).render(self.parts, self.stopped)
            return
        tts, voice = load(model)
        session = tts.session(voice)
        more = True
        started = False
        deadline = time.monotonic()
        pads = 0
        while not self.stopped.is_set():
            tokens = []
            # Keep a small lead over playback while words are arriving. Once
            # the line is complete we can drain it as fast as the device allows.
            while more:
                timeout = max(0, deadline - time.monotonic())
                if not started or (pads >= 3 and not session.queue):
                    timeout = None
                try:
                    part = self.parts.get(timeout=timeout)
                except queue.Empty:
                    break
                if part is None:
                    return
                more = part.get("more", False)
                for word in spoken(part["text"]).split():
                    tokens.extend(tts.encode((" " if started else "") + word))
                    started = True
                if tokens and more and time.monotonic() >= deadline:
                    break
            if not started or self.stopped.is_set():
                return
            pads = pads + 1 if not tokens and not session.queue else 0
            samples, info = session.tick(tokens, turn_end=not more)
            if info["eos"]:
                return
            if samples is not None:
                if not np.isfinite(samples).all():
                    yield b""
                    return
                yield (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
            deadline = max(deadline + 0.080, time.monotonic())


requests = queue.Queue()
pending = {}


def usage():
    stats = resource.getrusage(resource.RUSAGE_SELF)
    return dict(ageMs=round(1000 * (time.monotonic() - started_at)),
                cpuMs=round(1000 * (stats.ru_utime + stats.ru_stime)),
                peakRssKiB=round(stats.ru_maxrss / (1024 if sys.platform == "darwin" else 1)))


def emit_audio(rid, frame):
    if not frame or len(frame) % 2:
        respond(id=rid, drop="invalid")
        return
    respond(id=rid, audio=base64.b64encode(frame).decode("ascii"),
            sampleRate=24000, format="s16le-mono", emittedAt=time.time_ns() // 1_000_000)


def read():
    try:
        for raw in sys.stdin.buffer:
            request = json.loads(raw)
            if "cancel" in request:
                line = pending.get(request["cancel"])
                if line:
                    line.stopped.set()
                    line.parts.put(None)
            elif "append" in request:
                line = pending.get(request["append"])
                if line:
                    line.parts.put(request)
            else:
                line = Line()
                pending[request["id"]] = line
                line.parts.put(request)
                requests.put((request, line))
    finally:
        for line in list(pending.values()):
            line.parts.put(None)
        requests.put(None)


threading.Thread(target=read, daemon=True).start()
while (item := requests.get()) is not None:
    request, line = item
    rid = request["id"]
    debug = request.get("debug", False)
    if debug:
        respond(id=rid, stats=usage())
    if "pcm" in request:
        text, speech = recognize(base64.b64decode(request["pcm"], validate=True))
        respond(id=rid, done=True, text=text, speech=speech)
        del text
    else:
        # If two CPU ticks take longer than their playback time, finish
        # this line before releasing it. Leave the raw benchmark unbuffered.
        pending_audio = []
        model = selected(request.get("model", "soprano"))
        stream = True
        if model == "trelis" and request.get("smooth"):
            from trelis.model import CPU

            stream = not CPU
        first = None
        try:
            frames = guarded(line.render(model), line.stopped, soprano=model == "soprano")
            for chunk in frames:
                if line.stopped.is_set():
                    break
                if not stream:
                    pending_audio.append(chunk)
                    if first is None:
                        first = time.monotonic()
                    elif len(pending_audio) == 3 and time.monotonic() - first <= 0.16:
                        stream = True
                        for frame in pending_audio:
                            emit_audio(rid, frame)
                        pending_audio.clear()
                else:
                    emit_audio(rid, chunk)
            for frame in pending_audio:
                if line.stopped.is_set():
                    break
                emit_audio(rid, frame)
        except UnsafeSpeech as error:
            if not line.stopped.is_set():
                respond(id=rid, drop=str(error))
        del pending_audio, frames
        respond(id=rid, done=True, **(usage() if debug else {}))
    del pending[rid], request, line, item
