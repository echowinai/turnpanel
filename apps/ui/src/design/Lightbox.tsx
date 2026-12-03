import { ArrowDownTrayIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { Dialog } from "radix-ui";

/** Near-fullscreen lightbox: a dialog over everything, closed by Escape, the backdrop or the button. */
export function Lightbox({
  attachment,
  src,
  onDownload,
  onClose,
}: {
  attachment: { name: string; path: string };
  src: string;
  onDownload: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog.Root open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-[100] bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          className="pop-in fixed top-1/2 left-1/2 z-[100] flex max-h-[92vh] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-md bg-sheet shadow-float"
        >
          <Dialog.Title className="sr-only">{`Preview ${attachment.name}`}</Dialog.Title>
          <img
            src={src}
            alt={attachment.name}
            className="block max-h-[calc(92vh-3.75rem)] min-h-0 max-w-full flex-1 bg-well object-contain"
          />
          <div className="flex items-center gap-3 px-4 py-3">
            <span
              className="min-w-0 flex-1 truncate font-mono text-ui text-ink-muted"
              title={attachment.path}
            >
              {attachment.name}
            </span>
            <button
              type="button"
              onClick={onDownload}
              className="inline-flex h-9 shrink-0 items-center gap-2 rounded-sm bg-primary px-4 text-ui font-semibold text-primary-content hover:bg-[color-mix(in_oklab,var(--color-primary)_88%,black)] active:scale-[.97]"
            >
              <ArrowDownTrayIcon aria-hidden="true" className="size-3.5" />
              Download
            </button>
            <Dialog.Close
              aria-label="Close image preview"
              className="inline-flex size-9 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink"
            >
              <XMarkIcon aria-hidden="true" className="size-4" />
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
