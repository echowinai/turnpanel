import { ChevronLeftIcon, ChevronRightIcon, DocumentIcon } from "@heroicons/react/24/outline";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { formatBytes } from "../design/format";
import { FileMediaPreview, PreviewDialogFrame } from "../files/FilePreviewDialog";
import { previewableKind, TEXT_PREVIEW_BYTES } from "../files/raw";
import { TextBody } from "../files/TextPreview";

type Kind = NonNullable<ReturnType<typeof previewableKind>>;

/** How a file still in the composer can be shown: by its name like any other file, or as a picture by its type. */
export function localPreviewKind(file: Pick<File, "name" | "type">): Kind | null {
  return previewableKind(file.name) ?? (/^image\//.test(file.type) ? "image" : null);
}

/**
 * The type a local file's blob: URL gets, set from its kind rather than taken on trust, so the browser can only
 * show it as that kind (a PDF stays a PDF, an SVG is only ever drawn as an image).
 */
function blobType(file: File, kind: Kind): string {
  if (kind === "pdf") return "application/pdf";
  if (kind === "image" && /\.svg$/i.test(file.name)) return "image/svg+xml";
  return /^(image|video|audio)\//.test(file.type) ? file.type : "";
}

/** A blob: URL for the file while it is shown, revoked when it is not. */
function useLocalUrl(file: File, kind: Kind | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!kind || kind === "text") {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(new Blob([file], { type: blobType(file, kind) }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file, kind]);
  return url;
}

type LocalText = { status: "loading" } | { status: "ready"; text: string; binary: boolean };

/** The start of a local text file, at most TEXT_PREVIEW_BYTES, read in the page without uploading anything. */
function LocalTextPart({ file }: { file: File }) {
  const [state, setState] = useState<LocalText>({ status: "loading" });
  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    void file
      .slice(0, TEXT_PREVIEW_BYTES)
      .text()
      .then(
        (text) => live && setState({ status: "ready", text, binary: text.includes("\u0000") }),
        () => live && setState({ status: "ready", text: "", binary: true }),
      );
    return () => {
      live = false;
    };
  }, [file]);
  if (state.status === "loading")
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="Loading the file"
        className="skeleton h-48 w-[min(48rem,100%)] rounded-md"
      />
    );
  if (state.binary) return <NoPreview file={file} />;
  const truncated = file.size > TEXT_PREVIEW_BYTES;
  return (
    <div className="flex min-h-0 flex-col gap-2">
      {truncated ? (
        <p className="text-micro text-ink-subtle">
          Truncated: showing the first {formatBytes(TEXT_PREVIEW_BYTES)} of {formatBytes(file.size)}.
        </p>
      ) : null}
      <TextBody path={file.name} text={state.text} truncated={truncated} />
    </div>
  );
}

/** What a file the page can't show says about itself. */
function NoPreview({ file }: { file: File }) {
  return (
    <div className="flex w-[min(28rem,80vw)] flex-col items-center gap-3 px-6 py-10 text-center">
      <DocumentIcon aria-hidden="true" className="size-8 text-ink-muted" />
      <p className="text-ui font-semibold text-ink">No preview available</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-left text-micro">
        <dt className="text-ink-subtle">Name</dt>
        <dd className="truncate font-mono text-ink" title={file.name}>
          {file.name}
        </dd>
        <dt className="text-ink-subtle">Size</dt>
        <dd className="font-mono text-ink">{formatBytes(file.size)}</dd>
        <dt className="text-ink-subtle">Type</dt>
        <dd className="truncate font-mono text-ink">{file.type || "Unknown"}</dd>
      </dl>
    </div>
  );
}

/** What a file still in the composer looks like, from the person's own copy, whether or not it is up yet. */
export function LocalFileBody({ file }: { file: File }) {
  const kind = localPreviewKind(file);
  const url = useLocalUrl(file, kind);
  if (!kind) return <NoPreview file={file} />;
  if (kind === "text")
    return (
      <div className="flex min-h-0 w-[min(48rem,92vw)] flex-col p-4">
        <LocalTextPart file={file} />
      </div>
    );
  if (!url) return null;
  // The media preview goes by name; a picture without a telling extension (from the clipboard) is still a picture.
  const path = kind === "image" && !previewableKind(file.name) ? `${file.name}.png` : file.name;
  return <FileMediaPreview src={url} path={path} typedBlob />;
}

const SWIPE_PX = 50;
const NAV_BUTTON =
  "inline-flex size-9 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent coarse:size-11";

/** Keys inside these keep their own meaning (a video seeks with the arrows). */
const keepsArrows = (target: EventTarget) =>
  target instanceof HTMLElement && target.closest("video, audio, input, textarea, select, [contenteditable]");

/**
 * Previews of the files waiting in the composer (ticket #222), in the same dialog as a sent file. The arrow keys,
 * the footer's buttons and a sideways swipe move between them; a downward swipe closes it on touch. Nothing here
 * changes the draft: the files stay attached and the text stays as it was.
 */
export function PendingAttachmentPreview({
  files,
  index,
  onIndexChange,
  onClose,
  onCloseAutoFocus,
}: {
  files: readonly File[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const file = files[index];
  const start = useRef<{ x: number; y: number } | null>(null);
  const go = (step: -1 | 1) => {
    const next = index + step;
    if (next >= 0 && next < files.length) onIndexChange(next);
  };
  const goRef = useRef(go);
  goRef.current = go;
  // On the document, so the arrows still work once the button that had focus is disabled at either end.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target && keepsArrows(event.target)) return;
      if (event.key === "ArrowLeft") goRef.current(-1);
      else if (event.key === "ArrowRight") goRef.current(1);
      else return;
      event.preventDefault();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  if (!file) return null;
  const many = files.length > 1;
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    start.current = event.pointerType === "mouse" ? null : { x: event.clientX, y: event.clientY };
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const from = start.current;
    start.current = null;
    if (!from) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1);
    else if (dy > SWIPE_PX * 2 && dy > Math.abs(dx) && event.pointerType === "touch") onClose();
  };
  return (
    <PreviewDialogFrame
      name={file.name}
      bodyKey={`${index}:${file.name}`}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      // The dialog itself takes focus, not the first thing in it (a PDF's frame would keep the arrow keys).
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        (event.currentTarget as HTMLElement | null)?.focus();
      }}
      contentProps={{
        onPointerDown,
        onPointerUp,
        onPointerCancel: () => {
          start.current = null;
        },
      }}
      body={<LocalFileBody file={file} />}
      actions={
        many ? (
          <>
            <span className="shrink-0 font-mono text-micro text-ink-subtle" aria-live="polite">
              {index + 1} of {files.length}
            </span>
            <button
              type="button"
              aria-label="Previous attachment"
              disabled={index === 0}
              onClick={() => go(-1)}
              className={NAV_BUTTON}
            >
              <ChevronLeftIcon aria-hidden="true" className="size-4" />
            </button>
            <button
              type="button"
              aria-label="Next attachment"
              disabled={index === files.length - 1}
              onClick={() => go(1)}
              className={NAV_BUTTON}
            >
              <ChevronRightIcon aria-hidden="true" className="size-4" />
            </button>
          </>
        ) : null
      }
    />
  );
}
