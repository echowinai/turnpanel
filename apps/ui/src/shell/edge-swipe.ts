import { useCallback, useEffect, useRef, useState } from "react";

import { DEFAULT_RIGHT_SIDEBAR_WIDTH_PX } from "./sidebar-width";

/**
 * Touch swipe gestures for docked columns and mobile drawers, owned by the frame:
 *   - swipe right anywhere in the viewport → open the left (nav) drawer
 *   - swipe left  anywhere in the viewport → open the right (pages) drawer
 *   - swipe back while a drawer is open    → close it
 *
 * The right drawer is a pager: its position runs from 0 (the main window) through 1..N, one step per page of the
 * right column (recents/pages.tsx). The finger drags that position continuously, the first step slides the drawer
 * over the main window and later ones slide the pages inside it; on release it settles on a whole page.
 *
 * During the gesture the matching drawer tracks the finger (progress 0–1).
 * On release it settles open or closed from progress + fling velocity so the
 * motion feels continuous rather than a snap at touchend.
 *
 * Progress never becomes React state on the hot path. It lives in
 * `progressRef` and is painted straight onto the registered panel/scrim DOM
 * nodes (`registerLeftPanel`/`registerLeftScrim`/`registerRightPanel`/
 * `registerRightScrim`) on every touchmove sample and every settle-spring
 * tick. A drag or settle used to call `setState` once per rAF, and even that
 * coalesced rate was enough to re-render Panels → MainArea → the whole
 * `Routes` tree (ChatWindow, SystemStats, …) every frame, one full React
 * commit per frame is what froze mid-range Android phones after a few
 * seconds of swiping. Writing `style.transform`/`style.opacity` directly
 * skips React entirely for the 60fps part of the gesture. React state is
 * reserved for what actually changes rarely: `leftVisible`/`rightVisible`
 * (mount gates, flipped a couple of times per gesture) and `dragging`.
 *
 * Gestures can start mid-viewport (not only at the screen edge), Android
 * system navigation owns the edges. Until a horizontal gesture locks in,
 * native scrolling is untouched. After lock we preventDefault on touchmove
 * so the page doesn't scroll under the drag.
 *
 * Touches that begin on a horizontally scrollable element are ignored so
 * table/code-block pans don't open drawers.
 *
 * The `*Enabled` flags gate each side; docked mode uses the same direction
 * mapping but commits column visibility on release without drawer animation.
 */
export interface EdgeSwipeOptions {
  /** Docked columns commit on release and never paint drawer overlays or page through apps. */
  docked?: boolean;
  openLeft: () => void;
  openRight: () => void;
  closeLeft: () => void;
  closeRight: () => void;
  leftOpen: boolean;
  rightOpen: boolean;
  /** How many pages the right drawer holds, which page (0-based) it is on, and the way to change it. */
  rightPages: number;
  rightPage: number;
  setRightPage: (index: number) => void;
  leftEnabled: boolean;
  rightEnabled: boolean;
}

export interface DrawerSwipeState {
  /** Mount gate: true while the left drawer should be in the DOM at all
   *  (committed open, mid-drag, or mid-settle in either direction). Replaces
   *  the old `leftProgress > PROGRESS_VISIBLE || navOpen` check now that
   *  progress itself is never rendered. */
  leftVisible: boolean;
  rightVisible: boolean;
  /** True while a finger is driving a drawer. */
  dragging: boolean;
  /** Register (or unregister with `null`) the left drawer's panel element so
   *  the hook can paint its transform imperatively. Applies the current
   *  progress synchronously on registration so a mid-gesture mount never
   *  flashes at the wrong position. */
  registerLeftPanel: (el: HTMLElement | null) => void;
  /** Register the left drawer's scrim element for imperative opacity. */
  registerLeftScrim: (el: HTMLElement | null) => void;
  registerRightPanel: (el: HTMLElement | null) => void;
  registerRightScrim: (el: HTMLElement | null) => void;
  /** The strip of pages inside the right drawer, painted from the same position. */
  registerRightStrip: (el: HTMLElement | null) => void;
}

/**
 * A drawer swipe that happened where this window's own touch listeners cannot
 * see it, inside an app's sandboxed frame (AppFrame relays the `tp:gesture`
 * messages of the host's gesture script in the app's page). Coordinates are
 * this window's viewport. The frame already decided the swipe is sideways,
 * heads toward a live drawer and is not its own, so the sample goes through the SAME
 * gesture logic as a real touch.
 */
export type ForwardedSwipePhase = "start" | "move" | "end" | "cancel";

let forwardedSwipeSink: ((phase: ForwardedSwipePhase, x: number, y: number) => void) | null = null;

/** Feed one forwarded swipe sample to the mounted drawers (no-op when none are). */
export const forwardEdgeSwipe = (phase: ForwardedSwipePhase, x: number, y: number): void => {
  forwardedSwipeSink?.(phase, x, y);
};

/** Which drawers a swipe would move (left by a rightward swipe, right by a leftward one): what an app's frame should relay (AppFrame tells it). */
export interface EdgeSwipeSides {
  left: boolean;
  right: boolean;
}

let edgeSwipeSides: EdgeSwipeSides = { left: false, right: false };
const sidesListeners = new Set<(sides: EdgeSwipeSides) => void>();

/** The sides now live, and every change after, until the returned function unsubscribes. */
export const watchEdgeSwipeSides = (listener: (sides: EdgeSwipeSides) => void): (() => void) => {
  sidesListeners.add(listener);
  listener(edgeSwipeSides);
  return () => {
    sidesListeners.delete(listener);
  };
};

const publishEdgeSwipeSides = (sides: EdgeSwipeSides): void => {
  if (sides.left === edgeSwipeSides.left && sides.right === edgeSwipeSides.right) return;
  edgeSwipeSides = sides;
  for (const listener of sidesListeners) listener(sides);
};

/** Travel before we decide horizontal vs vertical intent. */
const LOCK_PX = 12;
/** Horizontal travel must dominate vertical by this factor (else it's a scroll). */
const HORIZONTAL_RATIO = 1.4;
/** Fraction of drawer width that commits open/close without a fling. */
const COMMIT_PROGRESS = 0.35;
/** px/ms, fling past this commits even below the progress threshold. */
const FLING_VELOCITY = 0.45;

/**
 * Spring settle after finger lift / button toggle, same "fun and bouncy"
 * feel as the desktop sidebar columns (motion kit `springs.bouncy`). Tuned
 * in progress-units (0–1) so a 320 px drawer overshoots a few percent and
 * lands clean. Stiffness/damping are NOT restated from motion.tsx: that kit
 * drives React layout; this integrates against touch progress in rAF.
 */
const SETTLE_STIFFNESS = 280;
const SETTLE_DAMPING = 18;
const SETTLE_MASS = 0.85;
/** Stop when close enough and slow enough (progress units / s). */
const SETTLE_POS_EPS = 0.004;
const SETTLE_VEL_EPS = 0.04;
/** Hard cap so a pathological step never freezes the settle. */
const SETTLE_MAX_MS = 1200;
/**
 * How far past 0/1 the spring may travel while bouncing (progress units).
 * Presentation maps open overshoot to scaleX (see `drawerMotionStyle`) so the
 * panel stretches from the planted screen edge instead of translating past it.
 */
const SETTLE_OVERSHOOT = 0.08;

/**
 * Map drawer progress (which may spring-overshoot past 0/1) onto a glued-edge
 * transform. Translate is clamped to [0, 1] so the face against the screen
 * edge stays planted once it hits; open overshoot becomes scaleX from that
 * edge, a stretch bounce rather than the whole rigid panel sliding past.
 *
 * Closed overshoot (progress < 0) stays off-screen and does not scale: there
 * is nothing to plant against on the way out.
 */
export function drawerMotionStyle(
  progress: number,
  side: "left" | "right",
  dragging: boolean,
): {
  transform: string;
  transformOrigin: string;
  transition: "none" | undefined;
} {
  const t = Math.min(1, Math.max(0, progress));
  const scaleX = Math.max(progress, 1);
  const translatePct = side === "left" ? (t - 1) * 100 : (1 - t) * 100;
  return {
    transform: `translate3d(${translatePct}%, 0, 0) scaleX(${scaleX})`,
    transformOrigin: side === "left" ? "left center" : "right center",
    transition: dragging ? "none" : undefined,
  };
}

/**
 * Write `drawerMotionStyle` straight onto a panel element's inline style.
 * `transition: undefined` means "leave the property alone" in the plain
 * object returned above (React just omits the key); an imperative write has
 * to say so explicitly or `el.style.transition` would be coerced to the
 * string `"undefined"`.
 */
function applyDrawerMotionStyle(
  el: HTMLElement,
  progress: number,
  side: "left" | "right",
  dragging: boolean,
): void {
  const style = drawerMotionStyle(progress, side, dragging);
  el.style.transform = style.transform;
  el.style.transformOrigin = style.transformOrigin;
  el.style.transition = style.transition ?? "";
}

/**
 * The right pager's position `pos` (0 = main window, k = the k-th page) split into what moves. The drawer panel
 * covers the main window during the first step and then stays put; its progress overshoots past 1 only when the
 * position springs past the last page, which `drawerMotionStyle` shows as a stretch from the screen edge.
 */
export function panelProgress(pos: number, pages: number): number {
  if (pos <= 1) return pos;
  return pos > pages ? 1 + (pos - pages) : 1;
}

/** Which page the strip inside the drawer shows, in pages from the first (0 = first page), kept inside the strip. */
export function stripPosition(pos: number, pages: number): number {
  return Math.min(Math.max(pos - 1, 0), Math.max(0, pages - 1));
}

/**
 * Where a released drag settles: a whole position from 0 to `max`. A fling in the drag's direction moves one
 * step from where the drag began; a slower drag moves a step once it has covered COMMIT_PROGRESS of it (and one
 * more for each whole step after). `velocity` is in px/ms, positive toward higher positions (the next page).
 */
export function snapTarget(start: number, pos: number, velocity: number, max: number): number {
  const base = Math.round(start);
  let target: number;
  if (velocity > FLING_VELOCITY) target = base + 1;
  else if (velocity < -FLING_VELOCITY) target = base - 1;
  else {
    const delta = pos - start;
    target = base + Math.sign(delta) * Math.floor(Math.abs(delta) + (1 - COMMIT_PROGRESS));
  }
  return Math.min(max, Math.max(0, target));
}

/** Scrim dimming tracks raw (unclamped-for-overshoot) progress, clamped to [0, 1]. */
function applyScrimOpacity(el: HTMLElement, progress: number): void {
  el.style.opacity = String(Math.min(1, Math.max(0, progress)));
}

function applyStripPosition(el: HTMLElement, position: number): void {
  el.style.transform = `translate3d(${-position * 100}%, 0, 0)`;
}

/**
 * Drawer / sidebar geometry, ONE definition, shared by the drag math here,
 * the CSS boxes in Panels.tsx, and SystemStats. A private copy on either side
 * makes the panel travel at a different rate than the finger (or the spring
 * host animate to a different width than the rail paints).
 *
 * Both mobile drawers are FULL-BLEED: at every breakpoint where a side is a
 * drawer (< md for the left nav, < lg for the right stats panel) it covers
 * the viewport edge to edge, so the main canvas is fully out of the
 * interaction path and no peek strip has to be aimed at. Dismissal lives on
 * each drawer's own edge, the full-height collapse rail on the left drawer's
 * right edge and the right drawer's left edge (Panels.tsx), because there is
 * no page left to tap beside either one.
 *
 * The CSS box paints `DRAWER_WIDTH_CSS` of the content row (which spans the
 * viewport below the drawer's breakpoint) and `leftDrawerWidth()`/
 * `rightDrawerWidth()` measure that same span in px for the drag math: one
 * fact, two readings, never two numbers. `DRAWER_WIDTH_CSS` used to be named
 * `LEFT_DRAWER_WIDTH_CSS` back when only the left drawer was full-bleed and
 * the right one kept a fixed peeked width, it is side-neutral now that both
 * drawers share the same full-viewport presentation.
 *
 * Desktop second column is just the panel (SIDEBAR_PANEL_WIDTH_PX). Desktop
 * right rail is the system-stats column (expanded vs collapsed) ,
 * RIGHT_DRAWER_WIDTH_PX/STATS_EXPANDED_WIDTH_PX/STATS_COLLAPSED_WIDTH_PX are
 * still that rail's facts and are untouched by the mobile drawer becoming
 * full-bleed.
 */
export const DRAWER_WIDTH_CSS = "100%";
/** Desktop left second column (AppSidebar), not the mobile drawer total. */
export const SIDEBAR_PANEL_WIDTH_PX = 240;
/**
 * Desktop right rail's default/expanded width. Sourced from
 * sidebar-width.ts's `DEFAULT_RIGHT_SIDEBAR_WIDTH_PX`, never a second
 * literal for the same 256px fact.
 */
export const RIGHT_DRAWER_WIDTH_PX = DEFAULT_RIGHT_SIDEBAR_WIDTH_PX;
export const STATS_EXPANDED_WIDTH_PX = RIGHT_DRAWER_WIDTH_PX;
export const STATS_COLLAPSED_WIDTH_PX = 40;

/** Rendered width at this viewport: both mobile drawers are full-bleed. */
const leftDrawerWidth = (): number => Math.max(1, window.innerWidth);
const rightDrawerWidth = (): number => Math.max(1, window.innerWidth);

/** The nearest ancestor the user can actually pan sideways, if any. */
function horizontalScroller(target: EventTarget | null): Element | null {
  let el = target instanceof Element ? target : null;
  while (el && el !== document.documentElement) {
    const { overflowX } = getComputedStyle(el);
    if (
      (overflowX === "auto" || overflowX === "scroll" || overflowX === "overlay") &&
      el.scrollWidth > el.clientWidth + 1
    ) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * Would this scroller consume a swipe in this direction? Only if it has travel
 * left that way. A code block or wide table parked at its left edge can't pan
 * further right, so a rightward swipe there should still open the nav, that
 * is what makes the gesture available on every page rather than only the ones
 * without a horizontal scroller in them.
 */
function scrollerCanPan(el: Element | null, dx: number): boolean {
  if (!el) return false;
  const max = el.scrollWidth - el.clientWidth;
  // Finger right pans content left, which needs scrollLeft to give.
  return dx > 0 ? el.scrollLeft > 1 : el.scrollLeft < max - 1;
}

/** The position the right drawer rests at: 0 closed, else 1 + the page it is on (kept inside the pages). */
function rightTarget(o: Pick<EdgeSwipeOptions, "rightOpen" | "rightPage" | "rightPages">): number {
  return o.rightOpen ? 1 + Math.min(Math.max(0, o.rightPage), Math.max(0, o.rightPages - 1)) : 0;
}

export function useEdgeSwipe(options: EdgeSwipeOptions): DrawerSwipeState {
  // Mirror the latest options into a ref so the listeners bind once and always
  // read current state (open flags, enabled gates) without re-subscribing.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // Live progress lives ONLY here, never in React state. Initialized from
  // the committed open flags so a drawer that starts open doesn't flash shut.
  const progressRef = useRef({
    left: !options.docked && options.leftOpen ? 1 : 0,
    right: !options.docked && options.rightOpen ? 1 + options.rightPage : 0,
  });

  // Registered DOM nodes to paint imperatively. A ref rather than state:
  // registering/unregistering must never trigger a render on its own.
  const leftPanelElRef = useRef<HTMLElement | null>(null);
  const leftScrimElRef = useRef<HTMLElement | null>(null);
  const rightPanelElRef = useRef<HTMLElement | null>(null);
  const rightScrimElRef = useRef<HTMLElement | null>(null);
  const rightStripElRef = useRef<HTMLElement | null>(null);

  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);

  // Mount gates. Flip a couple of times per gesture (lock, settle-to-closed
  // commit) rather than every frame, so the render cost is negligible.
  const [leftVisible, setLeftVisibleState] = useState(options.leftOpen && !options.docked);
  const [rightVisible, setRightVisibleState] = useState(options.rightOpen && !options.docked);
  const leftVisibleRef = useRef(leftVisible);
  const rightVisibleRef = useRef(rightVisible);

  const setVisible = (which: "left" | "right", value: boolean): void => {
    const ref = which === "left" ? leftVisibleRef : rightVisibleRef;
    if (ref.current === value) return;
    ref.current = value;
    if (which === "left") setLeftVisibleState(value);
    else setRightVisibleState(value);
  };

  // Per-side settle ownership so left/right can animate independently.
  const settlingLeftRef = useRef(false);
  const settlingRightRef = useRef(false);
  // Where each running settle is heading, so a toggle that reverses it (close during the open spring) is not ignored.
  const settleTargetRef = useRef<{ left: number; right: number }>({ left: 0, right: 0 });
  const settleLeftRafRef = useRef<number | null>(null);
  const settleRightRafRef = useRef<number | null>(null);
  // Generation tokens: cancelSettle bumps them so a late tick/onDone from a
  // cancelled spring cannot commit open/close or keep writing progress after
  // a newer gesture has taken over (rapid open/close on Android).
  const settleLeftGenRef = useRef(0);
  const settleRightGenRef = useRef(0);

  /** Paint the current ref progress onto whichever elements are registered. */
  const paintDrawer = (which: "left" | "right"): void => {
    const progress = progressRef.current[which];
    const panel = which === "left" ? leftPanelElRef.current : rightPanelElRef.current;
    const scrim = which === "left" ? leftScrimElRef.current : rightScrimElRef.current;
    const pages = optionsRef.current.rightPages;
    const shown = which === "right" ? panelProgress(progress, pages) : progress;
    if (panel) applyDrawerMotionStyle(panel, shown, which, draggingRef.current);
    if (scrim) applyScrimOpacity(scrim, progress);
    if (which === "right" && rightStripElRef.current) {
      applyStripPosition(rightStripElRef.current, stripPosition(progress, pages));
    }
  };

  const registerLeftPanel = useCallback((el: HTMLElement | null): void => {
    leftPanelElRef.current = el;
    if (el) applyDrawerMotionStyle(el, progressRef.current.left, "left", draggingRef.current);
  }, []);
  const registerLeftScrim = useCallback((el: HTMLElement | null): void => {
    leftScrimElRef.current = el;
    if (el) applyScrimOpacity(el, progressRef.current.left);
  }, []);
  const registerRightPanel = useCallback((el: HTMLElement | null): void => {
    rightPanelElRef.current = el;
    if (el) {
      const o = optionsRef.current;
      applyDrawerMotionStyle(
        el,
        panelProgress(progressRef.current.right, o.rightPages),
        "right",
        draggingRef.current,
      );
    }
  }, []);
  const registerRightStrip = useCallback((el: HTMLElement | null): void => {
    rightStripElRef.current = el;
    if (el) applyStripPosition(el, stripPosition(progressRef.current.right, optionsRef.current.rightPages));
  }, []);
  const registerRightScrim = useCallback((el: HTMLElement | null): void => {
    rightScrimElRef.current = el;
    if (el) applyScrimOpacity(el, progressRef.current.right);
  }, []);

  const cancelSettle = (which?: "left" | "right"): void => {
    if (which === undefined || which === "left") {
      settleLeftGenRef.current += 1;
      if (settleLeftRafRef.current !== null) {
        cancelAnimationFrame(settleLeftRafRef.current);
        settleLeftRafRef.current = null;
      }
      settlingLeftRef.current = false;
    }
    if (which === undefined || which === "right") {
      settleRightGenRef.current += 1;
      if (settleRightRafRef.current !== null) {
        cancelAnimationFrame(settleRightRafRef.current);
        settleRightRafRef.current = null;
      }
      settlingRightRef.current = false;
    }
  };

  /**
   * Write progress and paint it immediately. No React commit on this path ,
   * every drag sample and every settle tick lands here.
   */
  const setProgress = (which: "left" | "right", value: number): void => {
    progressRef.current[which] = value;
    paintDrawer(which);
  };

  /**
   * Spring progress toward target (with a little overshoot), then commit.
   * Optional `initialVelocity` is in progress-units/ms from the finger so a
   * fling carries into the settle instead of dying at touchend. Open overshoot
   * is presented as scaleX by `drawerMotionStyle`, not as extra translate.
   *
   * Owns the `*Visible` mount gate for its side: becomes true immediately
   * when chasing an open target (so a programmatic/title-bar open mounts the
   * drawer before the spring's first tick) and becomes false once a
   * close-to-0 settle actually completes, never mid-flight, so the drawer
   * stays mounted for the whole closing animation.
   */
  const animateTo = (
    which: "left" | "right",
    target: number,
    onDone?: () => void,
    initialVelocity = 0,
  ): void => {
    cancelSettle(which);
    settleTargetRef.current[which] = target;
    if (target === 1) setVisible(which, true);
    const genRef = which === "left" ? settleLeftGenRef : settleRightGenRef;
    const myGen = genRef.current;
    let pos = which === "left" ? progressRef.current.left : progressRef.current.right;
    // Convert px/ms finger velocity into progress-units/s for the integrator.
    // Left: finger-right opens; right: finger-left opens (sign already applied
    // by the caller as progress-direction velocity).
    let vel = initialVelocity * 1000;
    if (Math.abs(pos - target) < SETTLE_POS_EPS && Math.abs(vel) < SETTLE_VEL_EPS) {
      setProgress(which, target);
      // Only commit if this settle is still the active one.
      if (genRef.current === myGen) {
        if (target === 0) setVisible(which, false);
        onDone?.();
      }
      return;
    }

    const settlingRef = which === "left" ? settlingLeftRef : settlingRightRef;
    const rafRef = which === "left" ? settleLeftRafRef : settleRightRafRef;
    settlingRef.current = true;
    let last = performance.now();
    const t0 = last;
    const lo = -SETTLE_OVERSHOOT;
    const hi = (which === "left" ? 1 : optionsRef.current.rightPages) + SETTLE_OVERSHOOT;

    const tick = (now: number): void => {
      // Cancelled (new gesture / newer settle), stop writing progress.
      if (genRef.current !== myGen) {
        rafRef.current = null;
        return;
      }
      // Cap dt so a backgrounded tab doesn't teleport the spring.
      const dt = Math.min(0.032, Math.max(0.001, (now - last) / 1000));
      last = now;
      const force = -SETTLE_STIFFNESS * (pos - target);
      const damping = -SETTLE_DAMPING * vel;
      const acc = (force + damping) / SETTLE_MASS;
      vel += acc * dt;
      pos += vel * dt;
      // Soft walls so a huge fling can't fling the drawer off-screen forever.
      if (pos < lo) {
        pos = lo;
        vel = Math.abs(vel) * 0.35;
      } else if (pos > hi) {
        pos = hi;
        vel = -Math.abs(vel) * 0.35;
      }
      setProgress(which, pos);

      const settled = Math.abs(pos - target) < SETTLE_POS_EPS && Math.abs(vel) < SETTLE_VEL_EPS;
      const timedOut = now - t0 > SETTLE_MAX_MS;
      if (!settled && !timedOut) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }
      rafRef.current = null;
      // Re-check: cancelSettle may have run between the last paint and settle.
      if (genRef.current !== myGen) return;
      settlingRef.current = false;
      setProgress(which, target);
      if (target === 0) setVisible(which, false);
      onDone?.();
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  /**
   * Snap visual progress back to the committed open flags for any side that
   * is idle and out of sync. Critical after an aborted gesture: touchstart
   * cancels in-flight settle (leaving progress mid-spring) and if the finger
   * then scrolls vertically / lifts without locking a drawer drag, progress
   * would stay half-open forever. That keeps the full-screen scrim mounted
   * (even at ~0 opacity) and freezes scroll/swipe on Android.
   */
  const resyncIdleProgress = (): void => {
    if (optionsRef.current.docked) {
      cancelSettle();
      setProgress("left", 0);
      setProgress("right", 0);
      setVisible("left", false);
      setVisible("right", false);
      return;
    }
    if (draggingRef.current) return;
    const o = optionsRef.current;
    const targetLeft = o.leftOpen ? 1 : 0;
    const targetRight = rightTarget(o);
    if (!settlingLeftRef.current && Math.abs(progressRef.current.left - targetLeft) >= 0.001) {
      animateTo("left", targetLeft);
    }
    if (!settlingRightRef.current && Math.abs(progressRef.current.right - targetRight) >= 0.001) {
      animateTo("right", targetRight);
    }
  };

  const previousDocked = useRef(options.docked);

  // Keep visual progress in lockstep with committed open state when idle
  // (title-bar toggles, route changes, scrim taps).
  useEffect(() => {
    if (previousDocked.current !== options.docked) {
      previousDocked.current = options.docked;
      cancelSettle();
      // A column's progress must never become a drawer closing across the page.
      // Restore mobile intent directly when the viewport changes mode.
      setProgress("left", !options.docked && options.leftOpen ? 1 : 0);
      setProgress("right", options.docked ? 0 : rightTarget(options));
      setVisible("left", !options.docked && options.leftOpen);
      setVisible("right", !options.docked && options.rightOpen);
      return;
    }
    if (options.docked) {
      cancelSettle();
      setProgress("left", 0);
      setProgress("right", 0);
      setVisible("left", false);
      setVisible("right", false);
      return;
    }
    if (draggingRef.current) return;
    const targetLeft = options.leftOpen ? 1 : 0;
    const targetRight = rightTarget(options);
    if (
      settlingLeftRef.current
        ? settleTargetRef.current.left !== targetLeft
        : Math.abs(progressRef.current.left - targetLeft) >= 0.001
    ) {
      animateTo("left", targetLeft);
    }
    if (
      settlingRightRef.current
        ? settleTargetRef.current.right !== targetRight
        : Math.abs(progressRef.current.right - targetRight) >= 0.001
    ) {
      animateTo("right", targetRight);
    }
    // Only the open flags: animateTo is rebuilt every render, so listing it
    // would re-run this on each one and restart the settle mid-animation.
    // Everything else it touches is a ref.
  }, [options.leftOpen, options.rightOpen, options.rightPage, options.docked]);

  // A swipe right from the left edge opens the nav or, with the pager open, goes back toward the main window; one
  // left from the right edge opens the pager or turns its page.
  const sideLeft = options.leftEnabled || options.rightOpen;
  const sideRight = options.rightEnabled;
  useEffect(() => {
    publishEdgeSwipeSides({ left: sideLeft, right: sideRight });
  }, [sideLeft, sideRight]);
  useEffect(() => () => publishEdgeSwipeSides({ left: false, right: false }), []);

  useEffect(() => {
    let startX = 0;
    let startY = 0;
    let startProgress = 0;
    /** Where the locked drag began, which a release snaps from. */
    let startPos = 0;
    let tracking = false;
    /** null until horizontal intent locks to a side. */
    let side: "left" | "right" | null = null;
    let lastX = 0;
    let lastT = 0;
    /** Sideways-scrollable ancestor of the touch, resolved at touchstart. */
    let scroller: Element | null = null;
    let velocity = 0; // px/ms, positive = finger moving right
    /**
     * True after touchstart cancels an in-flight settle. If this gesture never
     * locks a drawer drag, we must resync progress or the scrim stays up.
     */
    let interruptedSettle = false;

    const clearDrag = (): void => {
      if (draggingRef.current) {
        draggingRef.current = false;
        setDragging(false);
      }
    };

    /**
     * Drop the current gesture claim. When we interrupted a settle (or had
     * locked a drag that is now abandoned without settle()), put progress
     * back on the committed open flags so the scrim cannot stick.
     */
    const reset = (): void => {
      tracking = false;
      side = null;
      velocity = 0;
      scroller = null;
      clearDrag();
      if (interruptedSettle) {
        interruptedSettle = false;
        resyncIdleProgress();
      }
    };

    const settle = (
      which: "left" | "right",
      target: number,
      o: EdgeSwipeOptions,
      /** Finger velocity in px/ms (positive = right). Converted to open-direction. */
      fingerVelocity = 0,
    ): void => {
      interruptedSettle = false;
      draggingRef.current = false;
      setDragging(false);
      // Progress velocity: open direction is positive. Left opens with +dx;
      // right opens with -dx, so flip the finger sample for the right drawer.
      const width = which === "left" ? leftDrawerWidth() : rightDrawerWidth();
      const openDirPxPerMs = which === "left" ? fingerVelocity : -fingerVelocity;
      const progressVel = openDirPxPerMs / width;
      // onDone only runs if this settle is still current (animateTo generation
      // guard), a newer gesture's cancelSettle will suppress a stale commit.
      animateTo(
        which,
        target,
        () => {
          if (which === "left") {
            if (target === 1) o.openLeft();
            else o.closeLeft();
            if (target === 1) {
              setProgress("right", 0);
              setVisible("right", false);
            }
          } else {
            if (target >= 1) {
              o.openRight();
              o.setRightPage(target - 1);
            } else o.closeRight();
            if (target === 1) {
              setProgress("left", 0);
              setVisible("left", false);
            }
          }
        },
        progressVel,
      );
    };

    const onTouchStart = (e: TouchEvent): void => {
      // Multi-touch (pinch-zoom) isn't a swipe, bail so we don't misread it.
      if (e.touches.length !== 1) {
        reset();
        return;
      }
      // Remember any sideways-scrollable surface under the finger; whether it
      // gets to keep the gesture depends on the direction, decided at lock.
      const o = optionsRef.current;
      // Resize handles and content-owned drags must not also collapse a column.
      if (
        e.target instanceof Element &&
        e.target.closest(
          '[role="separator"], [data-no-swipe], input, textarea, select, [contenteditable="true"]',
        )
      ) {
        reset();
        return;
      }
      // Canvas input, reordering and other pointer-owned surfaces explicitly
      // disable native touch panning; their drags belong to that surface.
      let surface = e.target instanceof Element ? e.target : null;
      while (surface) {
        if (getComputedStyle(surface).touchAction === "none") {
          reset();
          return;
        }
        surface = surface.parentElement;
      }
      scroller = !o.docked && (o.leftOpen || o.rightOpen) ? null : horizontalScroller(e.target);
      // A new gesture cancels any in-flight settle on either side. Progress
      // stays where the spring left it so a follow-up drag continues from the
      // visual position, but if this gesture never locks, reset/resync will
      // put it back on the committed open flags (see interruptedSettle).
      const wasSettling = settlingLeftRef.current || settlingRightRef.current;
      const leftOut = !o.docked && Math.abs(progressRef.current.left - (o.leftOpen ? 1 : 0)) >= 0.001;
      const rightOut = !o.docked && Math.abs(progressRef.current.right - rightTarget(o)) >= 0.001;
      cancelSettle();
      interruptedSettle = wasSettling || leftOut || rightOut;

      const touch = e.touches[0];
      if (!touch) return;
      startX = touch.clientX;
      startY = touch.clientY;
      // Leave the browser's narrow system-navigation edge untouched. Apps relay
      // only gestures their own content has already declined.
      const standalone =
        window.matchMedia?.("(display-mode: standalone)").matches ||
        (navigator as Navigator & { standalone?: boolean }).standalone === true;
      if (o.docked && !standalone && e.target && (startX < 16 || startX > window.innerWidth - 16)) {
        reset();
        return;
      }
      lastX = startX;
      lastT = performance.now();
      velocity = 0;
      side = null;
      tracking = true;
      startProgress = 0;
    };

    const onTouchMove = (e: TouchEvent): void => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (!touch) return;
      const x = touch.clientX;
      const y = touch.clientY;
      const dx = x - startX;
      const dy = y - startY;
      const now = performance.now();
      const dt = now - lastT;
      if (dt > 0) {
        // EMA so a single noisy sample doesn't dominate the fling decision.
        const sample = (x - lastX) / dt;
        velocity = velocity * 0.6 + sample * 0.4;
      }
      lastX = x;
      lastT = now;

      const o = optionsRef.current;

      if (side === null) {
        if (Math.hypot(dx, dy) < LOCK_PX) return;
        // Mostly vertical → let the page scroll; drop this gesture.
        if (Math.abs(dx) < Math.abs(dy) * HORIZONTAL_RATIO) {
          reset();
          return;
        }
        // The surface under the finger pans this way, it owns the gesture.
        if (scrollerCanPan(scroller, dx)) {
          reset();
          return;
        }

        if (o.docked) {
          // Use the touched half to disambiguate when both columns are open.
          // A rightward swipe always opens left or closes right, never opens right.
          if (dx > 0) side = startX > window.innerWidth / 2 && o.rightOpen ? "right" : "left";
          else side = startX < window.innerWidth / 2 && o.leftOpen ? "left" : "right";
          startProgress = side === "left" ? Number(o.leftOpen) : Number(o.rightOpen);
          startPos = startProgress;
        } else if (o.leftOpen) {
          // Only swipe-left dismisses the left drawer.
          if (dx >= 0) {
            reset();
            return;
          }
          side = "left";
          startProgress = progressRef.current.left > 0 ? progressRef.current.left : 1;
        } else if (o.rightOpen) {
          // Left goes on to the next page, right back toward the main window; past the last page there is nothing.
          if (dx < 0 && o.rightPage >= o.rightPages - 1) {
            reset();
            return;
          }
          side = "right";
          startProgress = progressRef.current.right > 0 ? progressRef.current.right : rightTarget(o);
        } else if (dx > 0 && o.leftEnabled) {
          side = "left";
          startProgress = progressRef.current.left;
          setProgress("right", 0);
          setVisible("right", false);
        } else if (dx < 0 && o.rightEnabled) {
          side = "right";
          startProgress = progressRef.current.right;
          setProgress("left", 0);
          setVisible("left", false);
        } else {
          reset();
          return;
        }
        // Locked a real drawer drag, settle() owns the commit from here.
        startPos = startProgress;
        interruptedSettle = false;
        draggingRef.current = true;
        setDragging(true);
        if (!o.docked) setVisible(side, true);
      }

      // Locked horizontal drag, stop the page scrolling under the finger.
      if (e.cancelable) e.preventDefault();

      if (o.docked) return;
      const width = side === "left" ? leftDrawerWidth() : rightDrawerWidth();
      // Left: finger right increases open progress; right: finger left does.
      const delta = side === "left" ? dx : -dx;
      const progress = Math.max(
        0,
        Math.min(side === "left" ? 1 : o.rightPages, startProgress + delta / width),
      );
      setProgress(side, progress);
    };

    const onTouchEnd = (): void => {
      if (!tracking) return;
      const which = side;
      const o = optionsRef.current;
      tracking = false;

      if (!which) {
        // Never locked a drawer: clear drag flags and restore any progress left
        // mid-spring by touchstart's cancelSettle (or a prior incomplete settle).
        clearDrag();
        side = null;
        if (interruptedSettle) {
          interruptedSettle = false;
          resyncIdleProgress();
        }
        return;
      }

      if (o.docked) {
        clearDrag();
        side = null;
        const travel = lastX - startX;
        if (Math.abs(travel) < 48) return;
        if (which === "left") {
          if (travel > 0) o.openLeft();
          else o.closeLeft();
        } else {
          if (travel < 0) o.openRight();
          else o.closeRight();
        }
        return;
      }
      const progress = which === "left" ? progressRef.current.left : progressRef.current.right;
      // Fling in the open direction commits open; fling closed commits closed.
      const openVelocity = which === "left" ? velocity : -velocity;
      let target: number;
      if (which === "right") target = snapTarget(startPos, progress, openVelocity, o.rightPages);
      else if (openVelocity > FLING_VELOCITY) target = 1;
      else if (openVelocity < -FLING_VELOCITY) target = 0;
      else target = progress >= COMMIT_PROGRESS ? 1 : 0;

      side = null;
      settle(which, target, o, velocity);
    };

    const onTouchCancel = (): void => {
      if (!tracking) return;
      const which = side;
      const o = optionsRef.current;
      tracking = false;
      side = null;
      if (!which) {
        clearDrag();
        if (interruptedSettle) {
          interruptedSettle = false;
          resyncIdleProgress();
        }
        return;
      }
      if (o.docked) {
        clearDrag();
        return;
      }
      // Cancel springs back to the pre-gesture committed state.
      const target = which === "left" ? (o.leftOpen ? 1 : 0) : rightTarget(o);
      settle(which, target, o, 0);
    };

    // Swipes forwarded from an app's frame: the same handlers, fed a sample
    // shaped like the touch event they read (no target to scan for a
    // scroller, the frame already checked its own, and nothing to cancel:
    // the frame stops its own page from panning).
    const forwarded = (x: number, y: number): TouchEvent =>
      ({
        touches: [{ clientX: x, clientY: y }],
        target: null,
        cancelable: false,
        preventDefault: () => undefined,
      }) as unknown as TouchEvent;
    forwardedSwipeSink = (phase, x, y) => {
      if (phase === "start") onTouchStart(forwarded(x, y));
      else if (phase === "move") onTouchMove(forwarded(x, y));
      else if (phase === "end") onTouchEnd();
      else onTouchCancel();
    };

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    // non-passive so we can preventDefault once a drawer drag locks in
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      cancelSettle();
      draggingRef.current = false;
      setDragging(false);
      forwardedSwipeSink = null;
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
    };
    // Changing mode cancels an in-flight gesture; other options flow through refs.
  }, [options.docked]);

  return {
    leftVisible: !options.docked && leftVisible,
    rightVisible: !options.docked && rightVisible,
    dragging,
    registerLeftPanel,
    registerLeftScrim,
    registerRightPanel,
    registerRightScrim,
    registerRightStrip,
  };
}
