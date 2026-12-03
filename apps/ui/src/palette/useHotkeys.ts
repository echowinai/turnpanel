import { useEffect, useRef } from "react";
import { isEmptyInput, isTyping, type ShortcutId, shortcutFor } from "../shell/shortcuts";

export type ShortcutHandlers = Partial<Record<ShortcutId, () => void>>;

/**
 * One window-level key handler for the whole frame. What each key means lives in the registry
 * (shell/shortcuts.ts); this only asks which entry an event is and calls the handler for it. An entry with
 * no handler is left alone, so the browser keeps its key (a page with no composer has no "focus the composer").
 */
export function useShellHotkeys(handlers: ShortcutHandlers) {
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.getModifierState("AltGraph")) return;
      const id = shortcutFor(e, isTyping(e.target), undefined, isEmptyInput(e.target));
      const run = id ? latest.current[id] : undefined;
      if (!run) return;
      e.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
