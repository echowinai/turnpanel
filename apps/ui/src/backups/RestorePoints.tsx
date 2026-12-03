import {
  ArrowDownTrayIcon,
  ArrowLeftIcon,
  ArrowUturnLeftIcon,
  CheckBadgeIcon,
  DocumentIcon,
  FolderIcon,
  MapPinIcon,
} from "@heroicons/react/24/outline";
import { type UseQueryResult, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApiError } from "@turnpanel/api";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { useApi } from "../api/hooks";
import { usePhoneComposer } from "../composer/Region";
import { Button } from "../design/button";
import { EntryView } from "../design/file-browser/EntryView";
import { type BrowserEntry, useFolderHistory, useViewMode } from "../design/file-browser/model";
import { FileToolbar } from "../design/file-browser/Toolbar";
import { formatBytes, pluralise } from "../design/format";
import { Chip, EmptyState, ErrorBlock, Group, Loaded, Outcome, RowsSkeleton, Select } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { previewableKind, TEXT_PREVIEW_BYTES } from "../files/raw";
import { backupsKey, callBackups, refreshBackups, useBackups, useBackupsMutation } from "./api";
import { baseName, clock, groupByDay, joinPath, parentOf, spacesWords } from "./format";
import { pointWhen, RestoreFilesDialog, RestoreProgress, RestoreSpaceDialog } from "./Restore";
import { type BackupOutput, type RestorePoint, type SnapshotSpace, snapshotDownloadUrl } from "./types";

/**
 * Restore points (sections 7 and 8): a timeline grouped by day, one restore point's spaces, and a space's files as
 * the Files page shows them, with preview, Download and Restore. Where the person is lives in the address
 * (`?point=<id>&in=<spaceId>&path=<folder>&open=<file>`, and `restore=<id>` while a restore runs), so Back works.
 *
 * `spaceId` scopes it to one space (a space's Settings > Placement and backups): the timeline lists only the restore
 * points that hold it, and opening one goes straight to its files.
 */
export function RestorePoints({
  spaceId,
  orgAdmin,
}: {
  spaceId?: string;
  /** Pinning and Replace this space are for organization admins (section 10). */
  orgAdmin: boolean;
}) {
  const [params, setParams] = useSearchParams();
  const pointId = params.get("point");
  const inSpace = spaceId ?? params.get("in");
  const restoreId = params.get("restore");
  const snapshots = useBackups("backups.snapshots.list", spaceId ? { spaceId } : {});
  const point = snapshots.data?.items.find((p) => p.id === pointId);
  const go = (next: Record<string, string | null>) =>
    setParams((current) => {
      const out = new URLSearchParams(current);
      for (const [k, v] of Object.entries(next)) {
        if (v === null) out.delete(k);
        else out.set(k, v);
      }
      return out;
    });
  const startRestore = (id: string) => go({ restore: id });

  let body: ReactNode;
  if (!pointId)
    body = <Timeline query={snapshots} scoped={Boolean(spaceId)} onOpen={(id) => go({ point: id })} />;
  else if (snapshots.isPending) body = <RowsSkeleton label="Loading the restore point" rows={3} />;
  else if (snapshots.isError)
    body = <ErrorBlock error={snapshots.error} onRetry={() => void snapshots.refetch()} />;
  else if (!point)
    body = (
      <EmptyState
        title="This restore point is gone"
        action={
          <Button onClick={() => go({ point: null, in: null, path: null, open: null })}>
            All restore points
          </Button>
        }
      >
        Retention may have removed it. Choose another one.
      </EmptyState>
    );
  else if (!inSpace)
    body = (
      <PointView
        point={point}
        orgAdmin={orgAdmin}
        onBack={() => go({ point: null })}
        onOpenSpace={(id) => go({ in: id, path: null, open: null })}
      />
    );
  else {
    const space = point.spaces.find((s) => s.id === inSpace);
    body = space ? (
      <SpaceFiles
        key={`${point.id}:${space.id}`}
        point={point}
        space={space}
        canReplace={orgAdmin}
        backLabel={spaceId ? "All restore points" : pointWhen(point.at)}
        onBack={() =>
          go(spaceId ? { point: null, path: null, open: null } : { in: null, path: null, open: null })
        }
        onRestoreStarted={startRestore}
      />
    ) : (
      <EmptyState title="That space isn't in this restore point" />
    );
  }

  return (
    <Group
      title="Restore points"
      note={
        spaceId
          ? "This space as each backup saved it. Open one to look through its files and bring them back."
          : "Every backup is a restore point that holds every space. Open one to look through it and bring things back."
      }
    >
      {restoreId ? <RestoreProgress restoreId={restoreId} onDismiss={() => go({ restore: null })} /> : null}
      {body}
    </Group>
  );
}

function Timeline({
  query,
  scoped,
  onOpen,
}: {
  query: UseQueryResult<BackupOutput<"backups.snapshots.list">, ApiError>;
  scoped: boolean;
  onOpen: (id: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const items = query.data?.items ?? [];
  const spaces = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of items) for (const s of p.spaces) if (!seen.has(s.id)) seen.set(s.id, s.name);
    return [...seen]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [items]);
  const targets = new Set(items.map((p) => p.targetId)).size;
  const shown = filter ? items.filter((p) => p.spaces.some((s) => s.id === filter)) : items;
  return (
    <div className="flex flex-col gap-4">
      {scoped || spaces.length < 2 ? null : (
        <Select
          label="Filter by space"
          size="sm"
          width="w-56"
          value={filter}
          onValueChange={setFilter}
          options={[{ value: "", label: "All spaces" }, ...spaces]}
        />
      )}
      <Loaded
        query={query}
        label="Loading restore points"
        isEmpty={(d) => d.items.length === 0}
        empty={
          <EmptyState title="No restore points yet">
            {scoped
              ? "This space shows up here after its first backup."
              : "They appear here after the first backup. Back up now to make one."}
          </EmptyState>
        }
      >
        {() => (
          <div className="flex flex-col gap-6">
            {groupByDay(shown).map((day) => (
              <section key={day.key} aria-label={day.label} className="flex flex-col gap-1">
                <h3 className="px-3 text-ui font-semibold text-ink-subtle">{day.label}</h3>
                <ul className="flex flex-col">
                  {day.items.map((p) => (
                    <PointRow key={p.id} point={p} withTarget={targets > 1} onOpen={() => onOpen(p.id)} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </Loaded>
    </div>
  );
}

function PointMarks({ point }: { point: RestorePoint }) {
  return (
    <>
      {point.status === "partial" ? <Chip tone="warning">Partial</Chip> : null}
      {point.status === "failed" ? <Chip tone="danger">Failed</Chip> : null}
      {point.pinned ? (
        <span className="inline-flex items-center gap-1 text-micro text-ink-muted">
          <MapPinIcon aria-hidden="true" className="size-4" />
          Pinned
        </span>
      ) : null}
      {point.verifiedAt ? (
        <span
          className="inline-flex items-center gap-1 text-micro text-accent-deep"
          title="Its databases were restored and checked"
        >
          <CheckBadgeIcon aria-hidden="true" className="size-4" />
          Verified
        </span>
      ) : null}
    </>
  );
}

function PointRow({
  point,
  withTarget,
  onOpen,
}: {
  point: RestorePoint;
  withTarget: boolean;
  onOpen: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Restore point of ${pointWhen(point.at)}`}
        className="flex min-h-12 w-full items-center gap-3 rounded-sm px-3 py-1.5 text-left hover:bg-wash focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 coarse:min-h-14"
      >
        <time dateTime={point.at} className="w-12 shrink-0 font-mono text-ui text-ink">
          {clock(point.at)}
        </time>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui font-medium text-ink">{spacesWords(point.spaces)}</span>
          <span className="truncate font-mono text-micro text-ink-subtle">
            {formatBytes(point.bytesTotal)} · {formatBytes(point.bytesAdded)} new
            {withTarget ? ` · ${point.targetName}` : ""}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-3">
          <PointMarks point={point} />
        </span>
      </button>
    </li>
  );
}

function BackLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button size="sm" variant="ghost" className="self-start" onClick={onClick}>
      <ArrowLeftIcon aria-hidden="true" className="size-4" />
      {label}
    </Button>
  );
}

function PointView({
  point,
  orgAdmin,
  onBack,
  onOpenSpace,
}: {
  point: RestorePoint;
  orgAdmin: boolean;
  onBack: () => void;
  onOpenSpace: (id: string) => void;
}) {
  const client = useQueryClient();
  const pin = useBackupsMutation("backups.snapshot.pin", { onSuccess: () => refreshBackups(client) });
  return (
    <div className="flex flex-col gap-4">
      <BackLink label="All restore points" onClick={onBack} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="font-display text-h3 font-semibold">{pointWhen(point.at)}</h3>
          <p className="flex flex-wrap items-center gap-3 font-mono text-micro text-ink-subtle">
            <span>{formatBytes(point.bytesTotal)}</span>
            <span>{point.targetName}</span>
            <PointMarks point={point} />
          </p>
        </div>
        {orgAdmin ? (
          <Button
            size="sm"
            variant="neutral"
            disabled={pin.isPending}
            title="A pinned restore point is kept whatever the plan says."
            onClick={() => pin.mutate({ snapshotId: point.id, pinned: !point.pinned })}
          >
            <MapPinIcon aria-hidden="true" className="size-4" />
            {point.pinned ? "Unpin" : "Pin"}
          </Button>
        ) : null}
      </div>
      {point.status === "partial" ? (
        <p className="text-ui text-ink-muted">
          Some spaces couldn't be backed up in this run, so they aren't in it.
        </p>
      ) : null}
      <Outcome error={pin.error} />
      <ul aria-label="Spaces in this restore point" className="flex flex-col">
        {point.spaces.map((s) => (
          <li key={s.id}>
            <button
              type="button"
              onClick={() => onOpenSpace(s.id)}
              className="flex min-h-12 w-full items-center gap-3 rounded-sm px-3 py-1.5 text-left hover:bg-wash focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 coarse:min-h-14"
            >
              <SpaceMark space={s} />
              <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{s.name}</span>
              <span className="shrink-0 font-mono text-micro text-ink-subtle">{formatBytes(s.bytes)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SpaceMark({ space }: { space: Pick<SnapshotSpace, "icon" | "name"> }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-8 shrink-0 items-center justify-center rounded-sm bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-ui font-semibold text-splash-ink"
    >
      {space.icon ?? space.name.slice(0, 1)}
    </span>
  );
}

/** One space's files in a restore point, as the Files page shows a folder (section 8). */
function SpaceFiles({
  point,
  space,
  canReplace,
  backLabel,
  onBack,
  onRestoreStarted,
}: {
  point: RestorePoint;
  space: SnapshotSpace;
  canReplace: boolean;
  backLabel: string;
  onBack: () => void;
  onRestoreStarted: (restoreId: string) => void;
}) {
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const apiClient = useApi();
  const path = params.get("path") ?? "/";
  const opened = params.get("open");
  const phone = usePhoneComposer();
  const [view, setView] = useViewMode("backups", "list");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [restoring, setRestoring] = useState<string[] | null>(null);
  const [restoringSpace, setRestoringSpace] = useState(false);
  useEffect(() => {
    setSelected(null);
    setFilter("");
  }, [path]);
  const go = (next: string, open?: string) =>
    setParams((current) => {
      const out = new URLSearchParams(current);
      out.set("path", next.trim() || "/");
      if (open) out.set("open", open);
      else out.delete("open");
      return out;
    });
  const browse = useBackups("backups.snapshot.browse", { snapshotId: point.id, spaceId: space.id, path });
  const history = useFolderHistory(path, (p) => go(p));
  const entries = useMemo<BrowserEntry[]>(
    () =>
      (browse.data?.entries ?? []).map((e) => ({
        name: e.name,
        path: joinPath(path, e.name),
        kind: e.type,
        size: e.size,
        // Empty where the restore point doesn't say (a VM's disk image).
        modifiedAt: e.mtime || null,
      })),
    [browse.data, path],
  );
  const url = (p: string, inline = false) => snapshotDownloadUrl(point.id, space.id, p, { inline });
  const download = (p: string, folder: boolean) => {
    const link = document.createElement("a");
    link.href = url(p);
    // A folder's name is the server's: a zip, or a tar from a VM's disk image.
    link.download = folder ? "" : baseName(p);
    link.click();
  };
  const open = (e: BrowserEntry) => (e.kind === "dir" ? go(e.path) : go(path, e.path));
  const pick = (e: BrowserEntry, on: boolean) =>
    setPicked((current) => {
      const out = new Set(current);
      if (on) out.add(e.path);
      else out.delete(e.path);
      return out;
    });
  const menuFor = (e: BrowserEntry) => [
    {
      kind: "action" as const,
      id: "open",
      label: e.kind === "dir" ? "Open" : "Preview",
      icon: e.kind === "dir" ? FolderIcon : DocumentIcon,
      onSelect: () => open(e),
    },
    {
      kind: "action" as const,
      id: "download",
      label: e.kind === "dir" ? "Download as zip" : "Download",
      icon: ArrowDownTrayIcon,
      onSelect: () => download(e.path, e.kind === "dir"),
    },
    {
      kind: "action" as const,
      id: "restore",
      label: "Restore",
      icon: ArrowUturnLeftIcon,
      onSelect: () => setRestoring([e.path]),
    },
  ];
  const trail = [
    { label: "/", path: "/" },
    ...path
      .split("/")
      .filter(Boolean)
      .map((label, i, parts) => ({ label, path: `/${parts.slice(0, i + 1).join("/")}` })),
  ];
  const goChecked = async (next: string) => {
    const target = next.trim() || "/";
    await client.fetchQuery({
      queryKey: backupsKey("backups.snapshot.browse", {
        snapshotId: point.id,
        spaceId: space.id,
        path: target,
      }),
      queryFn: () =>
        callBackups(apiClient, "backups.snapshot.browse", {
          snapshotId: point.id,
          spaceId: space.id,
          path: target,
        }),
    });
    go(target);
  };

  return (
    <div className="flex flex-col gap-4">
      <BackLink label={backLabel} onClick={onBack} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <SpaceMark space={space} />
          <div className="flex min-w-0 flex-col">
            <h3 className="truncate font-display text-h3 font-semibold">{space.name}</h3>
            <p className="font-mono text-micro text-ink-subtle">
              {pointWhen(point.at)} · {formatBytes(space.bytes)}
            </p>
          </div>
        </div>
        <Button variant="tonal" onClick={() => setRestoringSpace(true)}>
          <ArrowUturnLeftIcon aria-hidden="true" className="size-4" />
          Restore this space
        </Button>
      </div>

      {phone && opened ? null : (
        <FileToolbar
          path={path}
          trail={trail}
          onGo={goChecked}
          onJump={(p) => go(p)}
          pathLabel="Path in the restore point"
          history={history}
          canUp={path !== "/"}
          onUp={() => go(parentOf(path))}
          onRefresh={() => void browse.refetch()}
          view={view}
          onView={setView}
          filter={filter}
          onFilter={setFilter}
          phone={phone}
        />
      )}

      {opened ? (
        <Preview
          name={baseName(opened)}
          src={url(opened, true)}
          downloadHref={url(opened)}
          onBack={() => go(path)}
          backLabel={baseName(path) || space.name}
          onRestore={() => setRestoring([opened])}
        />
      ) : (
        <section aria-label="Folder in the restore point" className="flex min-h-48 flex-col gap-2">
          {/* Reserved row: what is chosen and what can be done with it, or how to choose. */}
          <div className="flex min-h-10 flex-wrap items-center justify-between gap-2">
            {picked.size > 0 ? (
              <>
                <span className="text-ui text-ink" aria-live="polite">
                  {pluralise(picked.size, "item")} chosen
                </span>
                <span className="flex gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())}>
                    Clear
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => setRestoring([...picked])}>
                    Restore {pluralise(picked.size, "item")}
                  </Button>
                </span>
              </>
            ) : (
              <>
                <span className="text-micro text-ink-subtle">
                  Tick files or folders to restore them, or open a file to preview it.
                </span>
                {path !== "/" ? (
                  <Button size="sm" variant="ghost" onClick={() => download(path, true)}>
                    <ArrowDownTrayIcon aria-hidden="true" className="size-4" />
                    Download this folder
                  </Button>
                ) : null}
              </>
            )}
          </div>
          {browse.isPending ? (
            <RowsSkeleton label="Loading files" rows={5} />
          ) : browse.isError ? (
            <ErrorBlock error={browse.error} onRetry={() => void browse.refetch()} />
          ) : entries.length === 0 ? (
            <EmptyState title="This folder was empty">Nothing was in it when this backup ran.</EmptyState>
          ) : (
            <EntryView
              label="Files in the restore point"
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
                e.kind === "file" && previewableKind(e.name) === "image" && (e.size ?? 0) <= 5_000_000
                  ? url(e.path, true)
                  : undefined
              }
              pick={{ picked, onPick: pick }}
            />
          )}
        </section>
      )}

      <RestoreFilesDialog
        open={restoring !== null}
        onOpenChange={(o) => !o && setRestoring(null)}
        point={point}
        space={space}
        paths={restoring ?? []}
        onStarted={(id) => {
          setPicked(new Set());
          onRestoreStarted(id);
        }}
      />
      <RestoreSpaceDialog
        open={restoringSpace}
        onOpenChange={setRestoringSpace}
        point={point}
        space={space}
        canReplace={canReplace}
        onStarted={onRestoreStarted}
      />
    </div>
  );
}

/** Text, pictures, PDFs, video and sound preview from the download route with `inline=1` (section 7.1). */
function Preview({
  name,
  src,
  downloadHref,
  onBack,
  backLabel,
  onRestore,
}: {
  name: string;
  src: string;
  downloadHref: string;
  onBack: () => void;
  backLabel: string;
  onRestore: () => void;
}) {
  const kind = previewableKind(name);
  const media = "max-h-[60vh] max-w-full self-start rounded-sm bg-well";
  return (
    <section aria-label="File preview" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden="true" className="size-4" />
          {backLabel}
        </Button>
        <h4 className="min-w-0 flex-1 truncate font-mono text-ui font-medium" title={name}>
          {name}
        </h4>
        <a href={downloadHref} download={name} className={buttonLinkClass("neutral", "sm")}>
          <ArrowDownTrayIcon aria-hidden="true" className="size-4" />
          Download
        </a>
        <Button size="sm" variant="tonal" onClick={onRestore}>
          <ArrowUturnLeftIcon aria-hidden="true" className="size-4" />
          Restore
        </Button>
      </div>
      {kind === "image" ? (
        <img alt={name} src={src} className={media} />
      ) : kind === "pdf" ? (
        <iframe title={`Preview ${name}`} src={src} className="h-[65vh] w-full rounded-md bg-well" />
      ) : kind === "video" ? (
        // biome-ignore lint/a11y/useMediaCaption: a person's own file, which has no captions to offer.
        <video controls preload="metadata" src={src} className={`${media} w-full`} />
      ) : kind === "audio" ? (
        // biome-ignore lint/a11y/useMediaCaption: a person's own file, which has no captions to offer.
        <audio controls preload="metadata" src={src} className="w-full max-w-xl" />
      ) : kind === "text" ? (
        <TextFile src={src} />
      ) : (
        <EmptyState title="No preview for this kind of file">
          Download it to open it on your computer.
        </EmptyState>
      )}
    </section>
  );
}

function TextFile({ src }: { src: string }) {
  const text = useQuery({
    queryKey: ["backups-preview", src],
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async ({ signal }) => {
      const res = await fetch(src, { credentials: "same-origin", signal });
      if (!res.ok)
        throw new Error("The file couldn't be read from the restore point. Try again, or download it.");
      const body = await res.text();
      return { body: body.slice(0, TEXT_PREVIEW_BYTES), cut: body.length > TEXT_PREVIEW_BYTES };
    },
  });
  if (text.isPending)
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="Loading the file"
        className="skeleton h-48 rounded-md"
      />
    );
  if (text.isError) return <ErrorBlock error={text.error} onRetry={() => void text.refetch()} />;
  return (
    <div className="flex flex-col gap-2">
      <pre className="max-h-[65vh] overflow-auto whitespace-pre-wrap rounded-md bg-well px-4 py-3 font-mono text-ui text-ink [overflow-wrap:anywhere]">
        {text.data.body}
      </pre>
      {text.data.cut ? (
        <p className="text-micro text-ink-subtle">
          Only the start of the file is shown. Download it to see all of it.
        </p>
      ) : null}
    </div>
  );
}
