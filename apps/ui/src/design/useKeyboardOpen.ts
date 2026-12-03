import { useEffect, useState } from "react";

const TEXT_INPUTS_EXCLUDED = [
  "button",
  "checkbox",
  "radio",
  "submit",
  "reset",
  "file",
  "image",
  "range",
  "color",
  "hidden",
];

const isTextEntry = (el: Element | null): boolean => {
  if (!el) return false;
  const tag = el.tagName.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT")
    return !TEXT_INPUTS_EXCLUDED.includes(((el as HTMLInputElement).type || "text").toLowerCase());
  return (el as HTMLElement).isContentEditable === true;
};

const isMobileUi = (): boolean =>
  window.matchMedia?.("(max-width: 767.98px)").matches === true ||
  window.matchMedia?.("(pointer: coarse)").matches === true;

/**
 * Whether the soft keyboard is up, from v1's use-keyboard-open: a text field has focus on a touch device, or the
 * visual viewport lost more than 100px. Sets `keyboard-open` on the page, which zeroes the bottom safe area so
 * bottom bars don't leave a dead strip above the keyboard, and `--keyboard-inset` to the height the keyboard covers.
 */
export function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const vv = window.visualViewport;
    const sync = () => {
      const occluded = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
      const focused = isTextEntry(document.activeElement);
      const next =
        (focused && (isMobileUi() || occluded > 100)) || (!focused && isMobileUi() && occluded > 100);
      setOpen(next);
      root.classList.toggle("keyboard-open", next);
      // How much of the window the keyboard covers, so a bottom sheet (FormDialog) can sit above it.
      root.style.setProperty("--keyboard-inset", `${next ? Math.round(occluded) : 0}px`);
    };
    const later = () => {
      requestAnimationFrame(sync);
      window.setTimeout(sync, 100);
      window.setTimeout(sync, 300);
    };
    vv?.addEventListener("resize", sync);
    document.addEventListener("focusin", sync);
    document.addEventListener("focusout", later);
    return () => {
      vv?.removeEventListener("resize", sync);
      document.removeEventListener("focusin", sync);
      document.removeEventListener("focusout", later);
      root.classList.remove("keyboard-open");
      root.style.removeProperty("--keyboard-inset");
    };
  }, []);
  return open;
}
