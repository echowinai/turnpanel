import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, floatLayer } from "../design/button";
import { m, springs, type Transition, useReducedMotion } from "../motion";
import type { FrameLayout } from "../shell/frame-layout";
import {
  arrowBetween,
  type Box,
  placeCard,
  placeMobileCard,
  START_WALKTHROUGH_EVENT,
  scrimBands,
  shouldShowWalkthrough,
  WALKTHROUGH_ANCHORS,
  WALKTHROUGH_CONTENT,
  walkthroughKey,
} from "./tour";

/** How long the first automatic open waits for the page around it to settle. */
const SETTLE_MS = 1200;
/** Padding the cutout adds around the control's own box. */
const CUTOUT_PAD = 6;
const SCRIM = "rgba(0, 0, 0, 0.6)";
const INTERACTIVE = "button, a, input, select, textarea, [role='button']";

/** The first match that is actually on screen; a hidden twin (a phone-only copy) doesn't count. */
function findAnchor(selector: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(selector)) {
    const r = el.getBoundingClientRect();
    // Ignore our own scrim while testing which copy is on top of the drawers and page.
    const hits = document.elementsFromPoint?.(r.left + r.width / 2, r.top + r.height / 2) ?? [
      document.elementFromPoint?.(r.left + r.width / 2, r.top + r.height / 2),
    ];
    const hit = hits.find((element) => element && !element.closest("[data-walkthrough-layer]"));
    const visible = !document.elementFromPoint || Boolean(hit && el.contains(hit));
    if (
      visible &&
      r.width > 0 &&
      r.height > 0 &&
      r.left >= 0 &&
      r.top >= 0 &&
      r.right <= window.innerWidth + 1 &&
      r.bottom <= window.innerHeight + 1 &&
      !el.closest("[inert]") &&
      getComputedStyle(el).visibility !== "hidden"
    )
      return el;
  }
  return null;
}

export function DesktopWalkthrough({
  layout,
  version,
  onComplete,
  startOpen = false,
}: {
  layout?: FrameLayout | undefined;
  version: number;
  onComplete: () => void;
  startOpen?: boolean;
}) {
  // The phone-only steps and drawer handling from #160 stay disabled.
  const mobile = Boolean(layout?.belowMd);
  const visibleSteps = () =>
    WALKTHROUGH_CONTENT.filter((step) => !step.mobileOnly && findAnchor(WALKTHROUGH_ANCHORS[step.id]));
  const [steps, setSteps] = useState(visibleSteps);
  const STEP_COUNT = steps.length;
  const currentLayout = useRef(layout);
  currentLayout.current = layout;
  const saved = useRef<{ nav: boolean; stats: boolean; page: string } | null>(null);
  const [ready, setReady] = useState(false);
  const [cardLimit, setCardLimit] = useState<number>();
  const [cardWidth, setCardWidth] = useState<number>();
  const overlay = useRef<HTMLDivElement>(null);
  const direction = useRef(1);
  const [open, setOpen] = useState(startOpen);
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const reduced = useReducedMotion() === true;

  const started = useRef(startOpen);

  // Opens by itself for someone who hasn't seen it, but never over another dialog: it waits until that one is
  // answered.
  useEffect(() => {
    if (started.current || !shouldShowWalkthrough(version)) return;
    const tryOpen = () => {
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return false;
      started.current = true;
      direction.current = 1;
      setSteps(visibleSteps());
      setIndex(0);
      setOpen(true);
      return true;
    };
    // A short settle first: such a dialog appears only once its data has loaded.
    let timer: ReturnType<typeof setInterval> | undefined;
    const settle = setTimeout(() => {
      if (tryOpen()) return;
      timer = setInterval(() => {
        if (tryOpen()) clearInterval(timer);
      }, 800);
    }, SETTLE_MS);
    return () => {
      clearTimeout(settle);
      clearInterval(timer);
    };
  }, [version]);

  useEffect(() => {
    const replay = () => {
      started.current = true;
      direction.current = 1;
      setSteps(visibleSteps());
      setIndex(0);
      setOpen(true);
    };
    window.addEventListener(START_WALKTHROUGH_EVENT, replay);
    return () => window.removeEventListener(START_WALKTHROUGH_EVENT, replay);
  }, []);

  const complete = useRef(onComplete);
  complete.current = onComplete;
  const close = useCallback(() => {
    setOpen(false);
    complete.current();
  }, []);
  const next = useCallback(() => {
    if (index >= STEP_COUNT - 1) close();
    else {
      direction.current = 1;
      setIndex(index + 1);
    }
  }, [index, close, STEP_COUNT]);
  const back = useCallback(() => {
    direction.current = -1;
    setIndex((i) => Math.max(0, i - 1));
  }, []);

  const step = steps[index];
  const stepId = step?.id;
  useEffect(() => {
    if (open && index >= STEP_COUNT) setOpen(false);
  }, [open, index, STEP_COUNT]);
  useEffect(() => {
    if (!open) return;
    const l = currentLayout.current;
    if (l) saved.current = { nav: l.navOpen, stats: l.statsOpen, page: l.page.id };
    return () => {
      const state = saved.current;
      const latest = currentLayout.current;
      saved.current = null;
      if (state && latest) {
        latest.setNavOpen(state.nav);
        latest.setStatsOpen(state.stats);
        latest.page.setId(state.page);
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open || !step) return;
    const l = currentLayout.current;
    if (!l) return;
    l.setNavOpen(l.belowMd && step.location === "left");
    l.setStatsOpen(l.belowMd && step.location === "right");
    if (step.location === "right" && mobile) l.page.setId(step.id === "widgets" ? "widgets" : "recents");
  }, [open, step, mobile, layout?.belowMd]);

  // The recommended action takes focus on open and on every step; focus goes back to where it was on close.
  useEffect(() => {
    if (!open) return;
    if (!returnTo.current) {
      const active = document.activeElement;
      returnTo.current = active instanceof HTMLElement ? active : null;
    }
    card.current?.querySelector<HTMLElement>("[data-walkthrough-primary]")?.focus();
  }, [open, index, ready]);
  useEffect(() => {
    if (open) return;
    const target = returnTo.current;
    returnTo.current = null;
    if (target?.isConnected) target.focus();
  }, [open]);

  // Drawers spring outside React. Follow actual geometry until it stops moving, then reveal the step.
  useLayoutEffect(() => {
    if (!open || !stepId) return;
    setReady(false);
    setRect(null);
    setCardLimit(undefined);
    setCardWidth(undefined);
    anchor.current = null;
    let frame = 0;
    let previous = "";
    let stable = 0;
    const start = performance.now();
    let scrolled: HTMLElement | null = null;
    const measure = () => {
      const selector =
        mobile && stepId === "rail"
          ? 'nav[aria-label="Spaces"] a, nav[aria-label="Spaces"] [aria-label="New space"]'
          : mobile && stepId === "recents"
            ? "[data-recent-jobs] h2"
            : WALKTHROUGH_ANCHORS[stepId];
      // Scroll the mounted target before testing visibility. Off-screen twins cannot win this search.
      for (const candidate of document.querySelectorAll<HTMLElement>(selector)) {
        const box = candidate.getBoundingClientRect();
        if (
          box.width &&
          box.height &&
          box.right > 0 &&
          box.left < window.innerWidth &&
          !candidate.closest("[inert]") &&
          getComputedStyle(candidate).visibility !== "hidden"
        ) {
          if (scrolled !== candidate) {
            candidate.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
            scrolled = candidate;
          }
          break;
        }
      }
      const el = findAnchor(selector);
      const box = el?.getBoundingClientRect();
      const signature = box ? [box.x, box.y, box.width, box.height].map((v) => v.toFixed(1)).join() : "";
      stable = signature && signature === previous ? stable + 1 : 0;
      if (!box || (previous && signature !== previous)) {
        anchor.current = null;
        setReady(false);
        setRect(null);
      }
      previous = signature;
      if (box && stable >= 6 && performance.now() - start > 180) {
        anchor.current = el;
        setRect(box);
        setReady(true);
      } else if (performance.now() - start > 2400) {
        // A missing control never gets an empty spotlight, including pages without a composer.
        setSteps((current) => current.filter((item) => item.id !== stepId));
        if (direction.current < 0 && index > 0) setIndex(index - 1);
        return;
      }
      frame = requestAnimationFrame(measure);
    };
    frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [open, stepId, mobile, index, STEP_COUNT, close]);

  // A click that reaches the highlighted control is the person's first real action: step out of the way.
  useEffect(() => {
    if (!open) return;
    const onClick = (event: MouseEvent) => {
      const el = anchor.current;
      if (el && event.target instanceof Node && el.contains(event.target)) close();
    };
    window.addEventListener("click", onClick);
    return () => window.removeEventListener("click", onClick);
  }, [open, close]);

  useLayoutEffect(() => {
    if (!open || !rect) {
      setPlace(null);
      return;
    }
    const width = card.current?.offsetWidth || 320;
    const height = card.current?.offsetHeight || 180;
    const visual = window.visualViewport;
    const padding = overlay.current ? getComputedStyle(overlay.current) : null;
    const left = (visual?.offsetLeft ?? 0) + (Number.parseFloat(padding?.paddingLeft ?? "") || 12);
    const top = (visual?.offsetTop ?? 0) + (Number.parseFloat(padding?.paddingTop ?? "") || 12);
    const right =
      (visual?.offsetLeft ?? 0) +
      (visual?.width ?? window.innerWidth) -
      (Number.parseFloat(padding?.paddingRight ?? "") || 12);
    const bottom =
      (visual?.offsetTop ?? 0) +
      (visual?.height ?? window.innerHeight) -
      (Number.parseFloat(padding?.paddingBottom ?? "") || 12);
    if (mobile) {
      const position = placeMobileCard(rect, { width, height }, { top, left, right, bottom });
      if (!position) {
        next();
        return;
      }
      setCardLimit(position.maxHeight);
      setCardWidth(position.maxWidth);
      setPlace({ top: position.top, left: position.left });
    } else {
      setPlace(placeCard(rect, { width, height }, { width: window.innerWidth, height: window.innerHeight }));
    }
  }, [open, rect, index, mobile, next]);

  if (!open || !step) return null;

  const cutout: Box | null = rect
    ? {
        top: rect.top - CUTOUT_PAD,
        left: rect.left - CUTOUT_PAD,
        width: rect.width + CUTOUT_PAD * 2,
        height: rect.height + CUTOUT_PAD * 2,
      }
    : null;
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const bands = cutout ? scrimBands(cutout, viewport) : null;
  const cardBox: Box | null =
    place && card.current
      ? { ...place, width: card.current.offsetWidth, height: card.current.offsetHeight }
      : place
        ? { ...place, width: 320, height: 180 }
        : null;
  const arrow = cardBox && rect ? arrowBetween(cardBox, rect) : null;
  const slide: Transition = reduced ? { duration: 0 } : { duration: 0.24, ease: "easeOut" };
  const label = `${step.title}, step ${index + 1} of ${STEP_COUNT}`;

  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys are the tour's shortcuts, caught from the card inside
    <div
      ref={overlay}
      data-walkthrough-layer=""
      data-walkthrough-target={ready ? stepId : undefined}
      className="pointer-events-none fixed inset-0 z-[110]"
      style={{
        paddingTop: "max(12px, env(safe-area-inset-top))",
        paddingBottom: "max(12px, env(safe-area-inset-bottom))",
        paddingLeft: "max(12px, env(safe-area-inset-left))",
        paddingRight: "max(12px, env(safe-area-inset-right))",
      }}
      onKeyDown={(event) => {
        const action = walkthroughKey(
          event.key,
          event.target instanceof Element && event.target.matches(INTERACTIVE),
        );
        if (!action) return;
        event.preventDefault();
        if (action === "skip") close();
        else if (action === "next") next();
        else back();
      }}
    >
      {ready && bands ? (
        (["top", "bottom", "left", "right"] as const).map((side) => (
          <m.div
            key={side}
            aria-hidden="true"
            data-walkthrough-band={side}
            className="pointer-events-auto fixed"
            style={{ background: SCRIM }}
            onMouseDown={close}
            animate={{ ...bands[side] }}
            transition={mobile ? { duration: 0 } : slide}
          />
        ))
      ) : !ready ? null : (
        <div
          aria-hidden="true"
          className="pointer-events-auto fixed inset-0"
          style={{ background: SCRIM }}
          onMouseDown={close}
        />
      )}

      {arrow ? (
        <svg
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 h-full w-full text-white"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
        >
          <line {...arrow} />
          <path
            d="M -7 -5 L 0 0 L -7 5"
            transform={`translate(${arrow.x2} ${arrow.y2}) rotate(${(Math.atan2(arrow.y2 - arrow.y1, arrow.x2 - arrow.x1) * 180) / Math.PI})`}
          />
        </svg>
      ) : null}

      <m.div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onMouseDown={(event) => event.stopPropagation()}
        initial={{ opacity: 0, y: 8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={springs.card}
        className={`${floatLayer} pointer-events-auto overflow-y-auto w-[min(320px,calc(100vw-24px))] rounded-lg p-4 ${
          place ? "fixed" : "fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
        }`}
        style={{
          ...(place ? { top: place.top, left: place.left } : {}),
          visibility: ready && place ? "visible" : "hidden",
          maxHeight: cardLimit,
          maxWidth: cardWidth,
        }}
      >
        <p className="font-mono text-micro text-ink-muted">
          Step {index + 1} of {STEP_COUNT}
        </p>
        <div className="mt-1.5 flex min-h-[72px] flex-col gap-1.5">
          <h2 className="font-display text-h3 font-semibold">
            <span aria-hidden="true" className="mr-1.5">
              {step.emoji}
            </span>
            {step.title}
          </h2>
          <p className="text-ui leading-[1.5] text-ink-muted">{step.body}</p>
        </div>
        <div className="mt-4 flex items-center gap-2">
          <Button variant="ghost" onClick={close}>
            Skip
          </Button>
          <div className="ml-auto flex items-center gap-2">
            {index > 0 ? <Button onClick={back}>Back</Button> : null}
            <Button variant="primary" data-walkthrough-primary="" onClick={next}>
              {index === STEP_COUNT - 1 ? "Finish" : "Next"}
            </Button>
          </div>
        </div>
      </m.div>
    </div>,
    document.body,
  );
}
