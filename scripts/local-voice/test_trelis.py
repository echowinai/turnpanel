"""Run with .venv/bin/python -B -m unittest test_trelis after setup."""

import base64
import json
import select
import subprocess
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import resample_poly


class WorkerTest(unittest.TestCase):
    def test_offline_speech_interrupt_and_transcription(self):
        with subprocess.Popen(
            [str(Path(__file__).resolve().parent / "run.sh")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env={"PATH": "/usr/bin:/bin", "PYTHONUTF8": "1"},
            bufsize=0,
        ) as worker:
            self.addCleanup(worker.kill)

            def send(**request):
                worker.stdin.write((json.dumps(request) + "\n").encode())

            def read(rid):
                chunks = []
                while True:
                    if not select.select([worker.stdout], [], [], 60)[0]:
                        worker.kill()
                        self.fail("Worker timed out")
                    result = json.loads(worker.stdout.readline())
                    self.assertEqual(result["id"], rid)
                    if result.get("done"):
                        return chunks, result.get("text")
                    chunk = base64.b64decode(result["audio"], validate=True)
                    self.assertTrue(0 < len(chunk) <= 7680 and len(chunk) % 2 == 0)
                    chunks.append(chunk)

            send(id=1, text="The build passed.", model="trelis")
            self.assertGreater(len(read(1)[0]), 1)
            send(
                id=2,
                text="Please check the status of the deployment",
                more=True,
                model="trelis",
            )
            self.assertTrue(select.select([worker.stdout], [], [], 60)[0])
            self.assertIn("audio", json.loads(worker.stdout.readline()))
            send(cancel=2)
            self.assertLess(len(read(2)[0]), 8)
            send(id=3, text="Two jobs are still running.", model="trelis")
            audio = np.frombuffer(b"".join(read(3)[0]), dtype="<i2")
            self.assertTrue(12000 < len(audio) < 120000)
            pcm = (
                resample_poly(audio.astype(float), 2, 3)
                .clip(-32768, 32767)
                .astype("<i2")
            )
            send(id=4, pcm=base64.b64encode(pcm).decode())
            self.assertIn("jobs are still running", read(4)[1].lower())
            send(id=6, model="soprano", text="The build passed.")
            self.assertGreater(len(read(6)[0]), 1)
            send(id=5, model="trelis", text="The build is", more=True)
            self.assertTrue(select.select([worker.stdout], [], [], 60)[0])
            first = json.loads(worker.stdout.readline())
            self.assertEqual(len(base64.b64decode(first["audio"])), 3840)
            send(append=5, text="still running.", more=False)
            self.assertGreater(len(read(5)[0]), 2)
            worker.stdin.close()
            self.assertEqual(worker.wait(timeout=10), 0)
