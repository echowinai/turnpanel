import type { KeyboardEvent, PointerEvent } from "react";
import { useEffect, useRef, useState } from "react";

/**
 * A column's resize handle, as v1's Panels.tsx drew it: an 8px gutter on the column's edge, invisible until it is
 * reached for, then a primary hairline; pointer drag with capture (Escape-free cancel restores the width),
 * arrow keys in 10px steps (50 with Shift), Home and End for the limits. The width is committed on release.
 */
export interface ColumnResize {
  resizing: boolean;
  handleProps: {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (e: PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (e: PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (e: PointerEvent<HTMLDivElement>) => void;
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  };
}

export function useColumnResize({
  width,
  edge,
  min,
  max,
  normalize,
  onChange,
  onCommit,
}: {
  width: number;
  /** Which edge of the column carries the handle: dragging toward the column's inside shrinks it. */
  edge: "right" | "left";
  min: number;
  max: number;
  normalize: (value: unknown) => number;
  onChange: (width: number) => void;
  onCommit: (width: number) => void;
}): ColumnResize {
  const start = useRef<{ x: number; width: number } | null>(null);
  const live = useRef(width);
  const [resizing, setResizing] = useState(false);
  live.current = width;
  // A right-edge handle grows the column as the pointer moves right; a left-edge handle as it moves left.
  const sign = edge === "right" ? 1 : -1;

  useEffect(() => {
    if (!resizing) return;
    const cursor = document.body.style.cursor;
    const select = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = cursor;
      document.body.style.userSelect = select;
    };
  }, [resizing]);

  const release = (e: PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setResizing(false);
  };

  return {
    resizing,
    handleProps: {
      onPointerDown: (e) => {
        if (e.button !== 0) return;
        start.current = { x: e.clientX, width };
        e.currentTarget.setPointerCapture(e.pointerId);
        setResizing(true);
        e.preventDefault();
      },
      onPointerMove: (e) => {
        const s = start.current;
        if (!s) return;
        const next = normalize(s.width + sign * (e.clientX - s.x));
        live.current = next;
        onChange(next);
      },
      onPointerUp: (e) => {
        if (!start.current) return;
        start.current = null;
        release(e);
        onCommit(live.current);
      },
      onPointerCancel: (e) => {
        const s = start.current;
        if (!s) return;
        start.current = null;
        release(e);
        live.current = s.width;
        onChange(s.width);
      },
      onKeyDown: (e) => {
        const step = e.shiftKey ? 50 : 10;
        let next: number | null = null;
        // Arrow direction follows the pointer: toward the column's outside grows it.
        const grow = edge === "right" ? "ArrowRight" : "ArrowLeft";
        const shrink = edge === "right" ? "ArrowLeft" : "ArrowRight";
        if (e.key === grow) next = width + step;
        if (e.key === shrink) next = width - step;
        if (e.key === "Home") next = min;
        if (e.key === "End") next = max;
        if (next === null) return;
        e.preventDefault();
        const normalized = normalize(next);
        live.current = normalized;
        onChange(normalized);
        onCommit(normalized);
      },
    },
  };
}

/** The 8px gutter itself. Sits absolutely on the column's `edge`; the line draws on hover, focus and drag. */
export function ResizeHandle({
  label,
  width,
  min,
  max,
  edge,
  resize,
}: {
  label: string;
  width: number;
  min: number;
  max: number;
  edge: "right" | "left";
  resize: ColumnResize;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable, draggable window splitter, which an <hr> cannot be
    <div
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      {...resize.handleProps}
      className={`group absolute inset-y-0 z-30 w-2 cursor-col-resize touch-none outline-none ${
        edge === "right" ? "right-0" : "left-0"
      } ${resize.resizing ? "bg-primary/10" : ""}`}
    >
      <span
        aria-hidden="true"
        className={`absolute inset-y-2 left-1/2 w-px -translate-x-1/2 rounded-full transition-colors duration-150 group-hover:bg-primary group-focus-visible:bg-primary ${
          resize.resizing ? "bg-primary" : "bg-transparent"
        }`}
      />
    </div>
  );
}
