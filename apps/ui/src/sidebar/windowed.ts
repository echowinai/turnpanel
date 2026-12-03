import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MorePages } from "../jobs/job-pages";

/** Rows a section shows before it asks to be scrolled for more. */
export const ROWS_PAGE_SIZE = 30;
/** Pages a section may add without a real scroll: enough to fill a tall column and a stop against a runaway observer. */
export const FILL_PAGES = 3;

export interface WindowedRows<T> {
  rows: T[];
  /** Rows loaded but not yet shown. 0 with `hasMore` means the next rows are still on the server. */
  remaining: number;
  hasMore: boolean;
  /** The next page is on its way from the server. */
  loading: boolean;
  pageSize: number;
  /** Attach to the section's scroll region. */
  scrollRef: (element: HTMLElement | null) => void;
  /** Attach to the "N more" row at the region's bottom. */
  sentinelRef: (element: HTMLElement | null) => void;
  showMore: () => void;
}

/**
 * A section's rows, a page at a time, paged by its own scroll region (v1's useWindowedRows). The region's
 * scroll position is remembered here and put back when the region mounts again, so folding Jobs shut and open
 * finds the rows and the scroll left behind. `ensureIndex` widens the window so the open job is never hidden
 * behind the fold; both reset when `resetKey` (the space) changes. With `more`, reaching the end of the rows loaded
 * so far asks the server for its next page (`jobs.list`'s `next`), so a long list loads as it is scrolled.
 */
export function useWindowedRows<T>(
  items: readonly T[],
  options: { resetKey?: unknown; ensureIndex?: number; pageSize?: number; more?: MorePages } = {},
): WindowedRows<T> {
  const pageSize = options.pageSize ?? ROWS_PAGE_SIZE;
  const [visibleCount, setVisibleCount] = useState(pageSize);
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [sentinel, setSentinel] = useState<HTMLElement | null>(null);
  const fillPages = useRef(0);
  const savedScrollTop = useRef(0);

  useEffect(() => {
    setVisibleCount(pageSize);
    fillPages.current = 0;
    savedScrollTop.current = 0;
  }, [options.resetKey, pageSize]);

  useLayoutEffect(() => {
    if (root && savedScrollTop.current > 0) root.scrollTop = savedScrollTop.current;
  }, [root]);

  const ensureIndex = options.ensureIndex ?? -1;
  useEffect(() => {
    if (ensureIndex < 0) return;
    const needed = ensureIndex + 1;
    setVisibleCount((previous) => (previous >= needed ? previous : Math.ceil(needed / pageSize) * pageSize));
  }, [ensureIndex, pageSize]);

  const total = items.length;
  const hiddenLoaded = visibleCount < total;
  const hasNext = options.more?.hasNext ?? false;
  const loading = options.more?.fetching ?? false;
  const fetchNext = options.more?.fetchNext;
  const hasMore = hiddenLoaded || hasNext;
  const showMore = useCallback(() => {
    if (visibleCount < total) {
      setVisibleCount((previous) => Math.min(previous + pageSize, total));
      return;
    }
    if (!hasNext || !fetchNext) return;
    // The rows on their way show as they arrive, without another trip to the end.
    setVisibleCount(total + pageSize);
    fetchNext();
  }, [pageSize, total, visibleCount, hasNext, fetchNext]);

  useEffect(() => {
    if (!root) return;
    const onScroll = (): void => {
      fillPages.current = 0;
      savedScrollTop.current = root.scrollTop;
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, [root]);

  // visibleCount and loading are dependencies on purpose: each page, shown or fetched, re-arms the observer so it
  // reports the sentinel's new position.
  useEffect(() => {
    if (!hasMore || loading || !root || !sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        if (fillPages.current >= FILL_PAGES) return;
        fillPages.current += 1;
        showMore();
      },
      { root, rootMargin: "120px 0px", threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loading, root, sentinel, showMore]);

  return {
    rows: hiddenLoaded ? items.slice(0, visibleCount) : (items as T[]),
    remaining: Math.max(0, total - visibleCount),
    hasMore,
    loading,
    pageSize,
    scrollRef: setRoot,
    sentinelRef: setSentinel,
    showMore,
  };
}
