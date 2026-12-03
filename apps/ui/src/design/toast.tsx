import { CheckCircleIcon, ExclamationTriangleIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { floatLayer } from "./button";

/**
 * Transient feedback: "Link copied", "Archived", "Couldn't save the layout". One store, callable from anywhere
 * (`toast("Link copied")`), shown by the single `<Toaster />` the app mounts. Errors stay until dismissed; the
 * rest leave on their own. Nothing here replaces an inline error that belongs to a form.
 */

export type ToastTone = "info" | "success" | "error";

export interface ToastOptions {
  /** One line, no full stop needed. */
  title: string;
  body?: string;
  tone?: ToastTone;
  action?: { label: string; run: () => void };
  /** Milliseconds before it leaves; 0 keeps it until dismissed. Defaults to 4000, or 0 for errors and actions. */
  duration?: number;
}

export interface ToastItem extends ToastOptions {
  id: number;
  tone: ToastTone;
}

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

const MAX_VISIBLE = 4;

export function toast(input: string | ToastOptions): number {
  const options = typeof input === "string" ? { title: input } : input;
  const item: ToastItem = { ...options, id: nextId++, tone: options.tone ?? "info" };
  items = [...items, item].slice(-MAX_VISIBLE);
  emit();
  return item.id;
}

export const dismissToast = (id: number): void => {
  items = items.filter((t) => t.id !== id);
  emit();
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
  const duration = item.duration ?? (item.tone === "error" || item.action ? 0 : 4000);
  useEffect(() => {
    if (!duration) return;
    const timer = setTimeout(() => dismissToast(item.id), duration);
    return () => clearTimeout(timer);
  }, [item.id, duration]);
  const Icon = item.tone === "error" ? ExclamationTriangleIcon : CheckCircleIcon;
  return (
    <div
      role={item.tone === "error" ? "alert" : "status"}
      className={`${floatLayer} pop-in pointer-events-auto flex w-[min(24rem,calc(100vw-2rem))] items-start gap-3 rounded-md px-4 py-3`}
    >
      {item.tone !== "info" ? (
        <Icon
          aria-hidden="true"
          className={`mt-0.5 size-5 shrink-0 ${item.tone === "error" ? "text-error-ink" : "text-accent-deep"}`}
        />
      ) : null}
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <p className="text-ui font-medium">{item.title}</p>
        {item.body ? <p className="mt-0.5 text-ui text-ink-muted">{item.body}</p> : null}
        {item.action ? (
          <button
            type="button"
            onClick={() => {
              item.action?.run();
              dismissToast(item.id);
            }}
            className="mt-1 text-ui font-medium text-splash-ink hover:underline"
          >
            {item.action.label}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismissToast(item.id)}
        className="-mr-1 -mt-0.5 inline-flex size-7 shrink-0 coarse:size-11 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink"
      >
        <XMarkIcon aria-hidden="true" className="size-4" />
      </button>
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
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[120] flex flex-col items-center gap-2 px-4 pb-[calc(1rem+var(--safe-bottom,0px))] sm:items-end sm:pr-6"
    >
      {list.map((item) => (
        <ToastCard key={item.id} item={item} />
      ))}
    </section>,
    document.body,
  );
}
