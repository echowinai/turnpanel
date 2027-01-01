import { type FocusEvent, type PointerEvent, useCallback, useLayoutEffect, useRef, useState } from "react";

/** The top edge, in CSS pixels, that calls a hidden bar back. */
const EDGE = 4;
/** How long a mouse rests on that edge first, so a flick past it shows nothing. */
const DWELL = 200;
/** How long an unused bar stays. */
const IDLE = 3000;
/** How long it stays after the mouse leaves it. */
const LINGER = 600;

/**
 * A full-screen toolbar that floats over the content and hides when unused (screens.md, "Desktop transition").
 * It stays while the mouse is on it, while it has keyboard focus and while `hold` is set. The caller keeps it
 * focusable when hidden, so Tab can reach it.
 */
export function useAutoHideBar(active: boolean, hold: boolean) {
  const [peeking, setPeeking] = useState(false);
  const [over, setOver] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const bar = useRef<HTMLElement>(null);
  const idle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const edge = useRef<ReturnType<typeof setTimeout>>(undefined);
  const leaveEdge = useCallback(() => {
    clearTimeout(edge.current);
    edge.current = undefined;
  }, []);
  const reveal = useCallback((ms = IDLE) => {
    clearTimeout(idle.current);
    setPeeking(true);
    idle.current = setTimeout(() => setPeeking(false), ms);
  }, []);
  // Before paint, so entering full screen never flashes the bar away and back.
  useLayoutEffect(() => {
    if (!active) return;
    reveal();
    return () => {
      clearTimeout(idle.current);
      leaveEdge();
      setPeeking(false);
      setOver(false);
    };
  }, [active, reveal, leaveEdge]);
  return {
    shown: !active || hold || peeking || over || keyboard,
    reveal,
    /** For the element that fills the screen. */
    screen: {
      onPointerMove: (e: PointerEvent) => {
        if (!active || e.pointerType === "touch") return;
        // A held button is a drag on the content, such as moving a window to the top.
        if (e.buttons || e.clientY > EDGE) leaveEdge();
        else
          edge.current ??= setTimeout(() => {
            edge.current = undefined;
            reveal();
          }, DWELL);
      },
      onPointerDownCapture: (e: PointerEvent) => {
        if (!active) return;
        leaveEdge();
        if (bar.current?.contains(e.target as Node)) return reveal();
        clearTimeout(idle.current);
        setPeeking(false);
        setOver(false);
        setKeyboard(false);
      },
    },
    /** For the bar itself. */
    bar: {
      ref: bar,
      // Movement, not entry: the bar can appear or move under a mouse that is already there.
      onPointerMove: (e: PointerEvent) => {
        if (e.pointerType !== "touch") setOver(true);
      },
      onPointerLeave: (e: PointerEvent) => {
        if (e.pointerType === "touch") return;
        setOver(false);
        if (active) reveal(LINGER);
      },
      // A mouse click also focuses a button; only visible keyboard focus holds the bar.
      onFocus: (e: FocusEvent) => setKeyboard(e.target.matches(":focus-visible")),
      onKeyDown: () => setKeyboard(true),
      onBlur: (e: FocusEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setKeyboard(false);
      },
    },
  };
}
