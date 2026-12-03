import {
  ArrowDownTrayIcon,
  ArrowLeftIcon,
  ArrowUpTrayIcon,
  ClipboardDocumentIcon,
  DocumentDuplicateIcon,
  DocumentIcon,
  DocumentPlusIcon,
  FolderIcon,
  FolderPlusIcon,
  PencilSquareIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, uploadFile } from "@turnpanel/api";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useApi, useTool, useToolMutation } from "../api/hooks";
import { usePhoneComposer } from "../composer/Region";
import { Button } from "../design/button";
import { copyText } from "../design/clipboard";
import { EntryView } from "../design/file-browser/EntryView";
import { type BrowserEntry, useFolderHistory, useViewMode } from "../design/file-browser/model";
import { FileToolbar } from "../design/file-browser/Toolbar";
import { formatBytes } from "../design/format";
import { ConfirmDialog, EmptyState, ErrorBlock, Loaded, Page, RowsSkeleton } from "../design/kit";
import { Lightbox } from "../design/Lightbox";
import { buttonLinkClass } from "../design/link-button";
import { FILE_WRITE_MAX_BYTES } from "../jobs/limits";
import { useSpace } from "../spaces/SpaceLayout";
import { previewKind, rawFileUrl } from "./raw";
import { TextPreview } from "./TextPreview";
import { type Transfer, UploadStatus } from "./UploadStatus";

/** The path's parts as links back up: `/work/a/b` becomes work, a, b. */
export function crumbs(path: string): { label: string; path: string }[] {
  const parts = path.split("/").filter(Boolean);
  return parts.map((label, i) => ({ label, path: `/${parts.slice(0, i + 1).join("/")}` }));
}

const baseName = (path: string) => path.split("/").pop() ?? path;

/** Pictures up to this size show as thumbnails in the grid; bigger ones keep their icon. */
const THUMBNAIL_MAX_BYTES = 5_000_000;

const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types ?? []).includes("Files");

const parentOf = (path: string) => path.replace(/\/+$/, "").replace(/\/[^/]+$/, "") || "/";

/** Host spaces can read the computer, but edits stay in their own folders and writable shares. */
const writablePath = (kind: string, path: string) =>
  kind === "regular" || /^\/(work|space)(\/|$)/.test(path) || /^\/mnt\/[^/]+\//.test(path);

/** A picture that opens full size over the page when clicked, as in v1, with Download there too. */
function ZoomableImage({ spaceId, path, className }: { spaceId: string; path: string; className: string }) {
  const [open, setOpen] = useState(false);
  const name = baseName(path);
  const src = rawFileUrl(spaceId, path);
  return (
    <>
      <button
        type="button"
        aria-label={`Open full-size preview of ${name}`}
        onClick={() => setOpen(true)}
        className="self-start cursor-zoom-in rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50"
      >
        <img alt={name} src={src} className={className} />
      </button>
      {open ? (
        <Lightbox
          attachment={{ name, path }}
          src={src}
          onClose={() => setOpen(false)}
          onDownload={() => {
            const link = document.createElement("a");
            link.href = rawFileUrl(spaceId, path, { download: true });
            link.download = name;
            link.click();
          }}
        />
      ) : null}
    </>
  );
}

function Preview({
  spaceId,
  path,
  mayWrite,
  onSaved,
}: {
  spaceId: string;
  path: string;
  mayWrite: boolean;
  onSaved: () => void;
}) {
  const kind = previewKind(path);
  // Pictures, videos and sounds stream from the file's own address, whatever their size; text is read here.
  const file = useTool("files.read", { path }, { space: spaceId, enabled: kind === null });
  const media = "max-h-[60vh] max-w-full self-start rounded-sm bg-well";
  if (kind === "image") return <ZoomableImage spaceId={spaceId} path={path} className={media} />;
  if (kind === "video")
    return (
      // biome-ignore lint/a11y/useMediaCaption: a person's own file, which has no captions to offer.
      <video controls preload="metadata" src={rawFileUrl(spaceId, path)} className={`${media} w-full`} />
    );
  if (kind === "audio")
    return (
      // biome-ignore lint/a11y/useMediaCaption: a person's own file, which has no captions to offer.
      <audio controls preload="metadata" src={rawFileUrl(spaceId, path)} className="w-full max-w-xl" />
    );
  if (kind === "pdf")
    return (
      <iframe
        title={`Preview ${baseName(path)}`}
        src={rawFileUrl(spaceId, path)}
        className="h-[65vh] w-full rounded-md bg-well"
      />
    );
  return (
    <Loaded
      query={file}
      label="Loading the file"
      skeleton={
        <div
          role="status"
          aria-busy="true"
          aria-label="Loading the file"
          className="skeleton h-48 rounded-md"
        />
      }
    >
      {(f) => <TextPreview spaceId={spaceId} path={path} file={f} mayWrite={mayWrite} onSaved={onSaved} />}
    </Loaded>
  );
}

function Offline({ spaceId, restarting }: { spaceId: string; restarting: boolean }) {
  return restarting ? (
    <EmptyState title="The space is restarting">Its files are back in a moment.</EmptyState>
  ) : (
    <EmptyState
      title="The space is stopped"
      action={
        <Link to={`/spaces/${spaceId}/jobs/new`} className={buttonLinkClass("neutral")}>
          Start a job
        </Link>
      }
    >
      Files live in the space's VM, which is stopped. Starting a job starts the space.
    </EmptyState>
  );
}

/** The space's files (screens.md §2): /work and /space, granted shared host folders, uploads and previews. */
export function FilesPage() {
  const space = useSpace();
  const api = useApi();
  const client = useQueryClient();
  const can = useCan(space);
  const [params, setParams] = useSearchParams();
  const folderParam = params.get("path");
  const openParam = params.get("open");
  const reference = openParam ?? folderParam;
  const location = useTool(
    "files.resolve",
    { path: reference ?? "" },
    {
      space: space.id,
      enabled: reference !== null,
      staleTime: 0,
    },
  );
  const resolved = location.data;
  const opened = resolved?.kind === "file" ? resolved.path : null;
  const path =
    resolved?.kind === "folder"
      ? resolved.path
      : opened
        ? openParam && folderParam
          ? folderParam
          : parentOf(opened)
        : (folderParam ?? (space.kind === "super" ? "~" : "/work"));
  // A phone gets a compact layout: icon actions, a breadcrumb row (typing a path is one tap away), two-line rows.
  const phone = usePhoneComposer();
  const [view, setView] = useViewMode("files", phone ? "list" : "grid");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    setSelected(null);
    setFilter("");
  }, [path]);
  const list = useTool(
    "files.list",
    { path },
    {
      space: space.id,
      enabled: reference === null || resolved?.kind === "folder" || resolved?.kind === "file",
    },
  );
  useEffect(() => {
    if (path === "~" && list.data?.path && list.data.path !== "~")
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.set("path", list.data.path);
          return next;
        },
        { replace: true },
      );
  }, [path, list.data?.path, setParams]);
  const write = useToolMutation("files.write", { space: space.id });
  const transferWrite = useToolMutation("files.transfer", { space: space.id });
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const nextTransfer = useRef(0);
  const [removing, setRemoving] = useState<string | null>(null);
  /** The folder a drag from the desktop would land in, while one is over the listing. */
  const [dropDir, setDropDir] = useState<string | null>(null);
  const [transfer, setTransfer] = useState<{ from: string; mode: "copy" | "move" | "rename" } | null>(null);
  const [destination, setDestination] = useState("");
  const [create, setCreate] = useState<"file" | "folder" | null>(null);
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState<Error | null>(null);
  const [creating, setCreating] = useState(false);

  const go = (next: string) => setParams({ path: next.trim() || "/" });
  /** A typed path is tried first, so one that fails says why and leaves the current listing alone. */
  const goChecked = async (next: string) => {
    const target = next.trim() || "/";
    await api.callTool("files.list", { path: target }, { space: space.id });
    go(target);
  };
  const historyPath = path === "~" ? list.data?.path : path;
  const history = useFolderHistory(
    reference === null || opened || resolved?.kind === "folder" ? historyPath : undefined,
    go,
  );
  const startTransfer = (from: string, mode: "copy" | "move" | "rename") => {
    setTransfer({ from, mode });
    const name = baseName(from);
    const dot = name.lastIndexOf(".");
    const copyName = dot > 0 ? `${name.slice(0, dot)} copy${name.slice(dot)}` : `${name} copy`;
    setDestination(
      mode === "move" ? "" : `${parentOf(from)}/${mode === "copy" ? copyName : name}`.replace("//", "/"),
    );
    transferWrite.reset();
  };
  const finishTransfer = () => {
    if (!transfer) return;
    transferWrite.mutate(
      { from: transfer.from, to: destination.trim(), operation: transfer.mode === "copy" ? "copy" : "move" },
      {
        onSuccess: () => {
          if (opened === transfer.from && transfer.mode !== "copy") setParams({ path });
          setTransfer(null);
          refresh();
        },
      },
    );
  };
  const createEntry = async () => {
    const name = newName.trim();
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
      setCreateError(new Error("Choose one name without slashes."));
      return;
    }
    const target = `${path.replace(/\/$/, "")}/${name}`;
    setCreating(true);
    setCreateError(null);
    try {
      if (create === "folder") await api.callTool("files.mkdir", { path: target }, { space: space.id });
      else
        await api.callTool("files.write", { path: target, content: "", ifAbsent: true }, { space: space.id });
      setCreate(null);
      setNewName("");
      refresh();
      if (create === "file") setParams({ path, open: target });
    } catch (e) {
      setCreateError(e instanceof Error ? e : new Error("Could not create that item."));
    } finally {
      setCreating(false);
    }
  };
  /** The browser saves it from the file's own address: any size, nothing held in the page. */
  const download = (file: string) => {
    const link = document.createElement("a");
    link.href = rawFileUrl(space.id, file, { download: true });
    link.download = baseName(file);
    link.click();
  };
  const refresh = () => {
    void client.invalidateQueries({ queryKey: toolKey("files.list", space.id) });
    void client.invalidateQueries({ queryKey: toolKey("files.read", space.id) });
    void client.invalidateQueries({ queryKey: toolKey("files.resolve", space.id) });
  };

  const upload = async (files: File[], dir = path) => {
    if (!files.length) return;
    const base = dir.replace(/\/$/, "");
    const batch: Transfer[] = files.map((f) => ({
      id: nextTransfer.current++,
      name: f.name,
      dir,
      state: "waiting",
    }));
    const patch = (id: number, change: Partial<Transfer>) =>
      setTransfers((all) => all.map((t) => (t.id === id ? { ...t, ...change } : t)));
    setTransfers((all) => [...all, ...batch]);
    for (const [i, f] of files.entries()) {
      const id = (batch[i] as Transfer).id;
      if (f.size > FILE_WRITE_MAX_BYTES) {
        patch(id, {
          state: "error",
          message: `It is ${formatBytes(f.size)}. Files can be up to 1 GB.`,
        });
        continue;
      }
      const controller = new AbortController();
      patch(id, { state: "uploading", cancel: () => controller.abort() });
      try {
        await uploadFile(
          (input, signal) => api.callTool("files.write", input, { space: space.id, signal }),
          `${base}/${f.name}`,
          f,
          {
            ifAbsent: true,
            signal: controller.signal,
            onProgress: (progress) => patch(id, { progress }),
          },
        );
        patch(id, { state: "done" });
      } catch (e) {
        patch(id, {
          state: "error",
          message:
            e instanceof ApiError && e.code === "conflict"
              ? `A file named ${f.name} is already in ${dir}. Nothing was replaced.`
              : e instanceof Error
                ? e.message
                : "The upload didn't finish.",
        });
      }
    }
    refresh();
  };
  const uploading = transfers.some((t) => t.state === "waiting" || t.state === "uploading");

  const mayWrite = can("files.write");
  const mayWriteHere =
    mayWrite &&
    (reference === null || resolved?.kind === "folder" || opened !== null) &&
    writablePath(space.kind, path);
  const offline =
    list.error instanceof ApiError && ["space_offline", "vm_restarting"].includes(list.error.code);
  const trail = [{ label: "/", path: "/" }, ...crumbs(path)];
  const entries = useMemo<BrowserEntry[]>(
    () =>
      (list.data?.entries ?? []).map((e) => ({
        name: e.name,
        path: e.path,
        kind: e.kind,
        size: e.size,
        modifiedAt: e.modifiedAt,
      })),
    [list.data],
  );
  const open = (e: BrowserEntry) => (e.kind === "dir" ? go(e.path) : setParams({ path, open: e.path }));
  const menuFor = (e: BrowserEntry) => [
    {
      kind: "action" as const,
      id: "open",
      label: "Open",
      icon: e.kind === "dir" ? FolderIcon : DocumentIcon,
      onSelect: () => open(e),
    },
    e.kind === "file" && {
      kind: "action" as const,
      id: "download",
      label: "Download",
      icon: ArrowDownTrayIcon,
      onSelect: () => download(e.path),
    },
    mayWrite &&
      writablePath(space.kind, e.path) && {
        kind: "action" as const,
        id: "rename-file",
        label: "Rename",
        icon: PencilSquareIcon,
        onSelect: () => startTransfer(e.path, "rename"),
      },
    mayWrite &&
      writablePath(space.kind, e.path) && {
        kind: "action" as const,
        id: "move-file",
        label: "Move to…",
        icon: FolderIcon,
        onSelect: () => startTransfer(e.path, "move"),
      },
    mayWrite && {
      kind: "action" as const,
      id: "copy-file",
      label: "Copy to…",
      icon: DocumentDuplicateIcon,
      onSelect: () => startTransfer(e.path, "copy"),
    },
    {
      kind: "action" as const,
      id: "copy",
      label: "Copy path",
      icon: ClipboardDocumentIcon,
      onSelect: () => void copyText(e.path, "Path"),
    },
    e.kind === "file" && mayWrite && writablePath(space.kind, e.path) && { kind: "separator" as const },
    e.kind === "file" &&
      mayWrite &&
      writablePath(space.kind, e.path) && {
        kind: "action" as const,
        id: "delete",
        label: "Delete",
        icon: TrashIcon,
        tone: "danger" as const,
        onSelect: () => setRemoving(e.path),
      },
  ];
  const canDrop = mayWriteHere && !offline;

  return (
    <Page
      title="Files"
      actions={
        mayWriteHere && !offline ? (
          <>
            <Button
              size="sm"
              title="New folder"
              onClick={() => {
                setCreate("folder");
                setNewName("");
                setCreateError(null);
              }}
            >
              <FolderPlusIcon aria-hidden="true" className="size-4" />
              <span className={phone ? "sr-only" : ""}>New folder</span>
            </Button>
            <Button
              size="sm"
              title="New text file"
              onClick={() => {
                setCreate("file");
                setNewName("");
                setCreateError(null);
              }}
            >
              <DocumentPlusIcon aria-hidden="true" className="size-4" />
              <span className={phone ? "sr-only" : ""}>New text file</span>
            </Button>
            <label
              title="Upload here"
              className={`${buttonLinkClass("neutral", "sm")} cursor-pointer focus-within:outline-2 focus-within:outline-[var(--color-splash)]`}
            >
              <ArrowUpTrayIcon aria-hidden="true" className="size-5" />
              <span className={phone ? "sr-only" : ""}>{uploading ? "Uploading" : "Upload here"}</span>
              <input
                type="file"
                multiple
                className="sr-only"
                disabled={uploading}
                onChange={(e) => {
                  void upload(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
            </label>
          </>
        ) : undefined
      }
    >
      {phone && opened ? null : (
        <FileToolbar
          path={path}
          trail={trail}
          onGo={goChecked}
          onJump={go}
          history={history}
          canUp={path !== "/"}
          onUp={() => go(parentOf(path))}
          onRefresh={refresh}
          view={view}
          onView={setView}
          filter={filter}
          onFilter={setFilter}
          phone={phone}
        />
      )}
      <UploadStatus
        transfers={transfers}
        onClear={() =>
          setTransfers((all) => all.filter((t) => t.state === "waiting" || t.state === "uploading"))
        }
      />

      {opened ? (
        <section aria-label="File preview" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => setParams({ path })}>
              <ArrowLeftIcon aria-hidden="true" className="size-4" />
              {baseName(path) || "Folder"}
            </Button>
            <h2 className="min-w-0 flex-1 truncate font-mono text-ui font-medium" title={opened}>
              {baseName(opened)}
            </h2>
            <a
              href={rawFileUrl(space.id, opened, { download: true })}
              download={baseName(opened)}
              className={buttonLinkClass("neutral", "sm")}
            >
              <ArrowDownTrayIcon aria-hidden="true" className="size-4" />
              <span className={phone ? "sr-only" : ""}>Download</span>
            </a>
            {mayWrite && writablePath(space.kind, opened) ? (
              <Button size="sm" variant="danger" title="Delete" onClick={() => setRemoving(opened)}>
                {phone ? <TrashIcon aria-hidden="true" className="size-4" /> : null}
                <span className={phone ? "sr-only" : ""}>Delete</span>
              </Button>
            ) : null}
          </div>
          <Preview
            key={opened}
            spaceId={space.id}
            path={opened}
            mayWrite={mayWrite && writablePath(space.kind, opened)}
            onSaved={refresh}
          />
        </section>
      ) : (
        <section
          aria-label="Folder"
          className="relative flex min-h-48 flex-col gap-2 rounded-md"
          onDragOver={
            canDrop
              ? (e) => {
                  if (!hasFiles(e)) return;
                  e.preventDefault();
                  setDropDir(path);
                }
              : undefined
          }
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropDir(null);
          }}
          onDrop={
            canDrop
              ? (e) => {
                  if (!e.dataTransfer.files.length) return;
                  e.preventDefault();
                  setDropDir(null);
                  void upload(Array.from(e.dataTransfer.files));
                }
              : undefined
          }
        >
          {dropDir !== null ? (
            <>
              <div
                aria-hidden="true"
                className={`pointer-events-none absolute inset-0 z-10 rounded-md bg-[color-mix(in_oklab,var(--color-splash)_8%,transparent)] ${dropDir === path ? "outline-2 outline-dashed outline-[var(--color-splash)] -outline-offset-2" : ""}`}
              />
              <p
                role="status"
                className="pointer-events-none absolute inset-x-0 top-2 z-20 mx-auto w-fit max-w-full truncate rounded-full bg-sheet px-4 py-1 text-ui shadow-float"
              >
                Drop to upload to {dropDir}
              </p>
            </>
          ) : null}
          {location.error && ["space_offline", "vm_restarting"].includes(location.error.code) ? (
            <Offline spaceId={space.id} restarting={location.error.code === "vm_restarting"} />
          ) : location.isError ? (
            <ErrorBlock error={location.error} onRetry={() => void location.refetch()} />
          ) : resolved?.kind === "missing" ? (
            <EmptyState
              title="This folder no longer exists"
              action={
                resolved.parent ? (
                  <Link
                    to={{ search: new URLSearchParams({ path: resolved.parent }).toString() }}
                    className={buttonLinkClass("neutral")}
                  >
                    Open {resolved.parent}
                  </Link>
                ) : undefined
              }
            >
              {resolved.path}
            </EmptyState>
          ) : offline ? (
            <Offline spaceId={space.id} restarting={(list.error as ApiError).code === "vm_restarting"} />
          ) : list.isPending ? (
            <RowsSkeleton label="Loading files" rows={5} />
          ) : list.isError ? (
            <ErrorBlock error={list.error} onRetry={() => void list.refetch()} />
          ) : entries.length === 0 ? (
            <EmptyState title="This folder is empty">
              {mayWriteHere ? "Upload a file or create a folder here." : "Nothing has been put here yet."}
            </EmptyState>
          ) : (
            <EntryView
              label="Files"
              entries={entries}
              filter={filter}
              view={view}
              phone={phone}
              selected={selected}
              onSelect={setSelected}
              onOpen={open}
              onUp={path === "/" ? undefined : () => go(parentOf(path))}
              menu={menuFor}
              thumbnail={(e) =>
                e.kind === "file" && previewKind(e.name) === "image" && (e.size ?? 0) <= THUMBNAIL_MAX_BYTES
                  ? rawFileUrl(space.id, e.path)
                  : undefined
              }
              drop={
                canDrop
                  ? {
                      target: dropDir,
                      onTarget: setDropDir,
                      onFiles: (files, dir) => {
                        setDropDir(null);
                        void upload(files, dir);
                      },
                    }
                  : undefined
              }
            />
          )}
          {space.kind === "regular" && path.startsWith("/mnt/") && !offline ? (
            <p className="text-micro text-ink-subtle">
              Shared folders go through the host, so they are slower than the space's own disk.
              {can("spaces.update") ? (
                <>
                  {" "}
                  <Link className="underline" to={`/spaces/${space.id}/settings/folders`}>
                    Manage shared folders
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
        </section>
      )}

      <ConfirmDialog
        open={transfer !== null}
        onOpenChange={(open) => !open && setTransfer(null)}
        title={
          transfer?.mode === "copy"
            ? "Copy file or folder"
            : transfer?.mode === "rename"
              ? "Rename file or folder"
              : "Move file or folder"
        }
        confirmLabel={transfer?.mode === "copy" ? "Copy" : transfer?.mode === "rename" ? "Rename" : "Move"}
        pending={transferWrite.isPending}
        error={transferWrite.error}
        onConfirm={finishTransfer}
      >
        <p className="break-all font-mono text-ui">From: {transfer?.from}</p>
        <label className="flex flex-col gap-2 text-ui font-medium">
          Destination path
          <input
            aria-label="Destination path"
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
            className="h-10 w-full rounded-sm bg-well px-3 font-mono text-ui focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50"
          />
        </label>
        <p className="text-micro">
          The destination folder must exist. An existing file or folder will not be replaced.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={create !== null}
        onOpenChange={(open) => !open && setCreate(null)}
        title={create === "folder" ? "New folder" : "New text file"}
        confirmLabel="Create"
        pending={creating}
        error={createError}
        onConfirm={() => void createEntry()}
      >
        <label className="flex flex-col gap-2 text-ui font-medium">
          Name
          <input
            aria-label="New name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="h-10 w-full rounded-sm bg-well px-3 text-ui focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50"
          />
        </label>
      </ConfirmDialog>

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title="Delete this file?"
        confirmLabel="Delete"
        danger
        pending={write.isPending}
        error={write.error}
        onConfirm={() =>
          removing &&
          write.mutate(
            { path: removing, delete: true },
            {
              onSuccess: () => {
                if (removing === opened) setParams({ path });
                setRemoving(null);
                refresh();
              },
            },
          )
        }
      >
        <p className="font-mono text-ui">{removing}</p>
        <p>The file is removed from the space. This can't be undone from here.</p>
      </ConfirmDialog>
    </Page>
  );
}
