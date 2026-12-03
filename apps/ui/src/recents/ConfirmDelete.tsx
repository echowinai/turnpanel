import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

/** Confirm delete with the Delete button focused so Enter confirms at once (v1's `ConfirmDeleteDialog`). */
export function ConfirmDelete({
  title,
  onConfirm,
  onCancel,
}: {
  title: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;

  useEffect(() => {
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancelRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return createPortal(
    <div className="fade-in fixed inset-0 z-[100] flex items-center justify-center p-6">
      <button
        type="button"
        tabIndex={-1}
        aria-label="Cancel"
        onClick={onCancel}
        className="absolute inset-0 cursor-default bg-ink/20"
      />
      <div
        role="alertdialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="pop-in relative flex w-full max-w-sm flex-col gap-4 rounded-lg bg-sheet p-6 shadow-float"
      >
        <div>
          <h2 id={titleId} className="mb-1 font-display text-h3 font-semibold text-ink">
            Delete this job?
          </h2>
          <p id={descriptionId} className="text-ui text-ink-muted">
            Delete &ldquo;{title}&rdquo;? This can&apos;t be undone.
          </p>
        </div>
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
            className="h-9 rounded-sm bg-error px-4 text-ui font-medium text-primary-content transition-[filter,transform] duration-100 hover:brightness-110 active:scale-[0.97]"
          >
            Delete
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
