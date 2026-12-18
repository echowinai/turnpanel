"""Offline speech confirmation for completed 16 kHz microphone candidates."""

import numpy as np
import onnxruntime as ort


def stationary_tone(samples):
    """Look for the same narrow spectrum despite a changing envelope."""
    frames = samples[: len(samples) // 320 * 320].reshape(-1, 320)
    energy = np.linalg.norm(frames, axis=1)
    # Ignore quiet padding and allow partial frames at either edge.
    active = frames[energy > 0.15 * energy.max()]
    if len(active) < 5:
        return False
    spectrum = np.abs(np.fft.rfft(active * np.hanning(320)))
    spectrum /= np.maximum(np.linalg.norm(spectrum, axis=1, keepdims=True), 1e-9)
    template = np.median(spectrum, axis=0)
    similarity = spectrum @ template / max(np.linalg.norm(template), 1e-9)
    return np.all(similarity[1:-1] > 0.995)


def completed_transcript(tok, ids):
    # The graph can exhaust its generation budget mid-loop. Never send
    # a partial request, even when the decoded prefix looks plausible.
    if not len(ids) or ids[-1] != tok.token_to_id("<|endoftext|>"):
        return ""
    return tok.decode(ids.tolist(), skip_special_tokens=True).strip()


class SpeechDetector:
    def __init__(self, path):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.model = ort.InferenceSession(
            str(path), options, providers=["CPUExecutionProvider"]
        )

    def accepts(self, samples):
        if stationary_tone(samples):
            return False
        # Silero v6 uses 32 ms steps with 4 ms of left context. The worker
        # serves multiple sessions, so never carry context between requests.
        state = np.zeros((2, 1, 128), dtype=np.float32)
        rate = np.array(16000, dtype=np.int64)
        # Give quiet answers the same detector input as louder renditions.
        # Leave the recognizer's waveform and the server onset floor intact.
        scaled = samples * (0.25 / max(float(np.max(np.abs(samples))), 1e-6))
        audio = np.pad(scaled, (64, -len(samples) % 512))
        consecutive = 0
        for start in range(0, len(samples), 512):
            score, state = self.model.run(
                None,
                {"input": audio[None, start : start + 576], "state": state, "sr": rate},
            )
            # A single spike is insufficient. Three frames still allow a
            # short answer, without depending on volume or decoded words.
            consecutive = consecutive + 1 if score.item() >= 0.5 else 0
            if consecutive >= 3:
                return True
        return False
