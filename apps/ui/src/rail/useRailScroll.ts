import { useCallback, useLayoutEffect, useRef, useState } from "react";

const EDGE_SIZE = 24;
const EDGE_TOLERANCE = 1;
/** Room kept around a revealed tile, so its selection halo and marker glow stay inside the scroller. */
const REVEAL_MARGIN = 8;

export function useRailScroll(selectedId: string | undefined, activeIndex: number, editing: boolean) {
  const viewport = useRef<HTMLElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ above: false, below: false });
  const frame = useRef(0);
  const dragSpeed = useRef(0);

  const measure = useCallback(() => {
    const el = viewport.current;
    if (!el) return;
    const above = el.scrollTop > EDGE_TOLERANCE;
    const below = el.scrollHeight - el.clientHeight - el.scrollTop > EDGE_TOLERANCE;
    setEdges((old) => (old.above === above && old.below === below ? old : { above, below }));
  }, []);

  const reveal = useCallback((tile: HTMLElement) => {
    const el = viewport.current;
    if (!el?.contains(tile) || !el.clientHeight) return;
    const { top, bottom } = el.getBoundingClientRect();
    const box = tile.getBoundingClientRect();
    // Move only the rail, even when a drawer or a surrounding page also scrolls.
    if (box.top - REVEAL_MARGIN < top)
      el.scrollTop = Math.max(0, el.scrollTop + box.top - REVEAL_MARGIN - top);
    else if (box.bottom + REVEAL_MARGIN > bottom) el.scrollTop += box.bottom + REVEAL_MARGIN - bottom;
  }, []);

  useLayoutEffect(() => {
    const active = list.current?.querySelector<HTMLElement>("[data-rail-current]");
    if (active) reveal(active);
    measure();
  }, [selectedId, activeIndex, editing, reveal, measure]);

  useLayoutEffect(() => {
    const el = viewport.current;
    const content = list.current;
    if (!el || !content || typeof ResizeObserver === "undefined") return;
    let height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      if (height !== el.clientHeight) {
        height = el.clientHeight;
        const active = content.querySelector<HTMLElement>("[data-rail-current]");
        if (active) reveal(active);
      }
      measure();
    });
    observer.observe(el);
    observer.observe(content);
    return () => observer.disconnect();
  }, [measure, reveal]);

  const stopDragScroll = useCallback(() => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    dragSpeed.current = 0;
  }, []);

  useLayoutEffect(() => stopDragScroll, [stopDragScroll]);

  const dragNearEdge = (y: number) => {
    const el = viewport.current;
    if (!el) return;
    const { top, bottom } = el.getBoundingClientRect();
    const edge = Math.min(EDGE_SIZE, el.clientHeight / 3);
    dragSpeed.current = y < top + edge ? -5 : y > bottom - edge ? 5 : 0;
    if (!dragSpeed.current) {
      stopDragScroll();
      return;
    }
    if (frame.current) return;

    const scroll = () => {
      const before = el.scrollTop;
      el.scrollTop += dragSpeed.current;
      frame.current = el.scrollTop === before ? 0 : requestAnimationFrame(scroll);
    };
    frame.current = requestAnimationFrame(scroll);
  };

  return { viewport, list, ...edges, measure, reveal, dragNearEdge, stopDragScroll };
}
