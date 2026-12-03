/**
 * Inertia for the wheel a person sends to the remote page (browser.md section 3). The remote Chromium runs
 * headless and scrolls each wheel event by exactly its delta, so a gesture that stops while still moving fast
 * would stop dead. When the wheel goes quiet while it was still fast, the scroll carries on and slows down, as a
 * local page would. A trackpad whose system already adds momentum slows to a stop by itself, so its gesture
 * ends slow and gets nothing extra.
 */

/** The wheel counts as stopped once no event has come for this long. */
export const QUIET_MS = 50;
/** Only the events this recent count towards the speed the gesture ends at. */
const WINDOW_MS = 100;
/** Fewer events than this in the window is a step, not a moving gesture: a single wheel click. */
const MIN_EVENTS = 3;
/** Slower than this (pixels per millisecond) at the end and nothing carries on. */
const START_SPEED = 0.3;
/** Below this the carried scroll stops. */
const STOP_SPEED = 0.02;
/** Speed decays as exp(-t / TAU_MS). */
const TAU_MS = 300;
/** One gesture carries on at most this fast, so a fast wheel spin can't throw the page to its end. */
const MAX_SPEED = 4;

type Sample = { t: number; dx: number; dy: number };

export type Fling = { vx: number; vy: number; t: number };

export class WheelInertia {
  private samples: Sample[] = [];

  /** A wheel event the person made. Any carried scroll stops; the caller sends the event itself. */
  wheel(t: number, dx: number, dy: number): void {
    const last = this.samples.at(-1);
    // A reversal starts a new gesture.
    if (last && (Math.sign(dy) * Math.sign(last.dy) < 0 || Math.sign(dx) * Math.sign(last.dx) < 0))
      this.samples = [];
    this.samples.push({ t, dx, dy });
    this.samples = this.samples.filter((s) => t - s.t <= WINDOW_MS);
  }

  /** The wheel has been quiet since `t`: the fling to run, if the gesture ended fast enough to need one. */
  release(t: number): Fling | null {
    const samples = this.samples.filter((s) => t - s.t <= WINDOW_MS + QUIET_MS);
    this.samples = [];
    const first = samples[0];
    const last = samples.at(-1);
    if (samples.length < MIN_EVENTS || !first || !last) return null;
    // Speed over the window up to the last event; the first event's delta happened before the window opened.
    const span = last.t - first.t;
    if (span <= 0) return null;
    let dx = 0;
    let dy = 0;
    for (const s of samples.slice(1)) {
      dx += s.dx;
      dy += s.dy;
    }
    const vx = dx / span;
    const vy = dy / span;
    const speed = Math.hypot(vx, vy);
    if (speed < START_SPEED) return null;
    const scale = Math.min(1, MAX_SPEED / speed);
    return { vx: vx * scale, vy: vy * scale, t };
  }
}

/** Moves the fling on to `t`: the deltas to send now, or null once it has slowed to a stop. */
export function step(fling: Fling, t: number): { dx: number; dy: number } | null {
  const dt = t - fling.t;
  if (dt <= 0) return { dx: 0, dy: 0 };
  const decay = Math.exp(-dt / TAU_MS);
  // The distance covered between the two moments, integrating the decaying speed.
  const travel = TAU_MS * (1 - decay);
  const out = { dx: fling.vx * travel, dy: fling.vy * travel };
  fling.vx *= decay;
  fling.vy *= decay;
  fling.t = t;
  if (Math.hypot(fling.vx, fling.vy) < STOP_SPEED) return null;
  return out;
}
