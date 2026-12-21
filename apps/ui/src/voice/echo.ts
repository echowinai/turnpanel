export const ONSET_BLOCKS = 12;
const TRACK_BLOCKS = 5;

/**
 * Fit a delayed, scaled copy of the graph output to one capture block.
 * Keep the residual, including independent speech. Never gate on level alone.
 * Runs on the page, outside the audio render thread.
 */
export class EchoFilter {
  private history = new Float32Array(0);
  private remaining = 0;
  private delay = 0;
  private confidence = 0;
  private readonly rate: number;

  constructor(rate: number) {
    this.rate = rate;
  }

  reset(): void {
    this.history.fill(0);
    this.remaining = 0;
    this.delay = 0;
    this.confidence = 0;
  }

  /**
   * A reliable delay can arrive after the first syllable. Fit one gain over
   * the already buffered onset at that delay. Previously subtracted blocks
   * are orthogonal to the reference and must not be subtracted twice.
   */
  cleanOnset(blocks: Float32Array[]): Float32Array[] {
    const n = blocks[0]?.length;
    if (!n || this.confidence !== TRACK_BLOCKS || blocks.some((b) => b.length !== n)) return blocks;
    const offset = this.history.length - this.delay - n * blocks.length;
    if (offset < 0) return blocks;
    let cross = 0;
    let power = 0;
    let referencePower = 0;
    let matches = 0;
    const parts = blocks.map((block, j) => {
      const ref = this.history.subarray(offset + j * n, offset + (j + 1) * n);
      let dot = 0;
      let energy = 0;
      let input = 0;
      for (let i = 0; i < n; i++) {
        const x = ref[i] ?? 0;
        const y = block[i] ?? 0;
        dot += x * y;
        energy += x * x;
        input += y * y;
      }
      if (dot * dot > 0.04 * energy * input) {
        cross += dot;
        power += input;
        referencePower += energy;
        matches++;
      }
      return { ref, dot, energy };
    });
    if (matches < 3 || cross * cross < 0.12 * referencePower * power || Math.abs(cross) > 4 * referencePower)
      return blocks;
    const gain = cross / referencePower;
    return blocks.map((block, j) => {
      const part = parts[j];
      // Skip blocks where the fit would add energy, including reference gaps.
      if (!part || 2 * gain * part.dot <= gain * gain * part.energy) return block;
      return block.map((v, i) => v - gain * (part.ref[i] ?? 0));
    });
  }

  process(mic: Float32Array, render: Float32Array): Float32Array {
    const n = mic.length;
    if (n !== render.length || n < 32) {
      this.reset();
      return mic;
    }
    if (render.some((v) => v !== 0)) this.remaining = this.rate + 2 * n;
    if (!this.remaining) return mic;
    this.remaining = Math.max(0, this.remaining - n);
    const size = this.rate + ONSET_BLOCKS * n;
    if (this.history.length !== size) this.history = new Float32Array(size);
    this.history.copyWithin(0, n);
    const h = this.history.subarray(size - this.rate - n);
    h.set(render, this.rate);
    if (!this.remaining) {
      this.reset();
      return mic;
    }
    this.confidence = Math.max(0, this.confidence - 1);

    let power = 0;
    for (let i = 0; i < n; i++) power += (mic[i] ?? 0) ** 2;
    if (!power) return mic;

    // Rank lags cheaply on 32 samples, then require a full-block fit.
    const stride = Math.floor(n / 32);
    const step = Math.max(1, Math.round(this.rate / 16000));
    let best = 0;
    let offset = this.rate - this.delay;
    let gain = 0;
    function score(start: number, skip: number) {
      let dot = 0;
      let energy = 0;
      for (let i = 0; i < n; i += skip) {
        const ref = h[start + i] ?? 0;
        dot += ref * (mic[i] ?? 0);
        energy += ref * ref;
      }
      if (energy > 0 && dot * dot > best * energy) {
        best = (dot * dot) / energy;
        offset = start;
        gain = dot / energy;
      }
    }
    score(offset, 1);
    if (best < power * 0.9999) {
      const previous = offset;
      best = 0;
      for (let start = 0; start <= this.rate; start += step) score(start, stride);
      const candidate = offset;
      best = 0;
      score(previous, 1);
      for (let i = Math.max(0, candidate - step); i <= Math.min(this.rate, candidate + step); i++)
        score(i, 1);
    }
    // Only subtract when the reference explains at least 81% of block energy.
    if (best < power * 0.81 || Math.abs(gain) > 4) return mic;
    const tracked = this.confidence > 0 && Math.abs(this.rate - offset - this.delay) <= 2 * step;
    this.delay = this.rate - offset;
    this.confidence = TRACK_BLOCKS;
    // A single similar vowel is ambiguous. Require a stable delay unless nearly exact.
    if (!tracked && best < power * 0.995) return mic;
    // Below -20 dB relative gain, even a quiet reply can be comparable
    // to the reflection. Leave these mixtures alone unless the residual
    // is negligible (RMS <= 1e-6, well below one PCM16 step).
    if (Math.abs(gain) < 0.1 && power - best > n * 1e-12) return mic;
    return mic.map((v, i) => v - gain * (h[offset + i] ?? 0));
  }
}
