import { ArrowUturnLeftIcon, FolderIcon, FolderOpenIcon } from "@heroicons/react/24/outline";
import { runsOnHost } from "@turnpanel/api";
import { useCallback, useState } from "react";
import { useApi } from "../api/hooks";
import { Button } from "../design/button";
import { FolderBrowser, type FolderListing } from "../design/FolderBrowser";
import { FormDialog } from "../design/kit";
import { HostFolderPicker } from "../settings/HostFolderPicker";
import { useSpace } from "../spaces/SpaceLayout";
import { COMPOSER_LABEL_AT_ROOMY, composerIconButton } from "./faces";
import { readRecentFolders, rememberFolder } from "./recent-folders";

/** Where a job starts when nobody chose: in a VM its /work, on the host (Computer, a local space) the space's work folder there. */
export const DEFAULT_FOLDER: FolderValue = { base: "/work", sub: "" };

/** Joins a base folder and a subfolder the person typed, keeping it inside the base. */
export function workdirFor(base: string, sub: string): string {
  const clean = sub
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
  return clean ? `${base.replace(/\/$/, "")}/${clean}` : base;
}

/** The folder's short name: its last segment, or the path itself for the root of a share. */
export const folderLabel = (path: string): string =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .at(-1) || path;

export interface FolderValue {
  base: string;
  sub: string;
}

/** Splits a chosen path into the share or /work it is inside and the subfolder below it. */
export function folderValueFor(path: string, roots: readonly string[]): FolderValue {
  const clean = path.replace(/\/+$/, "") || "/";
  const base = [...roots]
    .sort((x, y) => y.length - x.length)
    .find((r) => clean === r || clean.startsWith(`${r}/`));
  return base ? { base, sub: clean.slice(base.length).replace(/^\//, "") } : { base: clean, sub: "" };
}

const parentOf = (path: string): string => path.replace(/\/[^/]+$/, "") || "/";

/**
 * The visual folder browser over the space's own folders: /work and each shared host folder as quick places,
 * then its sub-folders (`files.list`). Choosing applies the folder it is showing.
 */
function SpaceFolderChooser({
  open,
  onOpenChange,
  value,
  mounts,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: FolderValue;
  mounts: readonly string[];
  onChange: (next: FolderValue) => void;
}) {
  const api = useApi();
  const space = useSpace();
  const roots = ["/work", ...mounts];
  const rootOf = (path: string) => roots.find((r) => path === r || path.startsWith(`${r}/`));
  const load = useCallback(
    async (path: string | undefined, showHidden: boolean): Promise<FolderListing> => {
      const at = path ?? workdirFor(value.base, value.sub);
      const listed = await api.callTool("files.list", { path: at }, { space: space.id });
      const root = rootOf(listed.path);
      return {
        path: listed.path,
        parent: !root || listed.path === root ? null : parentOf(listed.path),
        roots: roots.map((r) => ({ label: r === "/work" ? "Work" : folderLabel(r), path: r })),
        entries: listed.entries
          .filter((e) => e.kind === "dir" && (showHidden || !e.name.startsWith(".")))
          .map((e) => ({ name: e.name, path: e.path }))
          .sort((x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: "base" })),
      };
    },
    [api, space.id, value.base, value.sub, mounts],
  );
  return (
    <FolderBrowser
      open={open}
      onOpenChange={onOpenChange}
      title="Working folder"
      load={load}
      start={workdirFor(value.base, value.sub)}
      floor={rootOf}
      hiddenToggle
      chooseLabel="Use this folder"
      note="Jobs in this space work here and ask before reaching outside it."
      onChoose={(path) => {
        onChange(folderValueFor(path, roots));
        onOpenChange(false);
      }}
    />
  );
}

type ChooserProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: FolderValue;
  mounts: readonly string[];
  onChange: (next: FolderValue) => void;
};

/** Computer and local spaces work on the host, so they browse the host's folders; other spaces browse /work and shares. */
function FolderChooser({ onChange, ...rest }: ChooserProps) {
  const space = useSpace();
  const props = {
    ...rest,
    onChange: (next: FolderValue) => {
      rememberFolder(space.id, workdirFor(next.base, next.sub));
      onChange(next);
    },
  };
  if (runsOnHost(space)) {
    return (
      <HostFolderPicker
        open={props.open}
        onOpenChange={props.onOpenChange}
        title="Working folder"
        onChoose={(path) => props.onChange(folderValueFor(path, ["/work"]))}
      />
    );
  }
  return <SpaceFolderChooser {...props} />;
}

/**
 * The working folder as v1's FolderField shows it: the current folder as a well chip with its path under the
 * name, and Choose folder… beside it. Choosing opens a dialog with the base (the space's /work or a shared
 * host folder) and an optional subfolder inside it. `onChange` absent means the folder is fixed (a running job).
 */
export function FolderField({
  value,
  mounts,
  onChange,
  note,
}: {
  value: FolderValue;
  mounts: readonly string[];
  onChange?: ((next: FolderValue) => void) | undefined;
  /** The line under the field, saying what the folder applies to. */
  note?: string | undefined;
}) {
  const space = useSpace();
  const [open, setOpen] = useState(false);
  const path = workdirFor(value.base, value.sub);
  const recent = onChange
    ? readRecentFolders(space.id)
        .filter((p) => p !== path)
        .slice(0, 5)
    : [];
  const roots = ["/work", ...mounts];
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {/* One line, every piece the height of the small buttons beside it. */}
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex h-8 min-w-0 items-center gap-2 rounded-sm bg-well px-3 coarse:h-11">
          <FolderOpenIcon className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
          <span className="max-w-[10rem] shrink-0 truncate text-ui text-ink">{folderLabel(path)}</span>
          <span className="min-w-0 truncate font-mono text-micro text-ink-subtle" title={path}>
            {path}
          </span>
        </span>
        {onChange ? (
          <Button size="sm" variant="neutral" className="shrink-0" onClick={() => setOpen(true)}>
            Choose folder…
          </Button>
        ) : null}
        {onChange && path !== workdirFor(DEFAULT_FOLDER.base, DEFAULT_FOLDER.sub) ? (
          <Button size="sm" variant="ghost" className="shrink-0" onClick={() => onChange(DEFAULT_FOLDER)}>
            <ArrowUturnLeftIcon className="size-4" aria-hidden="true" />
            {/* The icon alone on a phone, so the line still fits. */}
            <span className="max-sm:sr-only">Use /work</span>
          </Button>
        ) : null}
      </div>
      {recent.length > 0 && onChange ? (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-micro font-semibold text-ink-subtle">Recent folders</p>
          <ul className="m-0 flex min-w-0 list-none flex-wrap gap-2 p-0">
            {recent.map((p) => (
              <li key={p} className="min-w-0 max-w-full">
                <button
                  type="button"
                  title={p}
                  onClick={() => {
                    rememberFolder(space.id, p);
                    onChange(folderValueFor(p, roots));
                  }}
                  className="inline-flex h-8 max-w-full items-center rounded-full bg-well px-3 font-mono text-micro text-ink transition-colors duration-[140ms] hover:bg-wash focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 pointer-coarse:h-11"
                >
                  <span className="truncate">{p}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {note ? <p className="text-micro text-ink-subtle">{note}</p> : null}
      {onChange ? (
        <FolderChooser open={open} onOpenChange={setOpen} value={value} mounts={mounts} onChange={onChange} />
      ) : null}
    </div>
  );
}

/**
 * The composer chip: a folder icon, and the folder's short name once the composer is 900px wide. Before the
 * first message it opens the chooser; on a running job it is a label with the full path as its tooltip.
 */
export function FolderChip({
  value,
  mounts,
  onChange,
  presentation = "chip",
}: {
  value: FolderValue;
  mounts: readonly string[];
  onChange?: ((next: FolderValue) => void) | undefined;
  presentation?: "chip" | "field";
}) {
  const [open, setOpen] = useState(false);
  const path = workdirFor(value.base, value.sub);
  const title = `Working folder: ${path}`;
  const face =
    presentation === "field"
      ? "flex h-10 w-full min-w-0 items-center gap-2 rounded-sm bg-well px-3 text-ui text-ink transition-[background-color,transform] duration-[140ms] hover:bg-wash active:scale-[.97] focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 pointer-coarse:h-11"
      : `${composerIconButton(open ? "open" : "rest")} ${COMPOSER_LABEL_AT_ROOMY} @min-[900px]/composer:max-w-[12rem]`;
  return (
    <>
      <button
        type="button"
        aria-label={title}
        title={title}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={face}
      >
        <FolderIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span
          className={
            presentation === "field"
              ? "min-w-0 flex-1 truncate text-left"
              : "hidden truncate @min-[900px]/composer:inline"
          }
        >
          {folderLabel(path)}
        </span>
      </button>
      {onChange ? (
        <FolderChooser open={open} onOpenChange={setOpen} value={value} mounts={mounts} onChange={onChange} />
      ) : (
        <FormDialog open={open} onOpenChange={setOpen} title="Working folder">
          <FolderField
            value={value}
            mounts={mounts}
            note="This job works here. A folder is chosen when a job starts."
          />
        </FormDialog>
      )}
    </>
  );
}
