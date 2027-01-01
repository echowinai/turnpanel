import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { DIRECTOR_HISTORY_PAGES } from "./thread-cache";
import type { ThreadHistory } from "./useJobTranscript";

/** Rows drawn when a thread opens, and how many more each step up adds (ticket #112). */
export const FIRST_ROWS = 40;
export const MORE_ROWS = 40;
/** How far above the view the top of what is drawn may come before more is drawn or loaded. */
export const NEAR_TOP_PX = 1500;

/** Where the transcript scrolls: the sheet, or its own box inside an app. */
export const scrollerOf = (el: Element | null): HTMLElement | null =>
  el?.closest("[data-transcript-scroller], main") as HTMLElement | null;

interface Anchor {
  /** The row at the top of the view, and where its top was. */
  key: string;
  top: number;
  /** The view was at the end, where it stays. */
  atEnd: boolean;
}

/** The row at the top of the view, as `[data-row-key]` children of `box` say, and whether the view is at its end. */
export function captureAnchor(box: HTMLElement, scroller: HTMLElement): Anchor | null {
  const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 4;
  const viewTop = scroller.getBoundingClientRect().top;
  const children = box.children;
  const count = children.length;
  if (count === 0) return null;
  // Binary search vertically ordered rows so even a 200-row transcript reads O(log N) layout rects.
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const rect = (children[mid] as HTMLElement).getBoundingClientRect();
    if (rect.bottom > viewTop) hi = mid;
    else lo = mid + 1;
  }
  for (let i = lo; i < count; i++) {
    const row = children[i] as HTMLElement;
    const key = row.dataset?.rowKey;
    if (!key) continue;
    const rect = row.getBoundingClientRect();
    if (rect.bottom > viewTop) return { key, top: rect.top, atEnd };
  }
  return null;
}

/**
 * Puts the view back so the row that was at its top is where it was (content added above, a page of history
 * arrived), or at the end when it was there. Browsers that anchor scrolling by themselves have moved it already, and
 * then this does nothing.
 */
export function restoreAnchor(box: HTMLElement, scroller: HTMLElement, anchor: Anchor): void {
  if (anchor.atEnd) {
    scroller.scrollTop = scroller.scrollHeight;
    return;
  }
  for (const row of box.children) {
    if ((row as HTMLElement).dataset?.rowKey !== anchor.key) continue;
    const shift = row.getBoundingClientRect().top - anchor.top;
    if (Math.abs(shift) >= 1) scroller.scrollTop += shift;
    return;
  }
}

/**
 * Which of a transcript's rows are drawn: the latest at first, more above as the person scrolls up (and older pages
 * of the thread loaded before they reach the top), so a long thread costs only what is on screen to open. Every
 * change keeps the row at the top of the view where it was.
 *
 * - `all` draws every row (find in the thread, coming back scrolled up).
 * - `reveal` is the index of a row that must be drawn (a notification's target).
 */
export function useRowWindow(
  keys: readonly string[],
  options: {
    missingConversation?: boolean | undefined;
    fillViewport?: boolean | undefined;
    all?: boolean | undefined;
    reveal?: number | undefined;
    history?: ThreadHistory | undefined;
  },
) {
  const { all, reveal, history, fillViewport, missingConversation } = options;
  const box = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const firstKey = useRef<string | null>(null);
  const drawn = useRef(FIRST_ROWS);
  const anchor = useRef<Anchor | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [nearTop, setNearTop] = useState(false);

  let start = 0;
  if (!all) {
    const at = firstKey.current === null ? -1 : keys.indexOf(firstKey.current);
    start = at >= 0 ? at : Math.max(0, keys.length - drawn.current);
    if (reveal !== undefined && reveal >= 0 && reveal < start) start = Math.max(0, reveal - 1);
  }
  const startKey = keys[start] ?? null;
  // Rows drawn before this render: those that appear above them now came from history, and don't animate in.
  const previousStart = useRef(start);

  const capture = useCallback(() => {
    const b = box.current;
    const s = scrollerOf(b);
    anchor.current = b && s ? captureAnchor(b, s) : null;
  }, []);

  // Only skip scroll anchoring when the caller explicitly knows no older history exists and every row is drawn.
  const mayPrepend = start > 0 || history === undefined || history.older;
  const mayPrependRef = useRef(mayPrepend);
  mayPrependRef.current = mayPrepend;

  // After every change to what is drawn, the row at the top of the view stays put.
  useLayoutEffect(() => {
    firstKey.current = startKey;
    drawn.current = Math.max(FIRST_ROWS, keys.length - start);
    previousStart.current = start;
    const b = box.current;
    const s = scrollerOf(b);
    if (b && s && anchor.current) restoreAnchor(b, s, anchor.current);
    if (mayPrependRef.current) capture();
    else anchor.current = null;
  }, [keys, start, startKey, capture]);

  // Where the view is, kept as the person scrolls (skipped once everything above is already drawn).
  useEffect(() => {
    const s = scrollerOf(box.current);
    if (!s) return;
    let frame: number | null = null;
    const onScroll = () => {
      if (!mayPrependRef.current || frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (mayPrependRef.current) capture();
      });
    };
    s.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      s.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [capture]);

  // Near the top of what is drawn: draw more, and load older pages before they are needed.
  useEffect(() => {
    const el = sentinel.current;
    const s = scrollerOf(el);
    if (!el || !s || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => setNearTop(entries.some((e) => e.isIntersecting)),
      {
        root: s,
        rootMargin: `${NEAR_TOP_PX}px 0px 0px 0px`,
      },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // A page can consist entirely of Director activity. Bound the extra work
  // per visit and require the history cursor to advance before fetching again.
  const prefetched = useRef<{ pages: number; from: number | undefined }>({ pages: 0, from: undefined });
  const showMore = useCallback(
    (automatic = false) => {
      if (start > 0) {
        capture();
        firstKey.current = keys[Math.max(0, start - MORE_ROWS)] ?? null;
        redraw();
      }
      // Fetched while the rows above are still being drawn, so the top is never reached empty-handed.
      if (history?.older && !history.loadingOlder && start - MORE_ROWS <= MORE_ROWS) {
        const { pages, from } = prefetched.current;
        // A manual request or a trimmed timeline starts a fresh bounded search.
        const restart =
          missingConversation &&
          (!automatic || (from !== undefined && history.from !== undefined && history.from > from));
        if (automatic && !restart && pages > 0) {
          if (
            !fillViewport ||
            start > 0 ||
            pages >= (missingConversation ? DIRECTOR_HISTORY_PAGES : 4) ||
            from === undefined ||
            history.from === undefined ||
            history.from >= from
          )
            return;
          const s = scrollerOf(box.current);
          if (!missingConversation && (!s?.clientHeight || s.scrollHeight > s.clientHeight + 1)) return;
        }
        prefetched.current = { pages: restart ? 1 : pages + 1, from: history.from };
        capture();
        void history.loadOlder().catch(() => {});
      }
    },
    [start, keys, capture, history, fillViewport, missingConversation],
  );

  useEffect(() => {
    if (!nearTop) prefetched.current = { pages: 0, from: undefined };
    else if (!all) showMore(true);
  }, [nearTop, all, showMore]);

  return {
    box,
    sentinel,
    start,
    /** Rows above the first drawn one, or older history, remain. */
    more: start > 0 || history?.older === true,
    loading: history?.loadingOlder === true,
    showMore: () => showMore(),
    /** Rows before this index were drawn before; rows above it came from history. */
    previousStart: previousStart.current,
  };
}
