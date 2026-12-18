"""Compare Soprano speaking a reply as it is written with speaking it once complete.

Run with .venv/bin/python -B benchmark_soprano.py [sample.wav] after setup.
Words arrive at a fixed pace, as from Director. No microphone or network.
"""

import queue
import sys
import threading
import time
import wave
from pathlib import Path
from statistics import median

import numpy as np
import onnxruntime as ort
from scipy.signal import resample_poly

from soprano import Soprano, normalize

REPLIES = [
    "The build passed.",
    (
        "I checked the staging deploy and everything looks healthy. Two jobs are still "
        "running, and one of them needs your approval on screen. Would you like me to "
        "check again in ten minutes?"
    ),
]
ROUNDS = 3


class Timed(queue.Queue):
    """Counts the time the engine spends waiting for words."""

    waited = 0.0

    def get(self, block=True, timeout=None):
        start = time.perf_counter()
        try:
            return super().get(block, timeout)
        finally:
            self.waited += time.perf_counter() - start


def streamed(engine, words, pace):
    parts = Timed()

    def feed():
        for i, word in enumerate(words):
            if pace and i:
                time.sleep(1 / pace)
            parts.put({"text": word, "more": i < len(words) - 1})

    start = time.perf_counter()
    threading.Thread(target=feed, daemon=True).start()
    arrivals = []
    for frame in engine.render(parts, threading.Event()):
        arrivals.append((time.perf_counter() - start, frame))
    return arrivals, time.perf_counter() - start - parts.waited


def whole(engine, words, pace):
    start = time.perf_counter()
    if pace:
        time.sleep((len(words) - 1) / pace)
    began = time.perf_counter()
    states = list(engine.states(normalize(" ".join(words)), lambda: False))
    samples = resample_poly(engine.decode(states), 3, 4)
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
    done = time.perf_counter()
    return [(done - start, pcm)], done - began


def measure(run, engine, words, pace):
    arrivals, busy = run(engine, words, pace)
    seconds = sum(len(frame) for _, frame in arrivals) / 48000
    # Playback starts with the first frame. A stall is audio arriving after
    # everything before it has already played.
    stalled = 0.0
    played = arrivals[0][0]
    for at, frame in arrivals:
        stalled += max(0.0, at - played)
        played = max(played, at) + len(frame) / 48000
    return arrivals[0][0], seconds / busy, seconds, stalled, arrivals


def main():
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    engine = Soprano(Path(__file__).resolve().parent / "weights", options)
    whole(engine, ["Good", "morning."], 0)
    sample = None
    print(
        "words/s | reply | mode | first audio s | text complete s | x real time | audio s | stalls s"
    )
    for pace in (0, 30, 10):
        for reply in REPLIES:
            words = reply.split()
            complete = (len(words) - 1) / pace if pace else 0
            for name, run in (("whole", whole), ("streamed", streamed)):
                rounds = [measure(run, engine, words, pace) for _ in range(ROUNDS)]
                first, speed, seconds, stalled = (
                    median(r[i] for r in rounds) for i in range(4)
                )
                if name == "streamed":
                    sample = rounds[-1][4]
                print(
                    f"{pace or 'all at once':>11} | {len(reply):>3} chars | {name:8} | "
                    f"{first:6.3f} | {complete:5.2f} | {speed:5.2f} | {seconds:5.2f} | {stalled:5.2f}"
                )
    if len(sys.argv) > 1 and sample:
        with wave.open(sys.argv[1], "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(24000)
            out.writeframes(b"".join(frame for _, frame in sample))
        print("Wrote", sys.argv[1])


if __name__ == "__main__":
    main()
