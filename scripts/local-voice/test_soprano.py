"""Run with .venv/bin/python -B -m unittest test_soprano after setup."""

import base64
import json
import queue
import select
import subprocess
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import onnxruntime as ort
from scipy.signal import resample_poly

from soprano import FRAME, TOKEN, Soprano, check_tokens, normalize, take
from speech_guard import UnsafeSpeech, guarded

ROOT = Path(__file__).resolve().parent
INSTALLED = (ROOT / "weights/onnx/soprano_backbone_kv.onnx").exists()


APPROVAL = "An approval is waiting on screen."


class GuardTest(unittest.TestCase):
    def test_token_loops_and_short_valid_repeats(self):
        for period in range(1, 5):
            pattern = list(range(period))
            check_tokens(pattern * 3)
            with self.assertRaisesRegex(UnsafeSpeech, "token-loop"):
                check_tokens([92, 17] + pattern * 5)

    def test_no_tone_frames_escape_or_resume(self):
        quiet = bytes(2 * FRAME)
        for hz in (562.5, 850, 1125, 3400, 9000):
            tone = (3000 * np.sin(np.arange(FRAME) * 2 * np.pi * hz / 24000)).astype("<i2").tobytes()
            frames = [quiet] * 6 + [tone] * 5 + [quiet]
            output = []
            with self.assertRaisesRegex(UnsafeSpeech, "tone"):
                output.extend(guarded(frames, threading.Event(), soprano=True))
            self.assertEqual(output, [quiet] * 6)
            brief = [tone, tone, quiet, tone]
            self.assertEqual(list(guarded(brief, threading.Event(), soprano=True)), brief)

    def test_invalid_frame_and_cancel_discard_buffer(self):
        for bad in (b"", b"x", bytes(3842)):
            with self.assertRaisesRegex(UnsafeSpeech, "invalid"):
                list(guarded([bytes(3840), bad], threading.Event(), soprano=False))
        stopped = threading.Event()
        frames = guarded([bytes(3840)] * 5, stopped, soprano=False)
        next(frames)
        stopped.set()
        self.assertEqual(list(frames), [])


class TakeTest(unittest.TestCase):
    def test_a_finished_sentence_is_spoken_without_waiting_for_the_next(self):
        self.assertEqual(take("The build passed.", False), ("The build passed.", ""))
        self.assertEqual(
            take("The staging deploy looks healthy today. Two jobs", False),
            ("The staging deploy looks healthy today.", "Two jobs"),
        )

    def test_unfinished_words_wait_until_the_line_ends(self):
        self.assertEqual(take("Please check the", False), (None, "Please check the"))
        self.assertEqual(take("Please check the", True), ("Please check the", ""))
        self.assertEqual(take("  ", True), (None, ""))

    def test_a_short_sentence_joins_the_next_when_it_is_already_here(self):
        self.assertEqual(
            take("Sure. Two jobs are still running. One needs you.", False),
            ("Sure. Two jobs are still running.", "One needs you."),
        )

    def test_short_tail_keeps_context_only_when_already_final(self):
        first = "The weather is clear today and the train leaves at noon."
        tail = "I will be away from my desk for a while."
        line = f"{first} {tail}"
        self.assertEqual(take(line, True), (line, ""))
        self.assertEqual(take(line, False), (first, tail))
        self.assertEqual(take(first, False), (first, ""))
        long = "Today " * 15 + first
        self.assertEqual(take(f"{long} {tail}", True), (long, tail))

    def test_numbers_and_titles_do_not_end_a_sentence(self):
        self.assertEqual(take("Version 3.5 is out", False)[0], None)
        self.assertEqual(take("Ask Dr. Okafor", False)[0], None)
        self.assertEqual(
            take("Ask Dr. Okafor about it.", False)[0], "Ask Dr. Okafor about it."
        )

    def test_a_long_clause_is_spoken_before_its_sentence_ends(self):
        self.assertEqual(take("Yes, it did", False)[0], None)
        self.assertEqual(
            take("Please check the status of the deployment, and then tell me", False),
            ("Please check the status of the deployment,", "and then tell me"),
        )

    def test_words_without_punctuation_are_cut_at_a_space(self):
        words = " ".join(["deploy"] * 30)
        piece, rest = take(words, False)
        self.assertLessEqual(len(piece), 120)
        self.assertEqual(f"{piece} {rest}", words)
        piece, rest = take(" ".join(["deploy"] * 60), True)
        self.assertLessEqual(len(piece), 240)
        self.assertTrue(rest)


class Recorded(Soprano):
    """The real line logic over a stand-in model: half a second of tone a piece."""

    def __init__(self):
        self.said = []

    def audio(self, text, stop):
        self.said.append(text)
        for _ in range(4):
            if stop():
                return
            yield np.full(2 * TOKEN, 0.25, dtype=np.float32)


class RenderTest(unittest.TestCase):
    def setUp(self):
        self.engine = Recorded()
        self.parts = queue.Queue()
        self.stopped = threading.Event()
        self.frames = self.engine.render(self.parts, self.stopped)

    def test_speech_starts_before_the_rest_of_the_line_arrives(self):
        self.parts.put({"id": 1, "text": "The build passed.", "more": True})
        first = next(self.frames)
        self.assertEqual(len(first), 2 * FRAME)
        self.assertEqual(self.engine.said, ["the build passed."])
        self.parts.put({"append": 1, "text": "Two jobs are", "more": True})
        self.parts.put({"append": 1, "text": "still running.", "more": False})
        rest = list(self.frames)
        self.assertEqual(
            self.engine.said, ["the build passed.", "two jobs are still running."]
        )
        # Every frame is full except the last, and no sample is lost between pieces.
        self.assertTrue(all(len(frame) == 2 * FRAME for frame in [first, *rest[:-1]]))
        samples = np.frombuffer(b"".join([first, *rest]), dtype="<i2")
        self.assertEqual(len(samples), (2 * 4 * 2 * TOKEN + 64) * 3 // 4)
        self.assertTrue(np.all(abs(samples[100:-100] - 8192) < 300))

    def test_every_word_is_spoken_once_and_in_order(self):
        line = (
            "I checked the staging deploy and everything looks healthy. Two jobs are still "
            "running, and one of them needs your approval on screen. Check again?"
        )
        words = line.split()
        for i, word in enumerate(words):
            self.parts.put({"text": word, "more": i < len(words) - 1})
        list(self.frames)
        self.assertGreater(len(self.engine.said), 1)
        self.assertEqual(" ".join(self.engine.said), normalize(line))

    def test_a_line_sent_whole_is_spoken_to_its_end(self):
        self.parts.put({"id": 1, "text": "Please check the deployment"})
        self.assertGreater(len(list(self.frames)), 2)
        self.assertEqual(self.engine.said, ["please check the deployment"])

    def test_cancel_stops_the_piece_being_spoken_and_drops_the_rest(self):
        self.parts.put(
            {
                "id": 1,
                # Keep a second prompt queued so cancellation must discard it.
                "text": "The staging deploy looks healthy today. "
                "Two jobs are still running and need your attention.",
            }
        )
        next(self.frames)
        self.stopped.set()
        self.parts.put(None)
        self.assertEqual(list(self.frames), [])
        self.assertEqual(self.engine.said, ["the staging deploy looks healthy today."])

    def test_cancel_wakes_a_line_that_is_waiting_for_words(self):
        self.parts.put({"id": 1, "text": "Please check the", "more": True})
        heard = []
        thread = threading.Thread(target=lambda: heard.extend(self.frames))
        thread.start()
        thread.join(0.2)
        self.assertTrue(thread.is_alive())
        self.stopped.set()
        self.parts.put(None)
        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual((heard, self.engine.said), ([], []))

    def test_nonfinite_decoder_samples_are_rejected_before_quantization(self):
        self.parts.put({"text": "A complete sentence.", "more": False})
        self.engine.audio = lambda text, stop: iter([np.full(4096, np.nan)])
        with self.assertRaisesRegex(UnsafeSpeech, "invalid"):
            next(self.frames)

    def test_a_line_with_nothing_to_say_ends_silently(self):
        self.parts.put({"id": 1, "text": "", "more": False})
        self.assertEqual(list(self.frames), [])


@unittest.skipUnless(INSTALLED, "Run setup.sh to install Soprano")
class EngineTest(unittest.TestCase):
    def test_approval_waveform_independently_trips_pcm_guard(self):
        # Reconstruct the old capped generation in memory only. No worker or device.
        class Original(Soprano):
            def states(self, text, stop):
                with patch("soprano.check_tokens"):
                    try:
                        yield from super().states(text, stop)
                    except UnsafeSpeech as error:
                        if str(error) != "token-limit":
                            raise

        engine = Original(ROOT / "weights", ort.SessionOptions())
        parts = queue.Queue()
        parts.put({"text": APPROVAL})
        with patch("soprano.STEPS", (2, 4, 8, 12)):
            frames = list(engine.render(parts, threading.Event()))
        self.assertEqual(len(frames), 111)
        released = []
        with self.assertRaisesRegex(UnsafeSpeech, "tone"):
            released.extend(guarded(frames, threading.Event(), soprano=True))
        # First high peak begins at frame 8 (640 ms).
        self.assertLessEqual(len(released), 8)

    def test_long_and_quiet_speech_pass_unchanged(self):
        engine = Soprano(ROOT / "weights", ort.SessionOptions())
        parts = queue.Queue()
        parts.put({"text": "I checked the staging deploy and everything looks healthy. "
                   "Two jobs are still running, and one of them needs your approval on screen. "
                   "Would you like me to check again in ten minutes?"})
        frames = list(engine.render(parts, threading.Event()))
        self.assertGreater(len(frames), 90)
        quiet = [(np.frombuffer(b, dtype="<i2") // 32).astype("<i2").tobytes() for b in frames]
        for source in (frames, quiet):
            self.assertEqual(list(guarded(source, threading.Event(), soprano=True)), source)

    def test_streamed_audio_matches_one_decode_of_the_whole_text(self):
        engine = Soprano(ROOT / "weights", ort.SessionOptions())
        text = "i checked the staging deploy and everything looks healthy."
        whole = engine.decode(list(engine.states(text, lambda: False)))
        pieces = list(engine.audio(text, lambda: False))
        self.assertGreater(len(pieces), 3)
        self.assertEqual(len(pieces[0]), 11 * TOKEN)
        streamed = np.concatenate(pieces)
        self.assertEqual(len(streamed), len(whole))
        self.assertLess(np.abs(streamed - whole).max(), 1e-3)


@unittest.skipUnless(INSTALLED, "Run setup.sh to install Soprano")
class WorkerTest(unittest.TestCase):
    def test_incremental_speech_cancel_and_end_of_stream(self):
        with subprocess.Popen(
            [str(ROOT / "run.sh")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env={"PATH": "/usr/bin:/bin", "PYTHONUTF8": "1"},
            bufsize=0,
        ) as worker:
            self.addCleanup(worker.kill)

            def send(**request):
                worker.stdin.write((json.dumps(request) + "\n").encode())

            def waiting(seconds):
                return bool(select.select([worker.stdout], [], [], seconds)[0])

            def result(rid):
                if not waiting(60):
                    worker.kill()
                    self.fail("Worker timed out")
                answer = json.loads(worker.stdout.readline())
                self.assertEqual(answer["id"], rid)
                return answer

            def read(rid):
                chunks = []
                while True:
                    answer = result(rid)
                    if answer.get("done"):
                        return chunks, answer.get("text")
                    chunk = base64.b64decode(answer["audio"], validate=True)
                    self.assertTrue(0 < len(chunk) <= 2 * FRAME and len(chunk) % 2 == 0)
                    chunks.append(chunk)

            # A failed cue sends one drop, no PCM and no retry. The next line works.
            for rid, cue in enumerate((APPROVAL, "A request needs your attention on screen."), 6):
                send(id=rid, model="soprano", text=cue)
                self.assertEqual(result(rid), {"id": rid, "drop": "token-loop"})
                self.assertEqual(result(rid), {"id": rid, "done": True})

            # The current trusted cues must deliver every word after rejected lines.
            for rid, cue in enumerate((
                "A job needs your approval. Please review it on screen.",
                "A job needs your input. Please review it on screen.",
                "The weather is clear today and the train leaves at noon. "
                "I will be away from my desk for a while.",
            ), 10):
                send(id=rid, model="soprano", text=cue)
                audio = np.frombuffer(b"".join(read(rid)[0]), dtype="<i2")
                pcm = resample_poly(audio.astype(float), 2, 3).clip(-32768, 32767).astype("<i2")
                send(id=rid + 10, pcm=base64.b64encode(pcm).decode())
                self.assertEqual(normalize(read(rid + 10)[1]).replace(",", "."),
                                 normalize(cue))

            # The first sentence is heard while the line is still open.
            send(id=1, model="soprano", text="The build passed.", more=True)
            first = base64.b64decode(result(1)["audio"])
            self.assertEqual(len(first), 2 * FRAME)
            send(append=1, text="Two jobs are", more=True)
            send(append=1, text="still running.", more=False)
            audio = np.frombuffer(first + b"".join(read(1)[0]), dtype="<i2")
            self.assertTrue(36000 < len(audio) < 240000)
            pcm = (
                resample_poly(audio.astype(float), 2, 3)
                .clip(-32768, 32767)
                .astype("<i2")
            )
            send(id=2, pcm=base64.b64encode(pcm).decode())
            heard = read(2)[1].lower()
            self.assertIn("build passed", heard)
            self.assertIn("jobs are still running", heard)
            self.assertLess(heard.index("build passed"), heard.index("jobs are still"))

            # Interrupt cuts a long line short and leaves the worker usable.
            send(
                id=3,
                model="soprano",
                text="I checked the staging deploy and everything looks healthy, "
                "so the release can go ahead as soon as you approve it on screen.",
            )
            self.assertIn("audio", result(3))
            send(cancel=3)
            self.assertLess(len(read(3)[0]), 40)

            # A line still waiting for its first sentence says nothing, and cancel ends it.
            send(id=4, model="soprano", text="Please check the", more=True)
            self.assertFalse(waiting(1))
            send(cancel=4)
            self.assertEqual(read(4)[0], [])

            # Closing the line speaks words that never reached a sentence end.
            send(id=5, model="soprano", text="Please check the", more=True)
            self.assertFalse(waiting(0.5))
            send(append=5, text="status of the deployment", more=False)
            self.assertGreater(len(read(5)[0]), 8)
            worker.stdin.close()
            self.assertEqual(worker.wait(timeout=10), 0)


if __name__ == "__main__":
    unittest.main()
