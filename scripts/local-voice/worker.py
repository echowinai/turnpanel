"""One request at a time on private pipes. No network or transcript storage."""

import base64
import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from scipy.signal import firwin, lfilter
from tokenizers import Tokenizer

from cpu import Engine

root = Path(__file__).resolve().parent
opts = ort.SessionOptions()
opts.intra_op_num_threads = 4
opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
asr = ort.InferenceSession(
    str(root / "weights" / "nano.onnx"), opts, providers=["CPUExecutionProvider"]
)
tok = Tokenizer.from_str(asr.get_modelmeta().custom_metadata_map["tokenizer"])
prompt = np.array(
    [
        [
            tok.token_to_id(w)
            for w in ["▁", "<|startofcontext|>", "<|startoftranscript|>", "<|pnc|>", "<|verbatim|>", "<|en|>"]
        ]
    ],
    dtype=np.int64,
)
tts = Engine(5)
kernel = firwin(65, 11000, fs=48000)


def recognize(data):
    x = np.frombuffer(data, dtype="<i2").astype("float32") / 32768
    if len(x) < 3200 or np.max(abs(x)) < 0.004:
        return ""
    ids = asr.run(["token_ids"], dict(audio=x[None, :], prompt=prompt))[0]
    return tok.decode(ids.tolist(), skip_special_tokens=True).strip()


def audio(text, voice):
    state = np.zeros(64)
    for i, x in enumerate(tts.stream(text, voice=voice)):
        if i >= 160:
            break
        y, state = lfilter(kernel, [1], x, zi=state)
        yield (np.clip(y[::2], -1, 1) * 32767).astype("<i2").tobytes()


def respond(**fields):
    print(json.dumps(fields), flush=True)


for line in sys.stdin.buffer:
    request = json.loads(line)
    if "pcm" in request:
        respond(
            done=True, text=recognize(base64.b64decode(request["pcm"], validate=True))
        )
    else:
        for chunk in audio(request["text"], request["voice"]):
            respond(audio=base64.b64encode(chunk).decode("ascii"))
        respond(done=True)
    del line, request
