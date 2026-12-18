"""Offline installation checks. Run with python3 -B -m unittest test_setup."""

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent


class SetupTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for name in ("run.sh", "setup.sh", "platform.sh", "runtime.sh", "SHA256SUMS"):
            shutil.copy(ROOT / name, self.root)
        self.env = {"PATH": "/usr/bin:/bin", "PYTHONUTF8": "1"}

    def command(self, *args):
        return subprocess.run(args, cwd=self.root, env=self.env, capture_output=True, text=True, timeout=20)

    def test_platforms(self):
        def supported(system, arch, version, profile="soprano"):
            return self.command("sh", "-c", '. ./platform.sh; check_platform "$@"',
                                "sh", system, arch, version, profile).returncode == 0

        for arch in ("x86_64", "aarch64"):
            self.assertTrue(supported("Linux", arch, "glibc 2.28"))
            self.assertFalse(supported("Linux", arch, "glibc 2.27"))
            self.assertFalse(supported("Linux", arch, "musl"))
            self.assertFalse(supported("Linux", arch, "glibc 2.34", "trelis"))
            self.assertTrue(supported("Linux", arch, "glibc 2.35", "trelis"))
        self.assertFalse(supported("Linux", "armv7l", "glibc 2.35"))
        self.assertFalse(supported("Darwin", "x86_64", "14.0"))
        self.assertFalse(supported("Darwin", "arm64", "13.6"))
        self.assertTrue(supported("Darwin", "arm64", "14.0"))

    def test_backend_conflict_keeps_install(self):
        for name, backend in (("cpu", "cpu"), ("cuda_12", "cuda12"), ("cuda_13", "cuda13")):
            dist = self.root / f"mlx_{name}-0.32.5.dist-info"
            dist.mkdir()
            for requested in ("cpu", "cuda12", "cuda13"):
                result = self.command("sh", "-c", '. ./platform.sh; check_backend . "$1"', "sh", requested)
                self.assertEqual(result.returncode == 0, requested == backend)
                self.assertTrue(dist.exists())
            dist.rmdir()

    def test_offline_rejects_corrupt_weights_without_fetching(self):
        self.env["PATH"] = f"{self.root}:/usr/bin:/bin"
        for name, body in {
            "uv": 'test "$UV_OFFLINE" = 1 && test "$UV_PYTHON_DOWNLOADS" = never || exit 2',
            "curl": "touch fetched; exit 1",
            "node": "touch fetched; exit 1",
            ".venv/bin/python": 'if [ "$#" -gt 2 ]; then exit 1; fi',
        }.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("#!/bin/sh\n" + body + "\n")
            path.chmod(0o700)
        (self.root / "weights").mkdir()
        graph = self.root / "weights/nano.onnx"
        graph.write_text("broken")
        for args in ([], ["--offline"], ["--offline", "--download"]):
            result = self.command("./setup.sh", *args)
            self.assertNotEqual(result.returncode, 0)
            if len(args) < 2:
                self.assertIn("corrupt weights/nano.onnx", result.stderr)
            self.assertEqual(graph.read_text(), "broken")
            self.assertFalse((self.root / "fetched").exists())
            self.assertFalse((self.root / ".venv/ready").exists())

    def test_readiness_requires_completed_setup_and_each_runtime_file(self):
        for line in (ROOT / "SHA256SUMS").read_text().splitlines():
            name = line.split()[1]
            if name.startswith(("trelis-src/", "decoder/")):
                continue
            path = self.root / "weights" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"x")
        for name in ("worker.py", "soprano.py", "speech_detector.py", "speech_guard.py",
                     "trelis/en_spoken_normalizer.py", ".venv/bin/python"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"x")
            path.chmod(0o700)
        self.assertNotEqual(self.command("./run.sh", "--check").returncode, 0)
        marker = self.root / ".venv/ready"
        marker.write_text("soprano\n")
        self.assertEqual(self.command("./run.sh", "--check").stdout, "soprano\n")
        marker.write_text("soprano trelis\n")
        self.assertNotEqual(self.command("./run.sh", "--check").returncode, 0)
        marker.write_text("soprano\n")
        (self.root / "weights/onnx/soprano_decoder.onnx.data").unlink()
        self.assertNotEqual(self.command("./run.sh", "--check").returncode, 0)


@unittest.skipUnless((ROOT / ".venv/ready").exists(), "Run setup.sh first")
class InstalledTest(unittest.TestCase):
    def test_default_and_saved_choices(self):
        env = {"PATH": "/usr/bin:/bin", "PYTHONUTF8": "1"}
        for warm in ([], ["soprano"], ["trelis"]):
            request = {"id": 1, "text": "The build passed.", "smooth": True}
            if warm:
                request["model"] = warm[0]
            result = subprocess.run([str(ROOT / "run.sh"), *warm], env=env,
                                    input=json.dumps(request) + "\n", text=True,
                                    capture_output=True, timeout=90, check=True)
            frames = [json.loads(line) for line in result.stdout.splitlines()]
            self.assertTrue(frames[-1]["done"])
            self.assertTrue(any(frame.get("audio") for frame in frames))
