import { useSyncExternalStore } from "react";
import { toast } from "../design/toast";

/**
 * Developer mode (screens.md section 7.1): hidden tools for people working on TurnPanel itself. Unlocked by tapping the
 * version number five times within three seconds, kept in this browser only, for workspace admins. Unlocking
 * changes nothing about the workspace; it only shows the Developer section of Settings.
 */

const KEY = "turnpanel.developer";
export const TAPS_NEEDED = 5;
export const TAP_WINDOW_MS = 3000;

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

let on = typeof window === "undefined" ? false : read();
const listeners = new Set<() => void>();

export function setDeveloperMode(next: boolean): void {
  on = next;
  try {
    if (next) window.localStorage.setItem(KEY, "1");
    else window.localStorage.removeItem(KEY);
  } catch {
    // Without storage developer mode lasts until the page is closed.
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Whether developer mode is on in this browser. Whether to show the section also depends on being an admin. */
export const useDeveloperMode = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => on,
    () => false,
  );

/** Counts taps that fall within the window; returns how many of the latest taps are inside it. */
export function createTapCounter(now: () => number = Date.now) {
  let taps: number[] = [];
  return {
    tap(): number {
      const t = now();
      taps = [...taps.filter((x) => t - x <= TAP_WINDOW_MS), t];
      return taps.length;
    },
    reset() {
      taps = [];
    },
  };
}

const COUNTDOWN: Record<number, string> = {
  3: "Two more taps to turn on developer mode",
  4: "One more tap to turn on developer mode",
};

/** The handler for the version number: toasts from the third tap, and turns developer mode on at the fifth. */
export function createVersionTap(now?: () => number) {
  const counter = createTapCounter(now);
  return () => {
    if (on) return;
    const count = counter.tap();
    if (count >= TAPS_NEEDED) {
      counter.reset();
      setDeveloperMode(true);
      toast({ title: "Developer mode is on", tone: "success" });
    } else if (COUNTDOWN[count]) toast({ title: COUNTDOWN[count] as string, duration: 1500 });
  };
}
