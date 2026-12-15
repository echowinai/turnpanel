import {
  BellAlertIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
  InformationCircleIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import {
  type ComponentType,
  type CSSProperties,
  type SVGProps,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

/**
 * Transient feedback and notification popups: "Link copied", "Archived", "A job needs your approval".
 * One store, callable from anywhere (`toast("Link copied")`), shown by the single `<Toaster />` the app mounts.
 * Popups auto-dismiss after 10 seconds by default (pausing while hovered or focused); pass `duration: 0` to keep
 * one until dismissed. Nothing here replaces an inline error that belongs to a form.
 */

export const DEFAULT_TOAST_DURATION_MS = 10_000;

export type ToastTone = "info" | "success" | "warning" | "error";

export type ToastIcon = ComponentType<SVGProps<SVGSVGElement>>;

export interface ToastOptions {
  /** One line, no full stop needed. */
  title: string;
  body?: string;
  tone?: ToastTone;
  /** Optional custom icon glyph; defaults to the tone's icon. */
  icon?: ToastIcon;
  action?: { label: string; run: () => void };
  /** Milliseconds before it leaves; 0 keeps it until dismissed. Defaults to 10_000 (10 seconds). */
  duration?: number;
}

export interface ToastItem extends ToastOptions {
  id: number;
  tone: ToastTone;
}

const TONE_ICON: Record<ToastTone, ToastIcon> = {
  info: InformationCircleIcon,
  success: CheckCircleIcon,
  warning: BellAlertIcon,
  error: ExclamationTriangleIcon,
};

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

export const MAX_VISIBLE_TOASTS = 4;

export function toast(input: string | ToastOptions): number {
  const options = typeof input === "string" ? { title: input } : input;
  const item: ToastItem = { ...options, id: nextId++, tone: options.tone ?? "info" };
  items = [...items, item].slice(-MAX_VISIBLE_TOASTS);
  emit();
  return item.id;
}

/** Returns false if the toast was dismissed, timed out or displaced already. */
export const dismissToast = (id: number): boolean => {
  if (!items.some((item) => item.id === id)) return false;
  items = items.filter((t) => t.id !== id);
  emit();
  return true;
};

/** For tests: forget every toast. */
export function clearToasts(): void {
  items = [];
  emit();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

function ToastCard({ item }: { item: ToastItem }) {
  const duration = item.duration ?? DEFAULT_TOAST_DURATION_MS;
  const [paused, setPaused] = useState(false);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const remainingRef = useRef(duration);
  const startedAtRef = useRef<number | null>(null);

  useEffect(() => {
    remainingRef.current = duration;
  }, [duration]);

  useEffect(() => {
    if (!duration || paused) return;
    const wait = remainingRef.current;
    if (wait <= 0) {
      dismissToast(item.id);
      return;
    }
    startedAtRef.current = Date.now();
    const timer = setTimeout(() => dismissToast(item.id), wait);
    return () => {
      clearTimeout(timer);
      if (startedAtRef.current !== null) {
        remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
        startedAtRef.current = null;
      }
    };
  }, [item.id, duration, paused]);

  const syncPaused = () => setPaused(hoveredRef.current || focusedRef.current);
  const Icon = item.icon ?? TONE_ICON[item.tone];
  const hasBody = Boolean(item.body);
  const compactAction = Boolean(item.action && !hasBody);
  const progressStyle = duration > 0 ? ({ "--toast-duration": `${duration}ms` } as CSSProperties) : undefined;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hover and focus pause the auto-dismiss countdown while reading
    <div
      role={item.tone === "error" ? "alert" : "status"}
      data-tone={item.tone}
      data-paused={paused ? "true" : "false"}
      onMouseEnter={() => {
        hoveredRef.current = true;
        syncPaused();
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        syncPaused();
      }}
      onFocus={() => {
        focusedRef.current = true;
        syncPaused();
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        focusedRef.current = false;
        syncPaused();
      }}
      className={`toast-card toast-in pointer-events-auto flex w-[min(24.5rem,calc(100vw-2rem))] rounded-md px-3.5 py-3 ${
        hasBody ? "items-start gap-3" : "items-center gap-3"
      }`}
    >
      <span
        aria-hidden="true"
        className={`toast-icon flex size-8 shrink-0 items-center justify-center rounded-sm ${hasBody ? "mt-0.5" : ""}`}
      >
        <Icon className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <p className="text-ui font-semibold leading-snug text-ink">{item.title}</p>
        {item.body ? (
          <p className="mt-0.5 line-clamp-3 text-ui leading-[1.45] text-ink-muted">{item.body}</p>
        ) : null}
        {item.action && !compactAction ? (
          <div className="mt-2.5 flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                item.action?.run();
                dismissToast(item.id);
              }}
              className="toast-action inline-flex h-7 items-center gap-1.5 rounded-sm px-3 text-micro font-semibold transition-[background-color,border-color,transform] duration-[140ms] ease-out active:scale-[.97]"
            >
              {item.action.label}
            </button>
          </div>
        ) : null}
      </div>
      {item.action && compactAction ? (
        <button
          type="button"
          onClick={() => {
            item.action?.run();
            dismissToast(item.id);
          }}
          className="toast-action inline-flex h-7 shrink-0 items-center gap-1.5 rounded-sm px-3 text-micro font-semibold transition-[background-color,border-color,transform] duration-[140ms] ease-out active:scale-[.97]"
        >
          {item.action.label}
        </button>
      ) : null}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismissToast(item.id)}
        className={`-mr-1 inline-flex size-7 shrink-0 coarse:size-11 items-center justify-center rounded-sm text-ink-subtle transition-colors duration-[140ms] hover:bg-wash hover:text-ink ${
          hasBody ? "-mt-0.5" : ""
        }`}
      >
        <XMarkIcon aria-hidden="true" className="size-4" />
      </button>
      {duration > 0 ? (
        <div
          aria-hidden="true"
          className="toast-progress-track pointer-events-none absolute inset-x-0 bottom-0 h-[2px]"
        >
          <div className="toast-progress-bar h-full w-full" style={progressStyle} />
        </div>
      ) : null}
    </div>
  );
}

/** Mount once, near the root. Toasts stack at the bottom, clear of the phone's home bar. */
export function Toaster() {
  const list = useSyncExternalStore(
    subscribe,
    () => items,
    () => items,
  );
  return createPortal(
    <section
      aria-label="Messages"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[120] flex flex-col items-center gap-2.5 px-4 pb-[calc(1.25rem+var(--safe-bottom,0px))] sm:items-end sm:pr-6"
    >
      {list.map((item) => (
        <ToastCard key={item.id} item={item} />
      ))}
    </section>,
    document.body,
  );
}
