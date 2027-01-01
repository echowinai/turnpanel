/**
 * Finds where a person starts and stops talking in a stream of 16 kHz microphone samples, so a hands-free
 * session knows when an utterance is complete (voice.md section 3, "Local voice"). Keep the onset while checking for
 * voiced sound. Starting speech cancels a reply, so a tentative onset must have no side effects.
 */

const FRAME = 320; // 20 ms
/** Speech starts when this many of the last ten frames contain sound, including at least four voiced frames. */
const START_ACTIVE = 6;
/** Quiet for this long after speech ends the utterance. */
const END_QUIET_FRAMES = 40; // 800 ms
/** Kept from before the start so the first consonant isn't cut. */
const LEAD_FRAMES = 15; // 300 ms
/** Kept of the closing quiet. */
const TAIL_FRAMES = 10; // 200 ms
const MIN_VOICED = 4;
const FLOOR_RMS = 150;
const MAX_NOISE_RMS = 1500;
const INITIAL_NOISE = 50;
export const MAX_UTTERANCE_SECONDS = 35;
const MAX_FRAMES = (MAX_UTTERANCE_SECONDS * 16_000) / FRAME;

// For a single sine, x[i-d] + x[i+d] is a constant multiple of x[i].
// Reject near-perfect fits, including a ringing tone fading after a click.
function singleTone(frame: Int16Array): boolean {
  let energy = 0;
  let sides = 0;
  let cross = 0;
  for (let i = 10; i < FRAME - 10; i++) {
    const x = frame[i] ?? 0;
    const y = (frame[i - 10] ?? 0) + (frame[i + 10] ?? 0);
    energy += x * x;
    sides += y * y;
    cross += x * y;
  }
  return sides * energy - cross * cross < 0.001 * energy * energy;
}

// A vowel repeats at a pitch period. Compare overlapping, mean-centred samples
// at 80 to 400 Hz. Require a trough first so a slow ramp cannot pass at short lags.
function periodic(frame: Int16Array, mean: number): boolean {
  let trough = false;
  for (let lag = 20; lag <= 200; lag += 2) {
    let cross = 0;
    let left = 0;
    let right = 0;
    for (let i = lag; i < FRAME; i += 2) {
      const a = (frame[i] ?? 0) - mean;
      const b = (frame[i - lag] ?? 0) - mean;
      cross += a * b;
      left += a * a;
      right += b * b;
    }
    if (cross < 0) trough = true;
    if (trough && lag >= 40 && cross > 0.62 * Math.sqrt(left * right)) return !singleTone(frame);
  }
  return false;
}

export class SpeechGate {
  constructor(private readonly onStart?: () => void) {}

  private carry = new Int16Array(0);
  private lead: Int16Array[] = [];
  private recent: { active: boolean; voicedLevel: number }[] = [];
  private frames: Int16Array[] = [];
  private speaking = false;
  private quiet = 0;
  private noise = INITIAL_NOISE;
  get inSpeech() {
    return this.speaking;
  }
  get active() {
    return this.speaking || this.recent.some((f) => f.voicedLevel > 0);
  }

  /** Feeds microphone samples. Returns an utterance when one has just ended. */
  push(pcm: Int16Array): Int16Array | undefined {
    const all = new Int16Array(this.carry.length + pcm.length);
    all.set(this.carry);
    all.set(pcm, this.carry.length);
    let done: Int16Array | undefined;
    let at = 0;
    for (; at + FRAME <= all.length; at += FRAME) {
      const ended = this.frame(all.slice(at, at + FRAME));
      done ??= ended;
    }
    this.carry = all.slice(at);
    return done;
  }

  /** Ends the utterance in progress now, if there is one worth transcribing. */
  flush(): Int16Array | undefined {
    const out = this.speaking ? this.take(0) : undefined;
    this.reset();
    return out;
  }

  /** Forgets what was heard so far, for when the reply starts playing. */
  reset(): void {
    this.carry = new Int16Array(0);
    this.lead = [];
    this.recent = [];
    this.frames = [];
    this.speaking = false;
    this.noise = INITIAL_NOISE;
    this.quiet = 0;
  }

  private frame(frame: Int16Array): Int16Array | undefined {
    let sum = 0;
    let squares = 0;
    for (const v of frame) {
      sum += v;
      squares += v * v;
    }
    const mean = sum / FRAME;
    const rms = Math.sqrt(Math.max(0, squares / FRAME - mean * mean));
    // A strong pitch can emerge below the previous room level after a noisy start.
    // In quiet rooms, allow softer pitched frames. Keep the unvoiced
    // threshold and cap the effect of a previously noisy room.
    const pitchFloor = Math.min(FLOOR_RMS, Math.max(80, this.noise * 2));
    const voiced = rms > pitchFloor && periodic(frame, mean);
    const active = voiced || rms > Math.max(FLOOR_RMS, this.noise * 2);
    if (!this.speaking) {
      // Digital playback silence is not a room measurement. Bound the influence
      // of a transient so a quiet voice can follow it immediately.
      if (!voiced && rms > 0)
        this.noise = Math.min(
          MAX_NOISE_RMS,
          this.noise + (Math.min(rms, this.noise * 2) - this.noise) * 0.05,
        );
      this.lead.push(frame);
      if (this.lead.length > LEAD_FRAMES) this.lead.shift();
      this.recent.push({ active, voicedLevel: voiced ? rms : 0 });
      if (this.recent.length > 10) this.recent.shift();
      if (this.recent.filter((f) => f.active).length < START_ACTIVE) return undefined;
      const levels = this.recent.map((f) => f.voicedLevel).filter(Boolean);
      // Steady hum can be both loud and periodic. Look for a changing envelope.
      if (levels.length < MIN_VOICED || Math.max(...levels) < Math.min(...levels) * 1.25) return undefined;
      this.speaking = true;
      this.frames = this.lead;
      this.lead = [];
      this.recent = [];
      this.quiet = 0;
      this.onStart?.();
      return undefined;
    }
    this.frames.push(frame);
    this.quiet = voiced ? 0 : this.quiet + 1;
    if (this.quiet < END_QUIET_FRAMES && this.frames.length < MAX_FRAMES) return undefined;
    const out = this.take(Math.max(0, this.quiet - TAIL_FRAMES));
    this.reset();
    return out;
  }

  private take(dropFromEnd: number): Int16Array | undefined {
    const kept = this.frames.slice(0, this.frames.length - dropFromEnd);
    const out = new Int16Array(kept.length * FRAME);
    for (const [i, f] of kept.entries()) out.set(f, i * FRAME);
    return out;
  }
}
