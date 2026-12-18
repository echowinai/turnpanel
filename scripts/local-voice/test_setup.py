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
        for name in ("run.sh", "setup.sh", "platform.sh", "SHA256SUMS"):
            shutil.copy(ROOT / name, self.root)
        self.env = {"PATH": "/usr/bin:/bin", "PYTHONUTF8": "1"}

    def command(self, *args):
        return subprocess.run(args, cwd=self.root, env=self.env, capture_output=True, text=True, timeout=20)

    def test_platforms(self):
        def supported(system, arch, version):
            return self.command("sh", "-c", '. ./platform.sh; check_platform "$@"',
                                "sh", system, arch, version).returncode == 0

        for arch in ("x86_64", "aarch64"):
            self.assertTrue(supported("Linux", arch, "glibc 2.28"))
            self.assertFalse(supported("Linux", arch, "glibc 2.27"))
            self.assertFalse(supported("Linux", arch, "musl"))
        self.assertFalse(supported("Linux", "armv7l", "glibc 2.35"))
        self.assertFalse(supported("Darwin", "x86_64", "14.0"))
        self.assertFalse(supported("Darwin", "arm64", "13.6"))
        self.assertTrue(supported("Darwin", "arm64", "14.0"))

    def test_rejects_profile_arguments(self):
        for option in ("--soprano-only", "--trelis", "cpu", "cuda12", "cuda13"):
            self.assertIn("Usage:", self.command("./setup.sh", option).stderr)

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
        graph = self.root / "weights/parakeet-tdt-0.6b-v2-Q8_0.gguf"
        graph.write_text("broken")
        (self.root / ".venv/ready").write_text("soprano\n")
        for args in ([], ["--offline"], ["--offline", "--download"]):
            result = self.command("./setup.sh", *args)
            self.assertNotEqual(result.returncode, 0)
            if len(args) < 2:
                self.assertIn("corrupt weights/parakeet-tdt-0.6b-v2-Q8_0.gguf", result.stderr)
            self.assertEqual(graph.read_text(), "broken")
            self.assertFalse((self.root / "fetched").exists())
            self.assertFalse((self.root / ".venv/ready").exists())
            self.assertNotEqual(self.command("./run.sh", "--check").returncode, 0)

    def prepare_files(self):
        for line in (ROOT / "SHA256SUMS").read_text().splitlines():
            name = line.split()[1]
            path = self.root / "weights" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"x")
        packages = ".venv/lib/python3.12/site-packages"
        for name in (f"{packages}/transcribe_cpp/__init__.py",
                     f"{packages}/transcribe_cpp_native/_native/libtranscribe.dylib",
                     f"{packages}/transcribe_cpp_native/_native/libtranscribe.so",
                     "worker.py", "parakeet.py", "soprano.py", "speech_detector.py", "speech_guard.py",
                     "en_spoken_normalizer.py", ".venv/bin/python"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"x")
            path.chmod(0o700)

    def test_readiness_requires_completed_setup_and_each_runtime_file(self):
        self.prepare_files()
        self.assertNotEqual(self.command("./run.sh", "--check").returncode, 0)
        marker = self.root / ".venv/ready"
        marker.write_text("soprano-parakeet-v2\n")
        self.assertEqual(self.command("./run.sh", "--check").stdout, "soprano\n")
        marker.write_text("soprano\n")
        self.assertNotEqual(self.command("./run.sh", "--check").returncode, 0)
        marker.write_text("soprano-parakeet-v2\n")
        for name in ("weights/onnx/soprano_decoder.onnx.data", "weights/parakeet-tdt-0.6b-v2-Q8_0.gguf",
                     ".venv/lib/python3.12/site-packages/transcribe_cpp/__init__.py"):
            path = self.root / name
            path.unlink()
            self.assertNotEqual(self.command("./run.sh", "--check").returncode, 0)
            path.write_bytes(b"x")

    def test_offline_upgrade_on_supported_hosts(self):
        self.prepare_files()
        self.env["PATH"] = f"{self.root}:/usr/bin:/bin"
        for name, body in {
            "uname": 'if [ "$1" = -m ]; then echo "$ARCH"; else echo "$SYSTEM"; fi',
            "getconf": "echo glibc 2.28",
            "sw_vers": "echo 14.0",
            "uv": 'test "$*" = "pip install --python .venv/bin/python --only-binary :all: --require-hashes -r requirements.txt"',
            ".venv/bin/python": 'if [ "$1" = -B ]; then exit "$LOAD_STATUS"; fi',
        }.items():
            path = self.root / name
            path.write_text("#!/bin/sh\n" + body + "\n")
            path.chmod(0o700)
        old = self.root / "weights/trelis/weights.safetensors"
        old.parent.mkdir()
        old.write_bytes(b"preserve")
        marker = self.root / ".venv/ready"
        for system, arch in (("Darwin", "arm64"), ("Linux", "aarch64"), ("Linux", "x86_64")):
            self.env.update(SYSTEM=system, ARCH=arch, LOAD_STATUS="0")
            marker.write_text("soprano\n")
            result = self.command("./setup.sh", "--offline")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.command("./run.sh", "--check").stdout, "soprano\n")
            self.env["LOAD_STATUS"] = "1"
            self.assertNotEqual(self.command("./setup.sh").returncode, 0)
            self.assertFalse(marker.exists())
            self.assertNotEqual(self.command("./run.sh", "--check").returncode, 0)
            self.assertNotEqual(self.command("./run.sh").returncode, 0)
            self.assertEqual(old.read_bytes(), b"preserve")


@unittest.skipUnless((ROOT / ".venv/ready").exists(), "Run setup.sh first")
class InstalledTest(unittest.TestCase):
    def test_default_and_explicit_soprano(self):
        env = {"PATH": "/usr/bin:/bin", "PYTHONUTF8": "1"}
        for warm in ([], ["soprano"]):
            request = {"id": 1, "text": "The build passed."}
            if warm:
                request["model"] = warm[0]
            result = subprocess.run([str(ROOT / "run.sh"), *warm], env=env,
                                    input=json.dumps(request) + "\n", text=True,
                                    capture_output=True, timeout=90, check=True)
            frames = [json.loads(line) for line in result.stdout.splitlines()]
            self.assertTrue(frames[-1]["done"])
            self.assertTrue(any(frame.get("audio") for frame in frames))
