"""Exercise device selection and failure paths without installing models."""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


class ParakeetTest(unittest.TestCase):
    def setUp(self):
        native = self.native = Mock(Aborted=InterruptedError, OutputTruncated=OverflowError)
        self.model = native.Model.return_value
        self.model.arch = "parakeet"
        self.model.variant = "tdt-0.6b-v2"
        self.model.capabilities.native_sample_rate = 16000
        self.session = self.model.session.return_value
        for context in (patch.dict(os.environ, TRANSCRIBE_LIBRARY="untrusted"),
                        patch.dict(sys.modules, transcribe_cpp=native, numpy=Mock()),
                        patch("parakeet.version", return_value="0.6.0")):
            context.start()
            self.addCleanup(context.stop)

    def load(self, platform, device):
        from parakeet import Parakeet
        self.model.device.kind = device
        with patch.object(sys, "platform", platform):
            return Parakeet(Path("weights"), 4)

    def test_exact_device_and_warm_session(self):
        for platform, device in (("darwin", "metal"), ("linux", "cpu")):
            recognizer = self.load(platform, device)
            self.assertNotIn("TRANSCRIBE_LIBRARY", os.environ)
            self.assertEqual(os.environ["TRANSCRIBE_NATIVE_PROVIDER"], "transcribe-cpp-native")
            self.native.Model.assert_called_with("weights/parakeet-tdt-0.6b-v2-Q8_0.gguf", backend=device)
            self.model.session.assert_called_with(n_threads=4)
            self.assertTrue(self.session.run.called)
            self.session.run.return_value.text = " Go, go! "
            samples = object()
            self.assertEqual(recognizer.transcribe(samples), "Go, go!")
            self.session.run.assert_called_with(samples)

    def test_wrong_backend_or_model_and_failed_warmup_are_fatal(self):
        for platform, device in (("darwin", "cpu"), ("linux", "vulkan")):
            with self.assertRaises(RuntimeError):
                self.load(platform, device)
        with patch.object(self.model, "variant", "other"), self.assertRaises(RuntimeError):
            self.load("linux", "cpu")
        self.session.run.side_effect = RuntimeError()
        with self.assertRaises(RuntimeError):
            self.load("darwin", "metal")

    def test_never_return_partial_results(self):
        recognizer = self.load("linux", "cpu")
        for error in (InterruptedError(), OverflowError()):
            error.partial_result = Mock(text="Go")
            self.session.run.side_effect = error
            self.assertEqual(recognizer.transcribe(object()), "")
        self.session.run.side_effect = RuntimeError()
        with self.assertRaises(RuntimeError):
            recognizer.transcribe(object())
