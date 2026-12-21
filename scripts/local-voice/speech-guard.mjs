// Line-local failures expose only a fixed reason to the worker.
export class UnsafeSpeech extends Error {}

export function checkTokens(tokens) {
  for (let period = 1; period <= 4; period++) {
    const start = tokens.length - period * (period === 1 ? 5 : 4);
    if (start < 0) continue;
    let i = start + period;
    while (i < tokens.length && tokens[i] === tokens[i - period]) i++;
    if (i === tokens.length) throw new UnsafeSpeech("token-loop");
  }
}

// Mixed-radix FFT keeps the exact 24 kHz / frame length bins, including
// partial frames. A prime remainder falls back to a direct DFT.
function powerSpectrum(samples) {
  const n = samples.length;
  const cos = new Float64Array(n);
  const sin = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
    samples[i] *= 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  }
  const real = new Float64Array(n);
  const imag = new Float64Array(n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  function transform(offset, stride, out, size) {
    if (size === 1) {
      real[out] = samples[offset];
      return;
    }
    let radix = 2;
    while (size % radix) radix++;
    const width = size / radix;
    for (let j = 0; j < radix; j++) {
      transform(offset + j * stride, stride * radix, out + j * width, width);
    }
    for (let k = 0; k < size; k++) {
      let x = 0;
      let y = 0;
      for (let j = 0; j < radix; j++) {
        const i = out + j * width + (k % width);
        const angle = (j * k * stride) % n;
        x += real[i] * cos[angle] - imag[i] * sin[angle];
        y += real[i] * sin[angle] + imag[i] * cos[angle];
      }
      re[k] = x;
      im[k] = y;
    }
    for (let k = 0; k < size; k++) {
      real[out + k] = re[k];
      imag[out + k] = im[k];
    }
  }
  transform(0, 1, 0, n);
  return real.slice(0, 1 + Math.floor(n / 2)).map((x, i) => x * x + imag[i] ** 2);
}

export function tonePeak(frame) {
  if (!Buffer.isBuffer(frame) || !frame.length || frame.length % 2 || frame.length > 3840) {
    throw new UnsafeSpeech("invalid");
  }
  const n = frame.length / 2;
  if (n < 480) return null;
  const samples = new Float64Array(n);
  let energy = 0;
  for (let i = 0; i < n; i++) {
    samples[i] = frame.readInt16LE(2 * i) / 32768;
    energy += samples[i] ** 2;
  }
  if (energy < n * 0.012 ** 2) return null;
  const power = powerSpectrum(samples);
  const k = power.indexOf(Math.max(...power));
  const hz = (k * 24000) / n;
  const sum = (bins) => bins.reduce((a, b) => a + b, 0);
  return hz >= 500 && sum(power.subarray(k - 2, k + 3)) > 0.35 * sum(power) ? hz : null;
}

export async function* guarded(frames, signal) {
  const pending = [];
  let previous = null;
  for await (const frame of frames) {
    if (signal?.aborted) return;
    const hz = tonePeak(frame);
    const low = hz !== null && hz < 800;
    if (hz === null || Math.abs(hz - previous) > (low ? 12.5 : 50)) {
      while (pending.length) {
        if (signal?.aborted) return;
        yield pending.shift();
      }
    }
    previous = hz;
    if (signal?.aborted) return;
    if (hz === null) yield frame;
    else if (pending.push(frame) >= (low ? 5 : 3)) throw new UnsafeSpeech("tone");
  }
  // Reaching this point requires clean EOF. Never drain on failure or abort.
  for (const frame of pending) {
    if (signal?.aborted) return;
    yield frame;
  }
}
