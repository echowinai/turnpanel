import type { Space } from "@turnpanel/api";
import { lazy, type PointerEvent as ReactPointerEvent, Suspense, useEffect, useRef, useState } from "react";
import { useMatch } from "react-router";
import { useCan } from "../api/capabilities";
import { useStream } from "../api/hooks";
import { AnimatePresence, m, springs } from "../motion";
import { DRAWER_MIN, drawerControl, useDrawer } from "./drawer";

const STEP = 24;
const QuickTerminalContent = lazy(() => import("./QuickTerminalContent"));

/**
 * The quick terminal (screens.md section 2, Terminal): a drawer that slides up over the bottom of any page in a
 * space, sharing the Terminal page's tabs. Its top edge resizes it; the height is remembered.
 * On the Terminal page itself it stays away, since the page already shows the same tabs.
 */
export function QuickTerminal({ space }: { space: Space }) {
  const can = useCan(space);
  const stream = useStream();
  const allowed = space.kind === "regular" && can("terminal.open");
  const onPage = useMatch("/spaces/:spaceId/terminal") !== null;
  const drawer = useDrawer();
  const open = drawer.open && allowed && !onPage && stream !== null;
  const box = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState(800);

  // Computer has no VM: switching to it puts the drawer away rather than leaving it to reappear later.
  const noVm = space.kind !== "regular";
  useEffect(() => {
    if (drawer.open && noVm) drawerControl.hide();
  }, [drawer.open, noVm]);

  useEffect(() => {
    const parent = box.current?.parentElement;
    if (!open || !parent) return;
    const measure = () => {
      // Nothing laid out yet (or no layout at all): keep the last bound.
      if (parent.clientHeight > 0) setMax(Math.max(DRAWER_MIN, Math.floor(parent.clientHeight * 0.85)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [open]);

  const height = Math.min(drawer.height, max);

  const drag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) =>
      drawerControl.setHeight(Math.min(max, Math.max(DRAWER_MIN, startH + (startY - ev.clientY))));
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };

  return (
    <div ref={box} className="contents">
      <AnimatePresence>
        {open ? (
          <m.section
            key="quick-terminal"
            aria-label="Quick terminal"
            initial={{ y: "100%", opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: "100%", opacity: 0 }}
            transition={springs.card}
            style={{ height }}
            className="absolute inset-x-2 bottom-2 z-30 flex flex-col overflow-hidden rounded-lg bg-sheet shadow-float group-data-[panel=on]/frame:md:left-0 group-data-[recents=on]/frame:md:right-0 max-sm:inset-x-0 max-sm:bottom-0 max-sm:rounded-b-none"
          >
            {/* biome-ignore lint/a11y/useSemanticElements: a focusable, draggable splitter, which an <hr> cannot be */}
            <div
              role="separator"
              aria-label="Resize the quick terminal"
              aria-orientation="horizontal"
              aria-valuemin={DRAWER_MIN}
              aria-valuemax={max}
              aria-valuenow={height}
              tabIndex={0}
              onPointerDown={drag}
              onKeyDown={(e) => {
                if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                e.preventDefault();
                const delta = (e.key === "ArrowUp" ? 1 : -1) * STEP * (e.shiftKey ? 3 : 1);
                drawerControl.setHeight(Math.min(max, Math.max(DRAWER_MIN, height + delta)));
              }}
              className="group flex h-2 shrink-0 cursor-row-resize touch-none items-center justify-center outline-none"
            >
              <span className="h-1 w-10 rounded-full bg-line transition-colors group-hover:bg-ink-subtle group-focus-visible:bg-splash" />
            </div>
            <div className="flex min-h-0 flex-1 flex-col px-1">
              <Suspense fallback={null}>
                <QuickTerminalContent spaceId={space.id} />
              </Suspense>
            </div>
          </m.section>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
