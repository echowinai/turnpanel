import { ArrowDownIcon, ArrowUpIcon, MagnifyingGlassIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { clearFindHighlights, findTextRanges, paintFindHighlights, stepMatchIndex } from "./find";

const ICON =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink disabled:opacity-40 coarse:size-11";

/**
 * Find in the transcript: Mod+F opens a small floating bar. Enter and Shift+Enter, or the arrows, step through
 * matches; Escape or the close button ends it. It searches the text on the page (a collapsed tool group's calls
 * are not on the page, so they are not searched), and keeps the match you were on as the transcript streams.
 */
export function FindBar({
  contentRef,
  scrollRef,
  jobId,
  onNavigate,
  onOpenChange,
}: {
  /** The transcript content to search (not the composer, not the chrome). */
  contentRef: RefObject<HTMLElement | null>;
  /** The scrolling page, so a match can be brought into view. */
  scrollRef: RefObject<HTMLElement | null>;
  /** A query never leaks into another job. */
  jobId: string;
  /** Called before the bar scrolls to a match, so the page stops following the end. */
  onNavigate: () => void;
  /** The bar opened or closed: the page draws the whole thread while it is open, so find sees all of it. */
  onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [total, setTotal] = useState(0);
  const [current, setCurrent] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const ranges = useRef<Range[]>([]);
  const currentRef = useRef(-1);
  currentRef.current = current;
  const navigate = useRef(onNavigate);
  navigate.current = onNavigate;
  const changed = useRef(onOpenChange);
  changed.current = onOpenChange;
  useEffect(() => {
    changed.current?.(open);
  }, [open]);

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setTotal(0);
    setCurrent(-1);
    ranges.current = [];
    clearFindHighlights();
  }, []);

  useEffect(() => close, [close]);
  useEffect(() => {
    close();
  }, [jobId, close]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        !(e.metaKey || e.ctrlKey) ||
        e.altKey ||
        e.shiftKey ||
        e.key.toLowerCase() !== "f"
      )
        return;
      e.preventDefault();
      setOpen(true);
      requestAnimationFrame(() => {
        input.current?.focus();
        input.current?.select();
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const reveal = useCallback(
    (range: Range | undefined) => {
      const scroller = scrollRef.current;
      if (!range || !scroller) return;
      const rect = range.getBoundingClientRect();
      const box = scroller.getBoundingClientRect();
      // Leave room for the sticky header and the bar itself.
      if (rect.top >= box.top + 128 && rect.bottom <= box.bottom - 120) return;
      navigate.current();
      scroller.scrollTop += rect.top - box.top - box.height / 3;
    },
    [scrollRef],
  );

  // Search again on every query change and whenever the transcript changes underneath (streaming, a row opened),
  // keeping the current match where it was while it still exists.
  useEffect(() => {
    if (!open) return;
    const root = contentRef.current;
    if (!root || !query.trim()) {
      ranges.current = [];
      setTotal(0);
      setCurrent(-1);
      clearFindHighlights();
      return;
    }
    let frame: number | null = null;
    let first = true;
    const run = () => {
      frame = null;
      const found = findTextRanges(root, query);
      ranges.current = found;
      let next: number;
      if (first) {
        // Like a browser's find: a new query starts at the first match from where the person is reading.
        const top = scrollRef.current?.getBoundingClientRect().top ?? 0;
        const inView = found.findIndex((r) => r.getBoundingClientRect().bottom >= top);
        next = inView === -1 ? found.length - 1 : inView;
      } else {
        next = Math.min(currentRef.current, found.length - 1);
      }
      setTotal(found.length);
      setCurrent(next);
      paintFindHighlights(found, next);
      if (first) reveal(found[next]);
      first = false;
    };
    run();
    const observer = new MutationObserver(() => {
      if (frame === null) frame = requestAnimationFrame(run);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [open, query, contentRef, scrollRef, reveal]);

  const step = (delta: number) => {
    const next = stepMatchIndex(currentRef.current, delta, ranges.current.length);
    if (next < 0) return;
    setCurrent(next);
    paintFindHighlights(ranges.current, next);
    reveal(ranges.current[next]);
  };

  if (!open) return null;
  const hasQuery = query.trim() !== "";
  const count = !hasQuery
    ? ""
    : total === 0
      ? "No results"
      : `${current + 1} / ${total} ${total === 1 ? "result" : "results"}`;

  return (
    <search
      data-find-skip
      className="absolute top-full right-4 z-30 mt-2 w-80 max-w-[calc(100%-2rem)] rounded-lg bg-sheet p-2 shadow-float sm:right-6"
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          className={ICON}
          aria-label="Search"
          title="Search"
          onClick={() => (hasQuery ? step(1) : input.current?.focus())}
        >
          <MagnifyingGlassIcon aria-hidden="true" className="size-4" />
        </button>
        <input
          ref={input}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              close();
            } else if (e.key === "Enter") {
              e.preventDefault();
              step(e.shiftKey ? -1 : 1);
            }
          }}
          placeholder="Search this job..."
          aria-label="Search this job"
          spellCheck={false}
          autoComplete="off"
          className="h-8 min-w-0 flex-1 bg-transparent px-1 text-ui text-ink outline-none placeholder:text-ink-subtle"
        />
        <button type="button" className={ICON} aria-label="Close search" title="Close (Esc)" onClick={close}>
          <XMarkIcon aria-hidden="true" className="size-4" />
        </button>
      </div>
      {hasQuery ? (
        <div className="mt-1 flex items-center gap-1">
          <button
            type="button"
            className={ICON}
            aria-label="Previous result"
            title="Previous (Shift+Enter)"
            disabled={total === 0}
            onClick={() => step(-1)}
          >
            <ArrowUpIcon aria-hidden="true" className="size-4" />
          </button>
          <button
            type="button"
            className={ICON}
            aria-label="Next result"
            title="Next (Enter)"
            disabled={total === 0}
            onClick={() => step(1)}
          >
            <ArrowDownIcon aria-hidden="true" className="size-4" />
          </button>
          <span role="status" aria-live="polite" className="ml-auto pr-2 text-ui tabular-nums text-ink-muted">
            {count}
          </span>
        </div>
      ) : null}
    </search>
  );
}
