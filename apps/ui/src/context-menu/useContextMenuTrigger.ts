import { useCallback, useEffect, useRef } from "react";
import type { ContextMenuAnchor } from "./ContextMenu";
import { SIDEBAR_LONG_PRESS_MS, SidebarLongPressGesture } from "./gesture";

/**
 * Fire a light confirmation haptic when the platform exposes one.
 * Vibration API on Android/Chromium; silent no-op on macOS/desktop without a motor.
 */
const triggerHaptic = (style: "light" | "medium" = "medium"): void => {
  try {
    if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") {
      return;
    }
    // Double-tick reads as a "menu opened" confirmation more clearly than a
    // single 10ms blip on some Android motors.
    if (style === "light") {
      navigator.vibrate(12);
    } else {
      navigator.vibrate([12, 40, 18]);
    }
  } catch {
    /* unsupported / denied */
  }
};

/**
 * Right-click + touch long-press both open a context menu at the pointer.
 * On touch the menu opens *while holding* after a short timer (not on finger
 * lift). Selection + haptics fire at the same moment. Menu starts non-
 * interactive until the finger lifts so the first item isn't activated under
 * the touch. Suppresses the synthetic click after a long-press.
 */
export const useContextMenuTrigger = ({
  enabled = true,
  onOpen,
  onActivate,
}: {
  enabled?: boolean;
  onOpen: (anchor: ContextMenuAnchor, opts?: { fromTouch?: boolean }) => void;
  /** Preserve desktop right-click activation without activating a touch hold. */
  onActivate?: (fromTouch: boolean) => void;
}) => {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gestureRef = useRef<SidebarLongPressGesture | null>(null);
  if (!gestureRef.current) gestureRef.current = new SidebarLongPressGesture();
  const onActivateRef = useRef(onActivate);
  onActivateRef.current = onActivate;
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  const clearTimer = useCallback(() => {
    if (timerRef.current != null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const resetGesture = useCallback(() => {
    clearTimer();
    gestureRef.current?.cancel();
  }, [clearTimer]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  const openAt = useCallback((x: number, y: number, fromTouch: boolean) => {
    // Desktop right-click keeps its historical select/highlight behavior.
    // A touch hold is only a request for actions; it must not navigate.
    onActivateRef.current?.(fromTouch);
    // Placement is the menu's own job, it measures itself, so no call site
    // has to keep a height estimate in sync with the actions it renders.
    onOpenRef.current({ x, y }, { fromTouch });
  }, []);

  const onContextMenu = useCallback(
    (e: React.MouseEvent) => {
      if (!enabled) return;
      // Touch long-press path already opened the menu; ignore the browser's
      // delayed contextmenu so we don't open twice.
      if (gestureRef.current?.consumeContextMenuSuppression()) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      openAt(e.clientX, e.clientY, false);
    },
    [enabled, openAt],
  );

  const onTouchStart = useCallback(
    (e: React.TouchEvent) => {
      if (!enabled) return;
      if (e.touches.length !== 1) {
        resetGesture();
        return;
      }
      const t = e.touches[0];
      if (!t) return;
      gestureRef.current?.start({ x: t.clientX, y: t.clientY });
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const start = gestureRef.current?.open();
        if (!start) return;
        triggerHaptic("medium");
        // Open while the finger is still down, native long-press timing.
        openAt(start.x, start.y, true);
      }, SIDEBAR_LONG_PRESS_MS);
    },
    [enabled, clearTimer, resetGesture, openAt],
  );

  const onTouchMove = useCallback(
    (e: React.TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      // Cancel before open if the finger travels (scroll / drag).
      if (gestureRef.current?.move({ x: t.clientX, y: t.clientY })) {
        clearTimer();
      }
    },
    [clearTimer],
  );

  const onTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      clearTimer();
      // Menu already open from the hold timer, block the synthetic click that
      // would re-select / toggle the row on finger lift.
      if (gestureRef.current?.end()) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    [clearTimer],
  );

  const onTouchCancel = useCallback(() => {
    resetGesture();
  }, [resetGesture]);

  // Capture-phase click guard so child <button> onClick doesn't fire after a
  // long-press menu open.
  const onClickCapture = useCallback((e: React.MouseEvent) => {
    if (!gestureRef.current?.consumeClickSuppression()) return;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const isTouchDrag = useCallback(() => gestureRef.current?.isTouchActive() ?? false, []);

  return {
    onContextMenu,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
    onClickCapture,
    isTouchDrag,
  };
};
