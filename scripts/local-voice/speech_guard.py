"""Line-local checks before synthesized PCM leaves the worker."""

import numpy as np


class UnsafeSpeech(Exception):
    """Discard the rest of this line, including any pending audio."""


def tone_peak(frame):
    """Frequency of a strong narrow peak in one 24 kHz PCM frame, if any."""
    if not frame or len(frame) % 2 or len(frame) > 3840:
        raise UnsafeSpeech("invalid")
    x = np.frombuffer(frame, dtype="<i2").astype(float) / 32768
    if len(x) < 480 or x @ x < len(x) * 0.012**2:
        return None
    power = np.abs(np.fft.rfft(x * np.hanning(len(x)))) ** 2
    k = int(power.argmax())
    hz = k * 24000 / len(x)
    # Include adjacent bins for a drifting pitch. Speech can briefly have a
    # strong upper harmonic, so require persistence across frames below.
    if hz >= 500 and power[k - 2 : k + 3].sum() > 0.35 * power.sum():
        return hz
    return None


def guarded(frames, stopped, *, soprano):
    """Hold candidate tones until they resolve, never flush on failure."""
    pending = []
    peaks = []
    for frame in frames:
        if stopped.is_set():
            return
        hz = tone_peak(frame)
        # Lower harmonics are common in vowels. Require a longer, steadier
        # peak there, including the 562 Hz loop in the request cue.
        # Trelis can be waiting for more input after a single voiced frame.
        # Keep the lower band specific to Soprano's complete sentences.
        if not soprano and hz is not None and hz < 800:
            hz = None
        low = hz is not None and hz < 800
        if hz is None or (peaks and abs(hz - peaks[-1]) > (12.5 if low else 50)):
            peaks.clear()
        if hz is not None:
            peaks.append(hz)
            if len(peaks) >= (5 if low else 3):
                raise UnsafeSpeech("tone")
        pending.append(frame)
        while len(pending) > len(peaks):
            if stopped.is_set():
                return
            yield pending.pop(0)
    for frame in pending:
        if stopped.is_set():
            return
        yield frame
