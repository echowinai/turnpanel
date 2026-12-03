/**
 * Microphone samples to what the server takes: 16 kHz, 16 bit, mono, in frames of 20 ms (voice.md section 3).
 * Pure functions and small classes, so every step is tested without an audio device.
 */

export const UP_SAMPLE_RATE = 16_000;
/** 20 ms at 16 kHz: small enough for low latency, large enough that the framing overhead is negligible. */
export const FRAME_SAMPLES = 320;

export function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round((samples[i] ?? 0) * 32768)));
  }
  return out;
}

export function int16ToFloat(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = (pcm[i] ?? 0) / 32768;
  return out;
}

/**
 * Brings blocks of any length from one rate to another, remembering the fractional position between calls so
 * block edges don't click. Linear interpolation is enough for speech. Browsers that ignore the 16 kHz request
 * for an audio context (Safari) hand us 44.1 or 48 kHz, which is why this exists.
 */
export class StreamResampler {
  private position = 0;
  private last = 0;

  constructor(
    private readonly from: number,
    private readonly to: number,
  ) {}

  process(input: Float32Array): Float32Array {
    if (this.from === this.to) return input;
    const step = this.from / this.to;
    const out: number[] = [];
    // Position 0 is the last sample of the previous block, 1 is the first of this one.
    while (this.position < input.length) {
      const index = Math.floor(this.position);
      const a = index === 0 ? this.last : (input[index - 1] ?? 0);
      const b = input[index] ?? 0;
      const frac = this.position - index;
      out.push(a * (1 - frac) + b * frac);
      this.position += step;
    }
    this.position -= input.length;
    this.last = input[input.length - 1] ?? this.last;
    return Float32Array.from(out);
  }
}

/** Collects samples and hands them back in frames of exactly `size`. */
export class FrameCutter {
  private pending = new Int16Array(0);

  constructor(private readonly size: number = FRAME_SAMPLES) {}

  push(samples: Int16Array): Int16Array[] {
    const merged = new Int16Array(this.pending.length + samples.length);
    merged.set(this.pending, 0);
    merged.set(samples, this.pending.length);
    const frames: Int16Array[] = [];
    let at = 0;
    while (at + this.size <= merged.length) {
      frames.push(merged.slice(at, at + this.size));
      at += this.size;
    }
    this.pending = merged.slice(at);
    return frames;
  }

  /** What is left over, for the end of a session. */
  flush(): Int16Array {
    const rest = this.pending;
    this.pending = new Int16Array(0);
    return rest;
  }
}

/** Root mean square level, 0 to 1. */
export function level(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  return Math.sqrt(sum / samples.length);
}
