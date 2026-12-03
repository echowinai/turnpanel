import { useEffect, useState } from "react";

const isDocumentHidden = (): boolean =>
  typeof document !== "undefined" && document.visibilityState === "hidden";

/**
 * Mirrors document visibility onto `html.page-hidden` so infinite CSS animations pause while the
 * tab is in the background, eliminating compositor wakeups and battery drain on lightweight devices.
 */
export function usePageVisibilityClass(): void {
  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const sync = () => {
      root.classList.toggle("page-hidden", document.visibilityState === "hidden");
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      root.classList.remove("page-hidden");
    };
  }, []);
}

/**
 * Current timestamp (`Date.now()`) updated every `intervalMs` while `active` and the page is visible.
 * While the tab is hidden, no state updates run; returning to the tab syncs immediately.
 */
export function useVisibleNow(active: boolean, intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    if (!isDocumentHidden()) setNow(Date.now());
    const timer = setInterval(() => {
      if (!isDocumentHidden()) setNow(Date.now());
    }, intervalMs);
    const onVisibility = () => {
      if (!isDocumentHidden()) setNow(Date.now());
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, intervalMs]);
  return now;
}

/**
 * Monotonic tick counter that advances every `intervalMs` while `active` and the page is visible.
 * Skips ticks while hidden so cycling indicators never cause background React renders.
 */
export function useVisibleTick(active: boolean, intervalMs: number): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (!isDocumentHidden()) setTick((n) => n + 1);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return tick;
}
