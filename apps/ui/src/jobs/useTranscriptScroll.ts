import { useCallback, useEffect, useRef, useState } from "react";
import { shouldFollowAfterScroll, shouldShowJumpToLatest } from "./scroll";

const reducedMotion = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * How the job page follows the end of the transcript, ported from v1's chat window. The page scrolls in the
 * sheet (`main`); the header and composer are sticky inside it, so the end of the transcript is the end of the
 * scroll and nothing hides under the composer.
 *
 * - It keeps the newest content in view while the person is at the bottom, and lets go once they scroll up with
 *   the wheel, a finger or the keyboard. Layout growth alone (a code block highlighting, an image loading) never
 *   counts as scrolling away, and never re-enables following either.
 * - The jump-to-latest control shows once the view is well above the end, and leaves near the bottom (with
 *   hysteresis, so it can't flicker).
 * - `stopFollowing` is for things that move the view on purpose (find, a notification target).
 * - `startAway` (read once, when the page opens) starts it let go, for a page coming back to where the person had
 *   scrolled up to; the space's place keeper (spaces/resume.tsx) scrolls the sheet there.
 */
export function useTranscriptScroll(
  dependency: unknown,
  enabled: boolean,
  startAway = false,
  streaming = false,
) {
  const end = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const following = useRef(!startAway);
  const away = useRef(startAway);
  const [showJump, setShowJump] = useState(false);

  const syncMetrics = useCallback((scrollHeight: number, scrollTop: number, clientHeight: number) => {
    const distance = Math.max(0, scrollHeight - scrollTop - clientHeight);
    const max = Math.max(0, scrollHeight - clientHeight);
    setShowJump((shown) =>
      shouldShowJumpToLatest({ distanceFromBottom: distance, maxScrollTop: max, shown }),
    );
  }, []);

  const sync = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    syncMetrics(el.scrollHeight, el.scrollTop, el.clientHeight);
  }, [syncMetrics]);

  useEffect(() => {
    // The sheet, or the transcript's own box where it scrolls by itself (a job's chat in an app).
    const el = end.current?.closest("[data-transcript-scroller], main") as HTMLElement | null;
    scroller.current = el;
    if (!el) return;
    const onScroll = () => {
      const scrollHeight = el.scrollHeight;
      const clientHeight = el.clientHeight;
      let scrollTop = el.scrollTop;
      const distance = Math.max(0, scrollHeight - scrollTop - clientHeight);
      following.current = shouldFollowAfterScroll(distance, away.current);
      // Growth or browser anchoring can push the view off the bottom with no gesture: take it back.
      if (!away.current && !following.current) {
        el.scrollTop = scrollHeight;
        following.current = true;
        scrollTop = Math.max(0, scrollHeight - clientHeight);
      }
      if (following.current) away.current = false;
      syncMetrics(scrollHeight, scrollTop, clientHeight);
    };
    const leave = () => {
      away.current = true;
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) leave();
    };
    let touchY = 0;
    const onTouchStart = (e: TouchEvent) => {
      touchY = e.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? touchY;
      if (y > touchY + 2) leave();
      touchY = y;
    };
    const onKey = (e: KeyboardEvent) => {
      if (["ArrowUp", "PageUp", "Home"].includes(e.key) && !(e.target instanceof HTMLTextAreaElement))
        leave();
    };
    // Grabbing the scrollbar is a scroll by hand too: a press past the content's right edge is on the bar.
    const onPointerDown = (e: PointerEvent) => {
      if (e.target === el && e.clientX > el.getBoundingClientRect().left + el.clientWidth) leave();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("keydown", onKey);
    // The composer grows with a long message or an attachment; a person at the bottom stays there.
    const page = end.current?.closest("[data-job-page]");
    let resizeFrame: number | null = null;
    const observer =
      page && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (resizeFrame !== null) return;
            resizeFrame = requestAnimationFrame(() => {
              resizeFrame = null;
              if (following.current) el.scrollTop = el.scrollHeight;
              sync();
            });
          })
        : null;
    if (page) observer?.observe(page);
    // In a box of its own the page keeps its size while the transcript gives way to what is pinned around it.
    if (el.matches("[data-transcript-scroller]")) observer?.observe(el);
    return () => {
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      observer?.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKey);
    };
  }, [sync, syncMetrics]);

  // Follow new content to the bottom, but don't fight a person who scrolled up. Instant while streaming or on
  // first paint; smooth only for an idle new message (a smooth scroll restarted on every delta never settles).
  const first = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !enabled) return;
    if (!following.current) {
      sync();
      return;
    }
    const smooth = !streaming && !first.current && !reducedMotion();
    first.current = false;
    const frame = requestAnimationFrame(() => {
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
      setShowJump(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [dependency, enabled, streaming, sync]);

  const jump = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    away.current = false;
    following.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: reducedMotion() ? "auto" : "smooth" });
    setShowJump(false);
  }, []);

  const stopFollowing = useCallback(() => {
    away.current = true;
    following.current = false;
  }, []);

  return { end, scroller, following, showJump, jump, stopFollowing };
}
