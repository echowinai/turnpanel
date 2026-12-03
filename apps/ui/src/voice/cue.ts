/**
 * The two short sounds dictation makes, ported from v1: a rising sweep as the microphone opens and its mirror,
 * falling, once the words have landed. They are feedback only; the capsule is what says what is happening, so
 * every step here is best-effort and a page that can't play sound just stays quiet.
 *
 * Browsers only let a page start sound after a gesture, so the context is created (warmed) inside the press and
 * the tones play from it afterwards.
 */

let shared: AudioContext | null = null;

async function context(): Promise<AudioContext | null> {
  if (typeof AudioContext === "undefined") return null;
  try {
    shared ??= new AudioContext();
    if (shared.state === "suspended") await shared.resume().catch(() => undefined);
    return shared;
  } catch {
    return null;
  }
}

/** Call from the press itself, so the cue after it is allowed to play. */
export function warmCueAudio(): void {
  void context();
}

/** A quiet sine sweep, ramped in and out so neither end clicks. */
async function sweep(from: number, to: number, seconds: number): Promise<void> {
  const ctx = await context();
  if (!ctx) return;
  try {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const start = ctx.currentTime;
    const end = start + seconds;
    osc.type = "sine";
    osc.frequency.setValueAtTime(from, start);
    osc.frequency.linearRampToValueAtTime(to, end);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.09, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(end);
  } catch {
    // Sound is supporting feedback; the capsule stays authoritative.
  }
}

/** Rising: the microphone is opening. 75 ms, short enough to be over before the first word. */
export const playStartCue = (): Promise<void> => sweep(720, 840, 0.075);

/** Falling: the microphone has closed and the words are in the field. */
export const playEndCue = (): Promise<void> => sweep(840, 660, 0.09);
