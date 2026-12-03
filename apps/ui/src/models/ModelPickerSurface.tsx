import { XMarkIcon } from "@heroicons/react/24/outline";
import { Dialog, Popover } from "radix-ui";
import {
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { PHONE_COMPOSER_QUERY } from "../composer/Region";
import { floatLayer } from "../design/button";
import "./model-picker.css";

// A short touch viewport can show the composer chip when a phone rotates to landscape.
const SHEET_QUERY = `${PHONE_COMPOSER_QUERY}, (pointer: coarse) and (max-height: 33.75rem)`;
const readSheetLayout = () => window.matchMedia?.(SHEET_QUERY).matches === true;
const subscribeSheetLayout = (onChange: () => void) => {
  const query = window.matchMedia?.(SHEET_QUERY);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
};

export function useModelPickerSheet(presentation: "field" | "chip" | "row"): boolean {
  const compact = useSyncExternalStore(subscribeSheetLayout, readSheetLayout, () => false);
  return presentation !== "field" && compact;
}

export function ModelPickerSurface({
  open,
  onOpenChange,
  sheet,
  label,
  trigger,
  children,
  side = "top",
  popoverClassName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sheet: boolean;
  label: string;
  trigger: ReactElement;
  children: ReactNode;
  side?: "top" | "bottom";
  popoverClassName: string;
}) {
  if (sheet)
    return (
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="fade-in fixed inset-0 z-[130] bg-scrim" />
          <ModelPickerSheet label={label} onClose={onOpenChange}>
            {children}
          </ModelPickerSheet>
        </Dialog.Portal>
      </Dialog.Root>
    );
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          side={side}
          sideOffset={side === "bottom" ? 4 : 8}
          collisionPadding={8}
          aria-label={label}
          className={popoverClassName}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ModelPickerSheet({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: (open: false) => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const historyId = useId();
  const historyActive = useRef(false);

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const sync = () => {
      const el = panel.current;
      if (!el || !viewport) return;
      const bottom = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      el.style.setProperty("--picker-viewport-bottom", `${bottom}px`);
      el.style.setProperty("--picker-viewport-left", `${viewport.offsetLeft}px`);
      el.style.setProperty("--picker-viewport-width", `${viewport.width}px`);
      el.style.setProperty("--picker-viewport-height", `${viewport.height}px`);
      el.style.setProperty("--picker-safe-bottom", bottom > 0 ? "0px" : "env(safe-area-inset-bottom)");
    };
    sync();
    window.addEventListener("resize", sync);
    viewport?.addEventListener("resize", sync);
    viewport?.addEventListener("scroll", sync);
    return () => {
      window.removeEventListener("resize", sync);
      viewport?.removeEventListener("resize", sync);
      viewport?.removeEventListener("scroll", sync);
    };
  }, []);

  useEffect(() => {
    // Keep the router's state and URL on the temporary entry so Back can dismiss the sheet in place.
    const history = window.history;
    historyActive.current = true;
    if (history.state?.modelPicker !== historyId) {
      history.pushState({ ...history.state, modelPicker: historyId }, "");
    }
    const close = () => onClose(false);
    window.addEventListener("popstate", close);
    return () => {
      window.removeEventListener("popstate", close);
      historyActive.current = false;
      // Strict Mode can immediately reattach this effect without closing the dialog.
      queueMicrotask(() => {
        if (!historyActive.current && history.state?.modelPicker === historyId) history.back();
      });
    };
  }, [historyId, onClose]);

  return (
    <Dialog.Content
      ref={panel}
      aria-describedby={undefined}
      className={`${floatLayer} model-picker-sheet fixed z-[131] flex flex-col rounded-t-lg focus:outline-none`}
    >
      <div
        className="flex shrink-0 touch-none items-center justify-between gap-2 px-4"
        onPointerDown={(event) => {
          if (!event.isPrimary || event.pointerType === "mouse") return;
          swipe.current = { x: event.clientX, y: event.clientY };
        }}
        onPointerCancel={() => {
          swipe.current = null;
        }}
        onPointerUp={(event) => {
          const start = swipe.current;
          swipe.current = null;
          if (!start) return;
          const down = event.clientY - start.y;
          if (down >= 56 && down > Math.abs(event.clientX - start.x)) onClose(false);
        }}
      >
        <Dialog.Title className="text-ui font-semibold text-ink">{label}</Dialog.Title>
        <Dialog.Close
          aria-label="Close model picker"
          className="grid size-11 shrink-0 place-items-center rounded-sm text-ink-muted hover:bg-wash focus-visible:ring-2 focus-visible:ring-splash/50"
        >
          <XMarkIcon aria-hidden="true" className="size-5" />
        </Dialog.Close>
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain">{children}</div>
    </Dialog.Content>
  );
}
