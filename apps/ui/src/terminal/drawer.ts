import { useSyncExternalStore } from "react";

/* The quick terminal's drawer: open or shut, and how tall, for the whole page.
 * Kept separate from tabs.ts so the shell can toggle the drawer without pulling xterm into the entry bundle. */

const HEIGHT_KEY = "turnpanel.ui.terminalDrawerHeight";
export const DRAWER_MIN = 160;
export const DRAWER_DEFAULT = 320;

export interface DrawerState {
  open: boolean;
  height: number;
}

function savedHeight(): number {
  try {
    const n = Number(window.localStorage.getItem(HEIGHT_KEY));
    return Number.isFinite(n) && n >= DRAWER_MIN ? n : DRAWER_DEFAULT;
  } catch {
    return DRAWER_DEFAULT;
  }
}

let drawer: DrawerState = { open: false, height: DRAWER_DEFAULT };
let drawerLoaded = false;
const drawerListeners = new Set<() => void>();

function setDrawer(next: Partial<DrawerState>): void {
  drawer = { ...drawer, ...next };
  for (const l of drawerListeners) l();
}

export const drawerControl = {
  toggle: () => setDrawer({ open: !drawer.open }),
  show: () => setDrawer({ open: true }),
  hide: () => setDrawer({ open: false }),
  /** Remembered in this browser. */
  setHeight: (height: number) => {
    setDrawer({ height: Math.max(DRAWER_MIN, Math.round(height)) });
    try {
      window.localStorage.setItem(HEIGHT_KEY, String(drawer.height));
    } catch {
      // Kept for this visit only.
    }
  },
  reset: () => {
    drawer = { open: false, height: DRAWER_DEFAULT };
    drawerLoaded = false;
  },
};

export function useDrawer(): DrawerState {
  return useSyncExternalStore(
    (l) => {
      drawerListeners.add(l);
      return () => drawerListeners.delete(l);
    },
    () => {
      if (!drawerLoaded) {
        drawerLoaded = true;
        drawer = { ...drawer, height: savedHeight() };
      }
      return drawer;
    },
    () => drawer,
  );
}
