import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

export type PresentMode = "off" | "native" | "fallback";

/** The container while presenting without the Fullscreen API (iPhone Safari, or the browser refused). */
const FALLBACK = "fixed inset-0 z-[120] m-0 h-full max-h-none w-full max-w-none bg-sheet";

export const presentClass = (mode: PresentMode): string => (mode === "fallback" ? FALLBACK : "relative");

/**
 * Presenting is the app's request (`present` over the bridge, apps.md §2). The host element goes full screen,
 * never anything inside the sandboxed frame: the Fullscreen API where it works, else the element pinned over
 * the window. Esc leaves; the host also draws an Exit control, because Esc pressed inside the frame never
 * reaches this page.
 */
export function usePresent(ref: RefObject<HTMLElement | null>) {
  const [mode, setMode] = useState<PresentMode>("off");
  const modeRef = useRef(mode);
  modeRef.current = mode;

  useEffect(() => {
    const onChange = () => {
      if (ref.current && document.fullscreenElement === ref.current) setMode("native");
      else if (modeRef.current === "native") setMode("off");
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [ref]);

  useEffect(() => {
    if (mode !== "fallback") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMode("off");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode]);

  // Leaving the page while presenting must not leave the window full screen on a gone element.
  useEffect(
    () => () => {
      const el = ref.current;
      if (el && document.fullscreenElement === el) void document.exitFullscreen().catch(() => undefined);
    },
    [ref],
  );

  const enter = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof el.requestFullscreen === "function" && document.fullscreenEnabled !== false) {
      el.requestFullscreen()
        .then(() => setMode("native"))
        .catch(() => setMode("fallback"));
    } else setMode("fallback");
  }, [ref]);

  const exit = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    setMode("off");
  }, []);

  return { mode, presenting: mode !== "off", enter, exit };
}
