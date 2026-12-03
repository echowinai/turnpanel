import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

/**
 * A confirmation with the destructive button focused so Enter confirms at once (v1's ConfirmDeleteDialog). Two
 * panels can be mounted at once (the column and the phone drawer), so the aria targets are per instance.
 */
export function ConfirmDelete({
  heading,
  description,
  confirmLabel = "Delete",
  onConfirm,
  onCancel,
  children,
}: {
  heading: string;
  description: string;
  confirmLabel?: string;
  /** A choice that goes with the confirmation, under the description (an app's "Also delete its files"). */
  children?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancelRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return createPortal(
    <div className="fade-in fixed inset-0 z-[100] flex items-center justify-center p-6">
      {/* The scrim sits behind the dialog and only dismisses. */}
      <div aria-hidden="true" className="absolute inset-0 bg-scrim" onMouseDown={onCancel} />
      <div
        role="alertdialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="pop-in relative flex w-full max-w-sm flex-col gap-4 rounded-lg bg-sheet p-6 shadow-float"
      >
        <div>
          <h2 id={titleId} className="mb-1 font-display text-h3 font-semibold text-ink">
            {heading}
          </h2>
          <p id={descriptionId} className="text-ui text-ink-muted">
            {description}
          </p>
        </div>
        {children}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="h-9 rounded-sm bg-well px-4 text-ui font-medium text-ink transition-[background-color,transform] duration-100 hover:bg-wash active:scale-[0.97]"
          >
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="button"
            onClick={onConfirm}
            className="h-9 rounded-sm bg-error px-4 text-ui font-medium text-[oklch(98%_0.01_12)] transition-[filter,transform] duration-100 hover:brightness-110 active:scale-[0.97]"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
