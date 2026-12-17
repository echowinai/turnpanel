"""Streaming, level-dependent harshness reduction at 48 kHz."""

import numpy as np
from scipy.signal import firwin, lfilter


class Polish:
    def __init__(self):
        # Matched FIR delay avoids phase shifts between bands.
        self.filters = [firwin(129, hz, fs=48000) for hz in (2050, 4800, 13700)]
        self.memory = [np.zeros(128) for _ in self.filters]
        self.previous = np.zeros(2)
        self.first = True

    def __call__(self, x):
        bands = []
        for i, h in enumerate(self.filters):
            y, self.memory[i] = lfilter(h, [1.0], x, zi=self.memory[i])
            bands.append(y)
        low, mid, top = bands
        result = low
        for i, (band, threshold, limit) in enumerate(
            ((mid - low, -30, 3.5), (top - mid, -37, 4.5))
        ):
            # Estimate energy every ms and smooth the gain through chunk edges.
            energy = np.mean(band.reshape(-1, 48) ** 2, axis=1)
            target = np.clip(
                (10 * np.log10(energy + 1e-12) - threshold) * 0.47, 0, limit
            )
            env = [self.previous[i]]
            for v in target:
                env.append(env[-1] + (v - env[-1]) * (0.48 if v > env[-1] else 0.04))
            self.previous[i] = env[-1]
            db = np.interp(np.arange(len(x)) / 48, np.arange(len(env)), env)
            result = result + band * 10 ** (-db / 20)
        if self.first:
            result[:240] *= np.sin(np.linspace(0, np.pi / 2, 240)) ** 2
            self.first = False
        return result.astype(np.float32)
