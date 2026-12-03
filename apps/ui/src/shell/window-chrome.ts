import { useEffect, useState } from "react";
import { tauri } from "./desktop";

/** What the desktop shell says about its window (apps/desktop/README.md, `window_state`). */
export interface WindowState {
  maximized: boolean;
  fullScreen: boolean;
  /** The page draws minimize, maximize and close (Windows). */
  pageControls: boolean;
  /** CSS pixels at the bar's left edge the macOS traffic lights cover. */
  macInset: number;
}

const NONE: WindowState = { maximized: false, fullScreen: false, pageControls: false, macInset: 0 };

/** The window's state inside the desktop shell, kept current as it is resized; `null` in a browser. */
export function useWindowState(): WindowState | null {
  const [state, setState] = useState<WindowState | null>(null);
  useEffect(() => {
    const t = tauri();
    if (!t) return;
    let live = true;
    let stop = () => {};
    t.core
      .invoke<WindowState>("window_state")
      .then((s) => live && setState(s))
      .catch(() => live && setState(NONE));
    t.event
      .listen<WindowState>("turnpanel:window", (e) => setState(e.payload))
      .then((unlisten) => {
        if (live) stop = unlisten;
        else unlisten();
      })
      .catch(() => {});
    return () => {
      live = false;
      stop();
    };
  }, []);
  return state;
}

export async function windowControl(action: "minimize" | "toggle-maximize" | "close"): Promise<void> {
  await tauri()?.core.invoke("window_control", { action });
}

/** Moves the window while the pointer is held on the bar. A no-op in a browser. */
export function startWindowDrag(): void {
  void tauri()
    ?.core.invoke("window_start_drag")
    .catch(() => {});
}

/** Opens `path` (a page of this workspace) in another window. Returns false in a browser. */
export async function openInNewWindow(path: string): Promise<boolean> {
  const t = tauri();
  if (!t) return false;
  await t.core.invoke("new_window", { path });
  return true;
}

const ZOOM_KEY = "turnpanel.ui.zoom";
const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function savedZoom(): number {
  try {
    const n = Number(window.localStorage.getItem(ZOOM_KEY));
    return ZOOM_STEPS.includes(n) ? n : 1;
  } catch {
    return 1;
  }
}

async function applyZoom(factor: number): Promise<void> {
  try {
    window.localStorage.setItem(ZOOM_KEY, String(factor));
  } catch {
    // Not remembered; it still applies now.
  }
  await tauri()?.core.invoke("window_zoom", { factor });
}

/**
 * Cmd/Ctrl + and - and 0 zoom the page inside the desktop shell (a browser does this itself), and the factor is
 * restored at start, as v1's app-zoom-shortcuts did.
 */
export function useZoomShortcuts(): void {
  useEffect(() => {
    if (!tauri()) return;
    let factor = savedZoom();
    if (factor !== 1) void applyZoom(factor).catch(() => {});
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const at = Math.max(0, ZOOM_STEPS.indexOf(factor));
      let next = factor;
      if (e.key === "=" || e.key === "+")
        next = ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, at + 1)] ?? factor;
      else if (e.key === "-") next = ZOOM_STEPS[Math.max(0, at - 1)] ?? factor;
      else if (e.key === "0") next = 1;
      else return;
      e.preventDefault();
      factor = next;
      void applyZoom(next).catch(() => {});
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
