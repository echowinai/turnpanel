import { FolderOpenIcon } from "@heroicons/react/24/outline";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePhoneComposer } from "../composer/Region";
import { Button } from "./button";
import { Check } from "./controls";
import { EntryView } from "./file-browser/EntryView";
import { type BrowserEntry, useFolderHistory, useViewMode } from "./file-browser/model";
import { FileToolbar } from "./file-browser/Toolbar";
import { Chip, FormDialog } from "./kit";

/** One directory as the browser shows it. Both data sources (the host, a space) are mapped to this. */
export interface FolderListing {
  path: string;
  /** The folder above, or null when this is the top (the root of a share, or of the file system). */
  parent: string | null;
  /** Quick places shown as chips above the path. */
  roots: { label: string; path: string }[];
  entries: {
    name: string;
    path: string;
    /** False when this folder can be opened but not chosen. */
    choosable?: boolean;
    /** What choosing this folder would expose, shown as a warning. */
    warning?: string;
  }[];
  /** False when the listed folder can be browsed but not chosen. */
  choosable?: boolean;
  /** Why it can't be chosen, as a clause ("it is the root of the file system"). */
  notChoosable?: string;
  /** What choosing it would expose, shown as a warning (the folder can still be chosen). */
  warning?: string;
  truncated?: boolean;
}

const isWindowsPath = (value: string) => /^[A-Za-z]:[\\/]/.test(value);

/** The folder above a path the server named, or undefined at the top. */
function upFrom(path: string): string | undefined {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut < 0) return undefined;
  const up = trimmed.slice(0, cut);
  if (isWindowsPath(`${up}\\`) && up.length === 2) return `${up}\\`;
  return up || "/";
}

/**
 * Clickable breadcrumb segments for an absolute path, built by splitting the path the server already resolved.
 * Handles POSIX and Windows separators, since the host running TurnPanel (not the browser) decides which applies.
 * With `floor` the first crumb is that folder (a share's root) and nothing above it is offered.
 */
export function pathSegments(fullPath: string, floor?: string): { label: string; path: string }[] {
  if (floor && (fullPath === floor || fullPath.startsWith(`${floor.replace(/\/$/, "")}/`))) {
    const crumbs = [{ label: floor, path: floor }];
    let acc = floor.replace(/\/$/, "");
    for (const part of fullPath.slice(floor.length).split("/").filter(Boolean)) {
      acc += `/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }
  if (isWindowsPath(fullPath)) {
    const drive = `${fullPath.slice(0, 2)}\\`;
    const crumbs = [{ label: drive, path: drive }];
    let acc = drive;
    for (const part of fullPath.slice(drive.length).split(/[\\/]/).filter(Boolean)) {
      acc = acc.endsWith("\\") ? `${acc}${part}` : `${acc}\\${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }
  const crumbs = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of fullPath.split("/").filter(Boolean)) {
    acc += `/${part}`;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

/**
 * The visual folder browser (v1's HostFolderPicker) on the same toolbar, grid and list as the Files page, folders
 * only: quick places, Back, Forward, Up, a path that can be typed, and the sub-folders of the current folder. A
 * click selects a folder and a double click (or Enter) opens it; the button chooses the selected folder, or the
 * one you are in when none is selected. `load` fetches one directory (the first call gets `undefined`); a failure
 * is shown in words.
 */
export function FolderBrowser({
  open,
  onOpenChange,
  title,
  ...rest
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  load: (path: string | undefined, showHidden: boolean) => Promise<FolderListing>;
  onChoose: (path: string) => void;
  chooseLabel?: string;
  /** Where the first listing starts; the loader's own default when absent. */
  start?: string | undefined;
  /** Restricts the breadcrumb to start at this folder (browsing inside a share). */
  floor?: (path: string) => string | undefined;
  /** Offer "Show hidden folders". */
  hiddenToggle?: boolean;
  note?: ReactNode;
  /** Where to go when the very first folder can't be opened, so the browser is never left with nowhere to go. */
  fallback?: string;
}) {
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      wide
      // Escape in the path field cancels typing; it should not also close the dialog.
      onEscapeKeyDown={(e) => {
        if ((e.target as HTMLElement | null)?.closest("[data-path-input]")) e.preventDefault();
      }}
    >
      {/* Mounted only while open, so each opening starts again from the start folder. */}
      <Browsing onOpenChange={onOpenChange} {...rest} />
    </FormDialog>
  );
}

function Browsing({
  onOpenChange,
  load,
  onChoose,
  chooseLabel = "Choose this folder",
  start,
  floor,
  hiddenToggle,
  note,
  fallback,
}: {
  onOpenChange: (open: boolean) => void;
  load: (path: string | undefined, showHidden: boolean) => Promise<FolderListing>;
  onChoose: (path: string) => void;
  chooseLabel?: string;
  start?: string | undefined;
  floor?: ((path: string) => string | undefined) | undefined;
  hiddenToggle?: boolean | undefined;
  note?: ReactNode;
  fallback?: string | undefined;
}) {
  const phone = usePhoneComposer();
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  /** The folder last asked for, so a first load that failed can still go up from it. */
  const [asked, setAsked] = useState<string | undefined>(undefined);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [view, setView] = useViewMode("folder-picker", phone ? "list" : "grid");
  const request = useRef(0);

  const show = (result: FolderListing) => {
    setListing(result);
    setSelected(null);
    setFilter("");
  };
  const go = useCallback(
    (path: string | undefined, hidden: boolean) => {
      const mine = ++request.current;
      setLoading(true);
      setError(null);
      setAsked(path);
      load(path, hidden).then(
        (result) => {
          if (mine !== request.current) return;
          show(result);
          setLoading(false);
        },
        (e: unknown) => {
          if (mine !== request.current) return;
          setError(e instanceof Error ? e.message : String(e));
          setLoading(false);
        },
      );
    },
    [load],
  );
  /** A typed path: one that fails rejects, so the path bar says why and the current listing stays. */
  const goTyped = async (path: string) => {
    const mine = ++request.current;
    const result = await load(path, showHidden);
    if (mine !== request.current) return;
    setError(null);
    show(result);
  };

  useEffect(() => {
    go(start, false);
    // `go` changes with `load`; the browser should not jump back to the start when the parent re-renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start]);

  const history = useFolderHistory(listing?.path, (path) => go(path, showHidden));
  const entries = useMemo<BrowserEntry[]>(
    () =>
      (listing?.entries ?? []).map((e) => ({
        name: e.name,
        path: e.path,
        kind: "dir" as const,
        ...(e.choosable === undefined ? {} : { choosable: e.choosable }),
        ...(e.warning ? { warning: e.warning } : {}),
      })),
    [listing],
  );

  const crumbs = listing ? pathSegments(listing.path, floor?.(listing.path)) : [];
  const picked = entries.find((e) => e.path === selected);
  // What the button would choose: the selected folder, or the one being shown.
  const target = picked ?? listing;
  const targetChoosable = target ? (picked ? picked.choosable : listing?.choosable) !== false : false;
  const targetWarning = picked ? picked.warning : listing?.warning;
  const targetWhy = picked ? undefined : listing?.notChoosable;

  return (
    <>
      <div className="flex h-[min(30rem,64vh)] min-h-0 flex-col gap-3">
        {listing && listing.roots.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {listing.roots.map((r) => (
              <button
                key={r.path}
                type="button"
                onClick={() => go(r.path, showHidden)}
                className="rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/40"
              >
                <Chip>{r.label}</Chip>
              </button>
            ))}
          </div>
        ) : null}

        {listing ? (
          <FileToolbar
            path={listing.path}
            trail={crumbs}
            pathLabel="Folder path"
            onGo={goTyped}
            onJump={(path) => go(path, showHidden)}
            history={history}
            canUp={listing.parent != null}
            onUp={() => listing.parent != null && go(listing.parent, showHidden)}
            onRefresh={() => go(listing.path, showHidden)}
            view={view}
            onView={setView}
            filter={filter}
            onFilter={setFilter}
            phone={phone}
          />
        ) : null}

        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          {loading && !listing ? (
            <p className="px-3 py-6 text-center text-ui text-ink-muted">Loading</p>
          ) : null}
          {error ? (
            <p role="alert" className="px-3 py-3 text-ui text-error-ink">
              {error}
            </p>
          ) : null}
          {error && !listing ? (
            // Nothing was ever listed, so there is no toolbar or quick place yet: offer a way out.
            <div className="flex flex-wrap gap-2 px-3 pb-3">
              {asked && upFrom(asked) ? (
                <Button size="sm" variant="neutral" onClick={() => go(upFrom(asked), showHidden)}>
                  Go up a folder
                </Button>
              ) : null}
              {fallback ? (
                <Button size="sm" variant="neutral" onClick={() => go(fallback, showHidden)}>
                  Start from the top
                </Button>
              ) : null}
            </div>
          ) : null}
          {listing && listing.entries.length > 0 ? (
            <EntryView
              label="Folders"
              entries={entries}
              filter={filter}
              view={view}
              phone={phone}
              selected={selected}
              onSelect={setSelected}
              onOpen={(entry) => go(entry.path, showHidden)}
              onUp={listing.parent != null ? () => go(listing.parent as string, showHidden) : undefined}
            />
          ) : null}
          {listing && listing.entries.length === 0 && !loading && !error ? (
            <p className="px-3 py-6 text-center text-ui text-ink-muted">No subfolders here.</p>
          ) : null}
          {listing?.truncated ? (
            <p className="px-3 py-2 text-micro text-ink-subtle">
              Showing the first {listing.entries.length} folders.
            </p>
          ) : null}
        </div>

        {note ? <div className="text-micro text-ink-subtle">{note}</div> : null}
        {hiddenToggle ? (
          <Check
            label="Show hidden folders"
            checked={showHidden}
            onCheckedChange={(next) => {
              setShowHidden(next);
              go(listing?.path, next);
            }}
          />
        ) : null}
        {target && targetChoosable && targetWarning ? (
          <p className="rounded-sm bg-[color-mix(in_oklab,var(--color-warning)_14%,var(--color-sheet))] px-3 py-2 text-micro text-ink">
            {targetWarning}
          </p>
        ) : null}
        {target && !targetChoosable ? (
          <p className="text-micro text-ink-subtle">
            {targetWhy
              ? `This folder can't be chosen: ${targetWhy}. Open one inside it.`
              : "This folder can be opened but not chosen. Open one inside it."}
          </p>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 truncate font-mono text-micro text-ink-subtle" title={target?.path}>
          {target?.path ?? ""}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!target || !targetChoosable}
            onClick={() => target && onChoose(target.path)}
          >
            <FolderOpenIcon className="size-4" aria-hidden="true" />
            {chooseLabel}
          </Button>
        </div>
      </div>
    </>
  );
}
