process.env.ORT_DISABLE_TELEMETRY = "1";
const ort = await import("onnxruntime-node");

// A Hann-windowed 320-point real spectrum via Goertzel, including DC and Nyquist.
const window = Float64Array.from({ length: 320 }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 319));
const coefficients = Float64Array.from({ length: 161 }, (_, i) => 2 * Math.cos((2 * Math.PI * i) / 320));
function spectrum(frame) {
  const x = window.map((w, i) => w * frame[i]);
  const bins = coefficients.map((c) => {
    let a = 0,
      b = 0;
    for (let i = 0; i < x.length; i++) {
      const next = x[i] + c * a - b;
      b = a;
      a = next;
    }
    return Math.sqrt(Math.max(0, a * a + b * b - c * a * b));
  });
  const length = Math.max(Math.hypot(...bins), 1e-9);
  return bins.map((v) => v / length);
}

export function stationaryTone(samples) {
  const frames = [];
  for (let i = 0; i + 320 <= samples.length; i += 320) frames.push(samples.subarray(i, i + 320));
  const energies = frames.map((frame) => Math.hypot(...frame));
  const floor = 0.15 * Math.max(...energies);
  const active = frames.filter((_, i) => energies[i] > floor);
  if (active.length < 5) return false;
  const spectra = active.map(spectrum);
  const median = coefficients.map((_, i) => {
    const values = Float64Array.from(spectra, (s) => s[i]).sort();
    const middle = values.length >> 1;
    return (values[middle] + values[(values.length - 1) >> 1]) / 2;
  });
  const norm = Math.max(Math.hypot(...median), 1e-9);
  return spectra.slice(1, -1).every((s) => s.reduce((sum, v, i) => sum + v * median[i], 0) > 0.995 * norm);
}

export async function createDetector(path) {
  const model = await ort.InferenceSession.create(path, {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
    extra: { "session.intra_op.allow_spinning": "0", "session.inter_op.allow_spinning": "0" },
  });
  return { accepts: (samples, signal) => accepts(model, samples, signal), dispose: () => model.release() };
}

export async function accepts(model, samples, signal) {
  let peak = 0;
  for (const v of samples) peak = Math.max(peak, Math.abs(v));
  if (samples.length < 3200 || peak < 0.004 || stationaryTone(samples)) return false;
  // Scale only Silero's copy. Context and recurrent state belong to this candidate.
  const audio = new Float32Array(64 + Math.ceil(samples.length / 512) * 512);
  for (let i = 0; i < samples.length; i++) audio[64 + i] = samples[i] * (0.25 / peak);
  let state = new ort.Tensor("float32", new Float32Array(256), [2, 1, 128]);
  const sr = new ort.Tensor("int64", BigInt64Array.of(16000n), []);
  let consecutive = 0;
  for (let i = 0; i < samples.length && !signal.aborted; i += 512) {
    const input = new ort.Tensor("float32", audio.subarray(i, i + 576), [1, 576]);
    const { output, stateN } = await model.run({ input, state, sr });
    state = stateN;
    consecutive = output.data[0] >= 0.5 ? consecutive + 1 : 0;
    if (consecutive >= 3) return true;
  }
  return false;
}
