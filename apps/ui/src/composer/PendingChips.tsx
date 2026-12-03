import {
  ArrowPathIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardDocumentIcon,
  ExclamationTriangleIcon,
  PaperClipIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { PhotoIcon } from "@heroicons/react/24/solid";
import { type UploadProgress, uploadProgressText } from "@turnpanel/api";
import { useId, useState } from "react";
import { PendingAttachmentPreview } from "./AttachmentPreview";
import { COMPOSER_COARSE_TARGET } from "./faces";
import { type ComposerPaste, pasteBlockLabel, pastePreview, pasteSizeLabel } from "./pastes";

/** A file waiting in the composer: what the person picked, how it is doing, and an instant local preview. */
export interface PendingAttachment {
  id: string;
  file: File;
  status: "ready" | "uploading" | "failed";
  progress?: UploadProgress;
  error?: string | undefined;
  /** A blob: URL for an image, so the thumbnail shows before anything is uploaded. */
  previewUrl?: string | undefined;
}

export const isImageFile = (file: Pick<File, "type" | "name">): boolean =>
  file.type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(file.name);

/**
 * A plain bar that fills as the file goes up; the numbers (percent, speed, time left) are its tooltip. Progress is
 * acknowledged bytes, so reconnecting never implies unsaved data arrived. It starts empty.
 */
const AttachmentProgressBar = ({ progress }: { progress?: UploadProgress }) => (
  <div
    className="h-1 w-full overflow-hidden rounded-full bg-[color-mix(in_oklab,var(--color-ink)_10%,transparent)]"
    role="progressbar"
    aria-label="Uploading"
    aria-valuenow={progress?.percent}
    aria-valuemin={0}
    aria-valuemax={100}
    title={progress ? uploadProgressText(progress) : "Uploading"}
  >
    <div
      className="h-full rounded-full bg-splash transition-[width] duration-200 ease-out"
      style={{ width: `${Math.min(100, progress?.percent ?? 0)}%` }}
    />
  </div>
);

/** The failure line: a warm label (this needs the person), Retry and Remove. On touch they move to 44px boxes. */
const AttachmentFailure = ({
  error,
  onRetry,
  onRemove,
}: {
  error?: string | undefined;
  onRetry?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
}) => (
  <div className="flex items-center gap-1 text-micro text-warning-ink" title={error || "Upload failed"}>
    <ExclamationTriangleIcon className="size-3 shrink-0" aria-hidden="true" />
    <span className="truncate max-sm:sr-only">Failed</span>
    {onRetry && (
      <button
        type="button"
        title="Retry"
        aria-label="Retry attachment"
        onClick={onRetry}
        className="rounded-full p-0.5 text-warning-ink transition-opacity duration-[140ms] hover:opacity-80 pointer-coarse:hidden"
      >
        <ArrowPathIcon className="size-3" />
      </button>
    )}
    {onRemove && (
      <button
        type="button"
        title="Cancel or remove attachment"
        aria-label="Remove attachment"
        onClick={onRemove}
        className="rounded-full p-0.5 text-ink-muted transition-colors duration-[140ms] hover:text-error-ink pointer-coarse:hidden"
      >
        <XMarkIcon className="size-3" />
      </button>
    )}
  </div>
);

/** An image's preview: 96px in the composer, a 40px chip in the phone's one scrolling row (44px on touch). */
const ImageThumb = ({ src, dimmed }: { src?: string | undefined; dimmed: boolean }) => {
  const box = "h-10 w-10 sm:h-24 sm:w-24 rounded-sm max-sm:pointer-coarse:h-11 max-sm:pointer-coarse:w-11";
  if (!src) {
    return (
      <span
        className={`inline-flex items-center justify-center ${box} bg-well ${dimmed ? "opacity-50" : ""}`}
      >
        <PhotoIcon className="h-4 w-4 text-ink-muted sm:h-6 sm:w-6" />
      </span>
    );
  }
  return <img src={src} alt="" className={`${box} bg-well object-cover ${dimmed ? "opacity-50" : ""}`} />;
};

/**
 * Pending composer attachments: large image previews and document chips, each with its own state. A thumbnail or
 * a chip's name opens a preview of the person's own copy of the file (ticket #222); Remove beside it only removes.
 */
export const PendingAttachmentsBar = ({
  attachments,
  onRemove,
  onRetry,
  onPreviewClosed,
}: {
  attachments: PendingAttachment[];
  onRemove: (id: string) => void;
  onRetry?: (id: string) => void;
  /** Takes focus once a preview closes (the composer's field); without it focus returns to the chip. */
  onPreviewClosed?: () => void;
}) => {
  const [previewId, setPreviewId] = useState<string | null>(null);
  if (attachments.length === 0) return null;
  const images = attachments.filter((a) => isImageFile(a.file));
  const docs = attachments.filter((a) => !isImageFile(a.file));
  // The preview moves between files in the order they are shown.
  const shown = [...images, ...docs];
  const previewIndex = shown.findIndex((a) => a.id === previewId);
  const preview =
    previewIndex >= 0 ? (
      <PendingAttachmentPreview
        files={shown.map((a) => a.file)}
        index={previewIndex}
        onIndexChange={(i) => setPreviewId(shown[i]?.id ?? null)}
        onClose={() => setPreviewId(null)}
        onCloseAutoFocus={
          onPreviewClosed
            ? (event) => {
                event.preventDefault();
                onPreviewClosed();
              }
            : undefined
        }
      />
    ) : null;
  return (
    // Phone form: `contents` lets every chip join the region's one horizontally scrolling row.
    <div className="flex flex-col gap-2 max-sm:contents pointer-coarse:gap-6">
      {images.length > 0 && (
        <ul
          aria-label="Image attachments"
          className="flex flex-wrap gap-2 max-sm:contents pointer-coarse:gap-6"
        >
          {images.map((a) => {
            const working = a.status === "uploading";
            const failed = a.status === "failed";
            return (
              <li
                key={a.id}
                title={a.file.name}
                className="group relative shrink-0 max-sm:pointer-coarse:flex max-sm:pointer-coarse:w-[88px] max-sm:pointer-coarse:flex-wrap"
              >
                <span className="contents max-sm:pointer-coarse:flex max-sm:pointer-coarse:w-full max-sm:pointer-coarse:rounded-sm max-sm:pointer-coarse:bg-well">
                  <span className="relative block">
                    <button
                      type="button"
                      aria-label={`Preview ${a.file.name}`}
                      onClick={() => setPreviewId(a.id)}
                      className="block rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      <ImageThumb src={a.previewUrl} dimmed={working || failed} />
                    </button>
                    {failed && onRetry && (
                      <button
                        type="button"
                        title="Retry"
                        aria-label={`Retry ${a.file.name}`}
                        onClick={() => onRetry(a.id)}
                        className="absolute inset-0 hidden items-center justify-center rounded-sm pointer-coarse:flex"
                      >
                        <span className="inline-flex rounded-full bg-sheet p-1 text-ink">
                          <ArrowPathIcon className="size-4" aria-hidden="true" />
                        </span>
                      </button>
                    )}
                  </span>
                  <button
                    type="button"
                    title="Cancel or remove attachment"
                    aria-label={`Remove ${a.file.name}`}
                    onClick={() => onRemove(a.id)}
                    className={`absolute -right-2 -top-2 size-5 items-center justify-center rounded-full bg-ink text-sheet transition-opacity duration-[140ms] hover:opacity-90 pointer-coarse:before:absolute pointer-coarse:before:-inset-3 pointer-coarse:before:content-[''] ${
                      failed
                        ? "hidden sm:pointer-coarse:inline-flex"
                        : "inline-flex max-sm:pointer-coarse:hidden"
                    }`}
                  >
                    <XMarkIcon className="size-3" />
                  </button>
                  <button
                    type="button"
                    title="Cancel or remove attachment"
                    aria-label={`Remove ${a.file.name}`}
                    onClick={() => onRemove(a.id)}
                    className="hidden size-11 items-center justify-center rounded-sm text-ink-muted max-sm:pointer-coarse:inline-flex"
                  >
                    <XMarkIcon className="size-3.5" aria-hidden="true" />
                  </button>
                </span>
                {/* The status line is there only while the file is going up or has failed: a file that is up is
                    just its thumbnail, its name in the tooltip. */}
                {working || failed ? (
                  <div className="mt-1 flex h-3.5 w-10 items-center justify-center sm:w-24 max-sm:pointer-coarse:w-full">
                    {working ? (
                      <AttachmentProgressBar progress={a.progress} />
                    ) : (
                      <AttachmentFailure
                        error={a.error}
                        onRetry={onRetry ? () => onRetry(a.id) : undefined}
                        onRemove={() => onRemove(a.id)}
                      />
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {docs.length > 0 && (
        <ul aria-label="File attachments" className="flex flex-wrap gap-2 max-sm:contents">
          {docs.map((a) => {
            const working = a.status === "uploading";
            const failed = a.status === "failed";
            return (
              <li
                key={a.id}
                title={a.file.name}
                // Touch: a 44px lead slot (the clip, or Retry once failed) and a 44px Remove at the end, in every
                // state, so a failure swaps what a slot holds and never resizes the chip.
                className="relative inline-flex min-w-[120px] shrink-0 flex-col justify-center gap-1 rounded-sm bg-well py-1 pl-3 pr-1 text-micro text-ink max-sm:h-10 max-sm:max-w-[168px] pointer-coarse:min-h-11 pointer-coarse:min-w-[160px] pointer-coarse:pl-11 pointer-coarse:pr-11 max-sm:pointer-coarse:h-11 max-sm:pointer-coarse:max-w-[200px]"
              >
                <span className="absolute inset-y-0 left-0 hidden w-11 items-center justify-center pointer-coarse:flex">
                  {failed && onRetry ? (
                    <button
                      type="button"
                      title="Retry"
                      aria-label={`Retry ${a.file.name}`}
                      onClick={() => onRetry(a.id)}
                      className={`text-warning-ink ${COMPOSER_COARSE_TARGET}`}
                    >
                      <ArrowPathIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  ) : (
                    <PaperClipIcon className="size-3.5 text-ink-muted" aria-hidden="true" />
                  )}
                </span>
                <button
                  type="button"
                  title="Cancel or remove attachment"
                  aria-label={`Remove ${a.file.name}`}
                  onClick={() => onRemove(a.id)}
                  className="absolute inset-y-0 right-0 hidden w-11 items-center justify-center rounded-sm text-ink-muted pointer-coarse:inline-flex"
                >
                  <XMarkIcon className="size-3.5" aria-hidden="true" />
                </button>
                <span className="flex items-center gap-2">
                  <PaperClipIcon className="size-3 shrink-0 text-ink-muted pointer-coarse:hidden" />
                  <button
                    type="button"
                    aria-label={`Preview ${a.file.name}`}
                    onClick={() => setPreviewId(a.id)}
                    // The name is the chip's preview button; on touch it reaches the full chip height.
                    className="max-w-[160px] flex-1 truncate rounded-xs text-left hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary pointer-coarse:min-h-11"
                  >
                    {a.file.name}
                  </button>
                  {!failed && (
                    <button
                      type="button"
                      title="Cancel or remove attachment"
                      aria-label={`Remove ${a.file.name}`}
                      onClick={() => onRemove(a.id)}
                      className="rounded-full p-0.5 text-ink-muted transition-colors duration-[140ms] hover:text-error-ink pointer-coarse:hidden"
                    >
                      <XMarkIcon className="size-3" />
                    </button>
                  )}
                </span>
                {working || failed ? (
                  <span className="flex h-3.5 items-center">
                    {working ? (
                      <AttachmentProgressBar progress={a.progress} />
                    ) : (
                      <AttachmentFailure
                        error={a.error}
                        onRetry={onRetry ? () => onRetry(a.id) : undefined}
                        onRemove={() => onRemove(a.id)}
                      />
                    )}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {preview}
    </div>
  );
};

/** A compact pasted-text block in the composer: preview, expand, remove. */
export const PastedTextChip = ({
  paste,
  onRemove,
}: {
  paste: ComposerPaste;
  onRemove: (id: string) => void;
}) => {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const label = pasteBlockLabel(paste);
  const size = pasteSizeLabel(paste.text);
  const preview = pastePreview(paste.text);

  return (
    // biome-ignore lint/a11y/useSemanticElements: one chip is a labelled group of its text and two actions, not a form group
    <div
      // Under a coarse pointer the chip is 44px tall (its two actions are 44px boxes).
      className="overflow-hidden rounded-sm bg-well max-sm:w-[168px] max-sm:shrink-0 max-sm:pointer-coarse:w-[200px]"
      role="group"
      aria-label={`${label}, ${size}`}
    >
      <div className="flex items-start gap-2 py-1 pl-3 pr-1 max-sm:h-10 max-sm:items-center pointer-coarse:min-h-11 pointer-coarse:items-center pointer-coarse:py-0 pointer-coarse:pr-0 max-sm:pointer-coarse:h-11">
        <ClipboardDocumentIcon className="mt-0.5 size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 text-micro font-semibold text-ink-muted">Pasted</span>
            <span className="truncate font-mono text-micro text-ink-muted">{size}</span>
          </div>
          {!expanded && <p className="truncate font-mono text-micro text-ink">{preview}</p>}
        </div>
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            title={expanded ? "Hide pasted text" : "Show full pasted text"}
            aria-label={expanded ? `Hide ${label}` : `Show full ${label}`}
            aria-expanded={expanded}
            aria-controls={panelId}
            onClick={() => setExpanded((v) => !v)}
            className={`rounded-full p-1 text-ink-muted transition-colors duration-[140ms] hover:bg-wash hover:text-ink ${COMPOSER_COARSE_TARGET}`}
          >
            {expanded ? (
              <ChevronUpIcon className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronDownIcon className="size-3.5" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            title="Remove pasted text"
            aria-label={`Remove ${label}`}
            onClick={() => onRemove(paste.id)}
            className={`rounded-full p-1 text-ink-muted transition-colors duration-[140ms] hover:bg-wash hover:text-error-ink ${COMPOSER_COARSE_TARGET}`}
          >
            <XMarkIcon className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
      {expanded && (
        <div id={panelId} className="mx-1 mb-1 max-h-40 overflow-y-auto rounded-xs bg-sheet px-3 py-2">
          <pre className="m-0 whitespace-pre-wrap break-words font-mono text-micro text-ink [overflow-wrap:anywhere]">
            {paste.text}
          </pre>
        </div>
      )}
    </div>
  );
};

/** Pending large pastes above the composer's field. */
export const PendingPastesBar = ({
  pastes,
  onRemove,
}: {
  pastes: ComposerPaste[];
  onRemove: (id: string) => void;
}) => {
  if (pastes.length === 0) return null;
  return (
    <ul className="flex flex-col gap-2 max-sm:contents" aria-label="Pasted text blocks">
      {pastes.map((p) => (
        <li key={p.id} className="max-sm:shrink-0">
          <PastedTextChip paste={p} onRemove={onRemove} />
        </li>
      ))}
    </ul>
  );
};
