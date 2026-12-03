import { ArrowDownTrayIcon, ArrowTopRightOnSquareIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { Dialog } from "radix-ui";
import { type HTMLAttributes, type ReactNode, useEffect, useRef } from "react";
import { useTool } from "../api/hooks";
import { formatBytes } from "../design/format";
import { Loaded } from "../design/kit";
import { useRecordSearchOpen } from "../palette/history";
import { previewableKind, rawFileUrl, TEXT_PREVIEW_BYTES } from "./raw";
import { TextBody } from "./TextPreview";

const baseName = (path: string) => path.split("/").pop() || "file";

/** Saves a space file to the person's device: the browser downloads it from the file's own address. */
export function downloadSpaceFile(spaceId: string, path: string, name = baseName(path)) {
  const link = document.createElement("a");
  link.href = rawFileUrl(spaceId, path, { download: true });
  link.download = name;
  link.click();
}

/** The start of a text file, at most TEXT_PREVIEW_BYTES, so a huge file never freezes the page. */
function TextPart({ spaceId, path }: { spaceId: string; path: string }) {
  const file = useTool("files.read", { path, length: TEXT_PREVIEW_BYTES }, { space: spaceId });
  return (
    <Loaded
      query={file}
      label="Loading the file"
      skeleton={
        <div
          role="status"
          aria-busy="true"
          aria-label="Loading the file"
          className="skeleton h-48 w-[min(48rem,100%)] rounded-md"
        />
      }
    >
      {(f) =>
        f.encoding !== "utf8" ? (
          <p className="rounded-md bg-well px-4 py-3 text-ui text-ink-muted">
            A binary file of {formatBytes(f.size)}. Download it to open it in another app.
          </p>
        ) : (
          <div className="flex min-h-0 flex-col gap-2">
            {f.more ? (
              <p className="text-micro text-ink-subtle">
                Truncated: showing the first {formatBytes(TEXT_PREVIEW_BYTES)} of {formatBytes(f.size)}.
                Download to see the rest.
              </p>
            ) : null}
            <TextBody path={path} text={f.content} truncated={f.more} />
          </div>
        )
      }
    </Loaded>
  );
}

/**
 * What the file looks like. Media streams from `files/raw`, which answers with `nosniff` and a sandboxing policy
 * (api.md §2); an SVG is drawn as an image and HTML is shown as its source, so nothing in a file ever runs.
 */
export function PreviewBody({ spaceId, path }: { spaceId: string; path: string }) {
  const media = <FileMediaPreview src={rawFileUrl(spaceId, path)} path={path} />;
  if (previewableKind(path) !== "text") return media;
  return (
    <div className="flex min-h-0 w-[min(48rem,92vw)] flex-col p-4">
      <TextPart spaceId={spaceId} path={path} />
    </div>
  );
}

export function FileMediaPreview({
  src,
  path,
  typedBlob = false,
}: {
  src: string;
  path: string;
  /**
   * The src is a blob: URL whose type the page set from the file's kind (a PDF as `application/pdf`), so it can only
   * be shown as that kind and a PDF needs no sandbox. Other blob: URLs open a PDF sandboxed.
   */
  typedBlob?: boolean;
}) {
  const kind = previewableKind(path);
  const media = "block max-h-[calc(92dvh-4.5rem)] min-h-0 max-w-full bg-well object-contain";
  if (kind === "image") return <img src={src} alt={baseName(path)} className={media} />;
  if (kind === "video")
    // biome-ignore lint/a11y/useMediaCaption: a person's own file, which has no captions to offer.
    return <video controls preload="metadata" src={src} className={`${media} w-[min(48rem,100%)]`} />;
  if (kind === "audio")
    return (
      <div className="p-4">
        {/* biome-ignore lint/a11y/useMediaCaption: a person's own file, which has no captions to offer. */}
        <audio controls preload="metadata" src={src} className="w-[min(32rem,80vw)]" />
      </div>
    );
  if (kind === "pdf")
    return (
      <iframe
        title={`Preview ${baseName(path)}`}
        src={src}
        sandbox={src.startsWith("blob:") && !typedBlob ? "" : undefined}
        className="h-[75dvh] w-[min(56rem,92vw)] bg-well"
      />
    );
  return null;
}

/**
 * A file opened from a chat (an attachment, a job's file button), previewed before it is downloaded (ticket #56):
 * a dialog over everything with Download and Close, closed by Escape or the backdrop too. On a phone it fills the
 * screen inside the safe areas. Only for files `previewableKind` knows; others download as before.
 */
export function FilePreviewDialog({
  spaceId,
  path,
  name = baseName(path),
  onClose,
  onOpenInApp,
}: {
  spaceId: string;
  path: string;
  name?: string;
  onClose: () => void;
  /** Opens the file with the computer's own app (`files.open`), offered beside Download when given. */
  onOpenInApp?: () => void;
}) {
  const record = useRecordSearchOpen();
  const last = useRef<{ path: string; spaceId: string } | null>(null);
  useEffect(() => {
    if (last.current?.path === path && last.current.spaceId === spaceId) return;
    last.current = { path, spaceId };
    record({ items: [{ type: "file", id: path, spaceId }] });
  }, [path, record, spaceId]);
  return (
    <PreviewDialogFrame
      name={name}
      title={path}
      onClose={onClose}
      body={<PreviewBody spaceId={spaceId} path={path} />}
      actions={
        <>
          {onOpenInApp ? (
            <button
              type="button"
              onClick={onOpenInApp}
              title="Open with this computer's app"
              className="inline-flex h-9 shrink-0 items-center gap-2 rounded-sm bg-well px-3 text-ui text-ink hover:bg-wash coarse:h-11"
            >
              <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3.5" />
              <span className="max-sm:sr-only">Open in app</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => downloadSpaceFile(spaceId, path, name)}
            className="inline-flex h-9 shrink-0 items-center gap-2 rounded-sm bg-primary px-4 text-ui font-semibold text-primary-content hover:bg-[color-mix(in_oklab,var(--color-primary)_88%,black)] active:scale-[.97] coarse:h-11"
          >
            <ArrowDownTrayIcon aria-hidden="true" className="size-3.5" />
            Download
          </button>
        </>
      }
    />
  );
}

/**
 * The preview dialog itself, shared by files opened from a chat and attachments still in the composer (ticket #222):
 * the body over a footer with the name, the caller's actions and Close. Escape and the backdrop close it too. On a
 * phone it fills the screen inside the safe areas.
 */
export function PreviewDialogFrame({
  name,
  title = name,
  body,
  actions,
  onClose,
  onOpenAutoFocus,
  onCloseAutoFocus,
  contentProps,
  bodyKey,
}: {
  name: string;
  /** The footer name's tooltip, such as the file's full path. */
  title?: string;
  body: ReactNode;
  actions?: ReactNode;
  onClose: () => void;
  /** Where focus goes as the dialog opens; by default the first thing in it that takes focus. */
  onOpenAutoFocus?: (event: Event) => void;
  /** Where focus goes once the dialog has closed; by default back to what opened it. */
  onCloseAutoFocus?: (event: Event) => void;
  /** Pointer handlers on the dialog itself, such as swipes that move between files. */
  contentProps?: Pick<HTMLAttributes<HTMLDivElement>, "onPointerDown" | "onPointerUp" | "onPointerCancel">;
  /** Changes when the body shows a different file, so its scroll starts at the top again. */
  bodyKey?: string;
}) {
  return (
    <Dialog.Root open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-[100] bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          onOpenAutoFocus={onOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
          {...contentProps}
          className="pop-in fixed top-1/2 left-1/2 z-[100] flex max-h-[92dvh] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-md bg-sheet shadow-float max-sm:inset-0 max-sm:max-h-none max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none max-sm:pt-[var(--safe-top)] max-sm:pb-[var(--safe-bottom)]"
        >
          <Dialog.Title className="sr-only">{`Preview ${name}`}</Dialog.Title>
          <div key={bodyKey} className="flex min-h-0 flex-1 items-center justify-center overflow-auto">
            {body}
          </div>
          <div className="flex shrink-0 items-center gap-2 px-4 py-3">
            <span className="min-w-0 flex-1 truncate font-mono text-ui text-ink-muted" title={title}>
              {name}
            </span>
            {actions}
            <Dialog.Close
              aria-label="Close preview"
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
            >
              <XMarkIcon aria-hidden="true" className="size-4" />
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
