/**
 * Moving between the right column's pages: the rules, apart from the registry that lists them, so they can be
 * tested without drawing anything.
 */

/** The page a stored or asked-for id names, or the first one when it names none (a page removed since). */
export function normalizePageId(value: unknown, ids: readonly string[]): string {
  return typeof value === "string" && ids.includes(value) ? value : (ids[0] ?? "");
}

/** The id `delta` pages from `current`, or null past either end (the column does not wrap). */
export function neighbourId(ids: readonly string[], current: string, delta: number): string | null {
  const at = ids.indexOf(current);
  if (at < 0) return null;
  return ids[at + delta] ?? null;
}

/** What a key on the page dots does: the id to select, or null when the key is not one of the dots'. */
export function dotKeyTarget(ids: readonly string[], current: string, key: string): string | null {
  const at = ids.indexOf(current);
  if (at < 0) return null;
  if (key === "ArrowRight") return ids[Math.min(ids.length - 1, at + 1)] ?? null;
  if (key === "ArrowLeft") return ids[Math.max(0, at - 1)] ?? null;
  if (key === "Home") return ids[0] ?? null;
  if (key === "End") return ids[ids.length - 1] ?? null;
  return null;
}

/** Sideways travel of a trackpad gesture that turns a page. */
export const WHEEL_THRESHOLD_PX = 60;
/** A longer gap between wheel events ends the gesture (a swipe's inertia arrives every frame until it dies). */
export const WHEEL_GAP_MS = 160;
/** Travel, either way, before a gesture is judged sideways or vertical. */
const WHEEL_DECIDE_PX = 8;
/**
 * During a spent gesture's inertia, a sideways step that rises again once the inertia has decayed below this share of
 * its peak is fingers coming back for another swipe the same way (inertia only slows down), as is one that much
 * bigger than the low it fell to, plus a few px of jitter.
 */
const INERTIA_DECAYED = 0.3;
const RISE_FACTOR = 2;
const RISE_JITTER_PX = 6;
/** How much more sideways than vertical a gesture must be to turn pages. */
const WHEEL_SIDEWAYS_RATIO = 1.5;

/**
 * Where one trackpad gesture over the column is. `deciding` until it has moved far enough to tell its axis, then
 * `vertical` (the page's own scroll), `content` (a sideways scroller under it takes it), `tracking` (dragging the
 * strip), or `spent` once it has turned its one page and only its inertia is left.
 */
export type WheelPhase = "deciding" | "vertical" | "content" | "tracking" | "spent";

export interface WheelState {
  phase: WheelPhase;
  /** Sideways and vertical travel gathered in this gesture. */
  x: number;
  y: number;
  /** When the last wheel event came. */
  at: number;
  /** The way the spent gesture turned, so a swipe back during its inertia counts as a new one. */
  turned: -1 | 0 | 1;
  /** A spent gesture's biggest sideways step since it turned, and the smallest since that peak. */
  peak: number;
  low: number;
}

export const freshWheel: WheelState = {
  phase: "deciding",
  x: 0,
  y: 0,
  at: Number.NEGATIVE_INFINITY,
  turned: 0,
  peak: 0,
  low: 0,
};

export interface WheelInput {
  deltaX: number;
  deltaY: number;
  now: number;
  /** Whether there is a page before (-1) or after (1) the current one. */
  canTurn: (direction: -1 | 1) => boolean;
  /** Whether something under the pointer can still scroll sideways that way (a code block, a wide table). */
  contentCanScroll: (direction: -1 | 1) => boolean;
}

export interface WheelStep {
  state: WheelState;
  /** 1 for the next page, -1 for the previous, 0 for none. */
  direction: -1 | 0 | 1;
  /** How far the strip follows the fingers, in px (negative toward the next page), 0 when it rests. */
  offset: number;
  /** The column took the event: stop the browser scrolling or going back a page with it. */
  consume: boolean;
}

/**
 * Feed one wheel event. `deltaX` already follows the system's natural scrolling setting, so a positive one moves
 * the content left: toward the next page, the way the fingers go. A gesture turns at most one page; its inertia is
 * swallowed until the events stop, it reverses, or it rises again the same way (another swipe).
 */
export function wheelStep(prev: WheelState, input: WheelInput): WheelStep {
  const { deltaX, deltaY, now } = input;
  let state: WheelState = now - prev.at > WHEEL_GAP_MS ? freshWheel : prev;
  const sign = Math.sign(deltaX) as -1 | 0 | 1;

  if (state.phase === "spent" && sign !== 0 && sign === -state.turned) state = freshWheel;
  if (state.phase === "spent" && sign === state.turned) {
    const size = Math.abs(deltaX);
    const rises =
      state.low <= state.peak * INERTIA_DECAYED && size >= state.low * RISE_FACTOR + RISE_JITTER_PX;
    if (rises) state = freshWheel;
    else if (size > state.peak) state = { ...state, peak: size, low: size };
    else state = { ...state, low: Math.min(state.low, size) };
  }
  if (state.phase === "spent")
    return { state: { ...state, at: now }, direction: 0, offset: 0, consume: true };
  if (state.phase === "vertical" || state.phase === "content") {
    return { state: { ...state, at: now }, direction: 0, offset: 0, consume: false };
  }

  const x = state.x + deltaX;
  const y = state.y + deltaY;
  if (state.phase === "deciding") {
    if (Math.abs(x) + Math.abs(y) < WHEEL_DECIDE_PX) {
      return { state: { ...state, x, y, at: now }, direction: 0, offset: 0, consume: false };
    }
    const sideways = Math.abs(x) > Math.abs(y) * WHEEL_SIDEWAYS_RATIO;
    const way = (x > 0 ? 1 : -1) as -1 | 1;
    const phase: WheelPhase = !sideways ? "vertical" : input.contentCanScroll(way) ? "content" : "tracking";
    if (phase !== "tracking")
      return { state: { ...freshWheel, phase, at: now }, direction: 0, offset: 0, consume: false };
  }

  const way = (x > 0 ? 1 : -1) as -1 | 1;
  // Past the first or last page the strip stays put: a give that springs back looked like a stuck swipe, worst over
  // an app, whose relayed wheel events come in bursts. Still consumed, so the browser doesn't go back a page.
  if (x !== 0 && !input.canTurn(way))
    return { state: { ...state, phase: "tracking", x, y, at: now }, direction: 0, offset: 0, consume: true };
  if (Math.abs(x) >= WHEEL_THRESHOLD_PX) {
    return {
      state: {
        ...freshWheel,
        phase: "spent",
        at: now,
        turned: way,
        peak: Math.abs(deltaX),
        low: Math.abs(deltaX),
      },
      direction: way,
      offset: 0,
      consume: true,
    };
  }
  return { state: { ...state, phase: "tracking", x, y, at: now }, direction: 0, offset: -x, consume: true };
}

/**
 * Content must be this much wider than its box for the box to count as scrolling sideways. A vertical list reports
 * `overflow-x: auto` as well (CSS turns the other axis's `visible` into `auto`), and a scrollbar gutter or a long
 * word can make it a few px wider, which must not take the swipe from the pages.
 */
export const SIDEWAYS_MIN_OVERFLOW_PX = 24;

/**
 * Could a sideways wheel step `direction` (1 scrolls right) be taken by a scroller between `target` and `stop`?
 * Only one with travel left that way counts, so a code block at its edge passes the swipe on to the pages.
 */
export function sidewaysScrollerTakes(target: EventTarget | null, stop: Element, direction: -1 | 1): boolean {
  let el = target instanceof Element ? target : null;
  while (el && el !== stop) {
    const { overflowX } = getComputedStyle(el);
    const max = el.scrollWidth - el.clientWidth;
    if (
      (overflowX === "auto" || overflowX === "scroll" || overflowX === "overlay") &&
      max > SIDEWAYS_MIN_OVERFLOW_PX
    ) {
      if (direction > 0 ? el.scrollLeft < max - 1 : el.scrollLeft > 1) return true;
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * A wheel event relayed out of an app's frame in the column (AppFrame), fired on the frame element: a wheel over
 * the app never reaches this window, and the column turns its pages on it as on its own.
 */
export const RELAYED_WHEEL_EVENT = "tp:wheel";
export interface RelayedWheelDetail {
  deltaX: number;
  deltaY: number;
  /** The app scrolls sideways with it itself. */
  appScrolls: boolean;
}
