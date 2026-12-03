import { ExclamationTriangleIcon, PaperClipIcon, PhotoIcon } from "@heroicons/react/24/outline";
import { type MouseEvent, useEffect, useState } from "react";
import { formatBytes } from "../design/format";
import { Lightbox } from "../design/Lightbox";
import { downloadSpaceFile, FilePreviewDialog } from "../files/FilePreviewDialog";
import { previewableKind, rawFileUrl } from "../files/raw";

interface SentAttachment {
  name: string;
  mime: string;
  bytes: number;
  path: string;
}

type Preview = { status: "loading" } | { status: "ready"; src: string } | { status: "failed" };

/** The picture behind an attachment, from the file's own address (any size), loaded before it is shown. */
function usePreview(spaceId: string, attachment: SentAttachment): Preview {
  const [preview, setPreview] = useState<Preview>({ status: "loading" });
  useEffect(() => {
    let live = true;
    const src = rawFileUrl(spaceId, attachment.path);
    setPreview({ status: "loading" });
    const img = new Image();
    img.onload = () => live && setPreview({ status: "ready", src });
    img.onerror = () => live && setPreview({ status: "failed" });
    img.src = src;
    return () => {
      live = false;
      img.onload = null;
      img.onerror = null;
    };
  }, [spaceId, attachment.path]);
  return preview;
}

/** Saves an attachment to the person's device: the browser downloads it from the file's own address. */
function useDownload(spaceId: string, attachment: SentAttachment) {
  return (event?: MouseEvent) => {
    event?.stopPropagation();
    downloadSpaceFile(spaceId, attachment.path, attachment.name);
  };
}

function ImageCard({ spaceId, attachment }: { spaceId: string; attachment: SentAttachment }) {
  const preview = usePreview(spaceId, attachment);
  const [open, setOpen] = useState(false);
  const download = useDownload(spaceId, attachment);
  const ready = preview.status === "ready";
  const failed = preview.status === "failed";
  return (
    <div className="w-40 shrink-0 overflow-hidden rounded-sm bg-sheet sm:w-48">
      <button
        type="button"
        onClick={() => {
          if (ready) setOpen(true);
          else if (failed) void download();
        }}
        disabled={preview.status === "loading"}
        aria-label={
          ready
            ? `Open full-size preview of ${attachment.name}`
            : failed
              ? `Download ${attachment.name}; preview unavailable`
              : `Loading preview of ${attachment.name}`
        }
        aria-busy={preview.status === "loading"}
        className="group relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-well focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-wait"
      >
        {ready ? (
          <img
            src={preview.src}
            alt=""
            className="size-full object-contain transition-opacity duration-100 group-hover:opacity-90"
          />
        ) : failed ? (
          <span className="flex flex-col items-center gap-2 px-3 text-center text-micro text-ink-muted">
            <ExclamationTriangleIcon aria-hidden="true" className="size-5 text-error" />
            Preview unavailable
            <span className="text-splash-ink">Download file</span>
          </span>
        ) : (
          <span className="flex flex-col items-center gap-2 text-micro text-ink-muted">
            <span className="skeleton inline-flex size-8 items-center justify-center rounded-sm">
              <PhotoIcon aria-hidden="true" className="size-4" />
            </span>
            Loading preview
          </span>
        )}
      </button>
      <div className="truncate px-3 py-2 font-mono text-micro text-ink-muted" title={attachment.path}>
        {attachment.name}
      </div>
      {ready && open ? (
        <Lightbox
          attachment={attachment}
          src={preview.src}
          onDownload={() => void download()}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

/** A file that can be previewed (text, PDF, media) opens in a preview with Download; any other downloads. */
function FileChip({ spaceId, attachment }: { spaceId: string; attachment: SentAttachment }) {
  const download = useDownload(spaceId, attachment);
  const [open, setOpen] = useState(false);
  const previewable = previewableKind(attachment.path) !== null;
  return (
    <>
      <button
        type="button"
        title={previewable ? `Preview ${attachment.path}` : `Download ${attachment.path}`}
        onClick={() => (previewable ? setOpen(true) : void download())}
        className="inline-flex max-w-full items-center gap-2 rounded-sm bg-well py-1 pr-3 pl-2 text-micro text-ink hover:bg-wash coarse:min-h-11"
      >
        <PaperClipIcon aria-hidden="true" className="size-3 shrink-0 text-ink-muted" />
        <span className="max-w-[140px] truncate">{attachment.name}</span>
        <span className="shrink-0 font-mono text-ink-subtle">{formatBytes(attachment.bytes)}</span>
      </button>
      {open ? (
        <FilePreviewDialog
          spaceId={spaceId}
          path={attachment.path}
          name={attachment.name}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

const isImage = (a: SentAttachment) => /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i.test(a.mime);

/** Attachments inside a sent message: image cards that open a lightbox, file chips that preview or download. */
export function SentAttachments({
  spaceId,
  attachments,
}: {
  spaceId: string;
  attachments: readonly SentAttachment[];
}) {
  if (attachments.length === 0) return null;
  return (
    <ul className="flex flex-wrap items-start gap-2" aria-label="Attachments">
      {attachments.map((a, i) => (
        <li key={`${a.path}-${i}`} className="min-w-0">
          {isImage(a) ? (
            <ImageCard spaceId={spaceId} attachment={a} />
          ) : (
            <FileChip spaceId={spaceId} attachment={a} />
          )}
        </li>
      ))}
    </ul>
  );
}
