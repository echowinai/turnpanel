"""One offline English recognizer shared by the worker's serial requests."""

import os
import sys
from importlib.metadata import version

import numpy as np


class Parakeet:
    def __init__(self, weights, threads):
        # Bind only the wheel installed by setup, even on a developer machine.
        os.environ.pop("TRANSCRIBE_LIBRARY", None)
        os.environ["TRANSCRIBE_NATIVE_PROVIDER"] = "transcribe-cpp-native"
        for package in ("transcribe-cpp", "transcribe-cpp-native"):
            if version(package) != "0.6.0":
                raise RuntimeError("Unexpected transcribe.cpp version")
        import transcribe_cpp as native

        native.set_log_callback(None)
        backend = {"darwin": "metal", "linux": "cpu"}[sys.platform]
        self.model = native.Model(str(weights / "parakeet-tdt-0.6b-v2-Q8_0.gguf"), backend=backend)
        if (self.model.device.kind != backend or self.model.arch != "parakeet"
                or self.model.variant != "tdt-0.6b-v2"
                or self.model.capabilities.native_sample_rate != 16000):
            raise RuntimeError("Unexpected recognition model or device")
        self.session = self.model.session(n_threads=threads)
        self.session.run(np.zeros(16000, dtype=np.float32))
        self.incomplete = (native.Aborted, native.OutputTruncated)

    def transcribe(self, samples):
        try:
            return self.session.run(samples).text.strip()
        except self.incomplete:
            # These exceptions carry a partial_result. Never submit its prefix.
            return ""
