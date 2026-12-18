"""Measure a warm local worker with synthetic input and no microphone or network."""

import base64
import json
import subprocess
import time
from pathlib import Path
from statistics import median

import numpy as np
from scipy.signal import resample_poly


def run():
    with subprocess.Popen(
        [str(Path(__file__).with_name("run.sh").resolve())],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as p:

        def request(i, **data):
            start = time.perf_counter()
            p.stdin.write((json.dumps(dict(id=i, **data)) + "\n").encode())
            p.stdin.flush()
            chunks = []
            first = None
            while True:
                r = json.loads(p.stdout.readline())
                assert r["id"] == i
                elapsed = time.perf_counter() - start
                if r.get("done"):
                    return b"".join(chunks), first, elapsed, r.get("text")
                if first is None:
                    first = elapsed
                chunks.append(base64.b64decode(r["audio"]))

        print(
            "Cold start through first line (s)",
            round(request(0, text="Good morning.", model="trelis")[2], 3),
        )
        timings = []
        for i, line in enumerate(
            [
                "The build passed.",
                "Two jobs are still running.",
                "One needs your approval on screen.",
                "I checked the staging deploy and everything looks healthy.",
                "Would you like me to check again?",
            ],
            1,
        ):
            audio, first, tts, _ = request(2 * i, text=line, model="trelis")
            samples = np.frombuffer(audio, dtype="<i2").astype(float)
            pcm = resample_poly(samples, 2, 3).clip(-32768, 32767).astype("<i2")
            _, _, asr, words = request(2 * i + 1, pcm=base64.b64encode(pcm).decode())
            print(line, "=>", words, flush=True)
            timings.append((first, tts, asr, len(samples) / 24000))
        first, tts, asr, duration = zip(*timings)
        print(
            "Median first frame (ms)",
            round(1000 * median(first)),
            "TTS x real time",
            round(sum(duration) / sum(tts), 2),
            "ASR x real time",
            round(sum(duration) / sum(asr), 2),
        )


if __name__ == "__main__":
    run()
