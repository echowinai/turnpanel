import { ChevronDownIcon, ChevronUpIcon, EllipsisHorizontalIcon } from "@heroicons/react/24/outline";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import type { ContextMenuNodes } from "../../context-menu/ContextMenu";
import { IconButton } from "../button";
import { CheckBox } from "../controls";
import { formatBytes } from "../format";
import { useRowMenu } from "../row-menu";
import { Time } from "../time";
import { CategoryIcon } from "./icons";
import {
  type BrowserEntry,
  CATEGORY_LABEL,
  categoryOf,
  filterEntries,
  type Sort,
  type SortKey,
  sortEntries,
  type ViewMode,
} from "./model";

/** Choosing several entries (a restore of files and folders): a box on each, Space toggles the selected one. */
export interface EntryPick {
  picked: ReadonlySet<string>;
  onPick: (entry: BrowserEntry, on: boolean) => void;
}

/** Dropping files from the desktop: onto a folder, or onto the empty area (the folder being shown). */
export interface FileDrop {
  /** The folder the files would land in right now, while a drag is over the browser. */
  target: string | null;
  onTarget: (dir: string) => void;
  onFiles: (files: File[], dir: string) => void;
}

const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types ?? []).includes("Files");

const COLUMNS: { key: SortKey; label: string; className: string }[] = [
  { key: "name", label: "Name", className: "min-w-0 flex-1" },
  { key: "size", label: "Size", className: "w-20 shrink-0 justify-end" },
  { key: "modified", label: "Modified", className: "w-28 shrink-0 justify-end" },
  { key: "kind", label: "Kind", className: "w-20 shrink-0" },
];

function Item({
  entry,
  id,
  view,
  phone,
  selected,
  onSelect,
  onOpen,
  tapOpens,
  menu,
  thumbnail,
  drop,
  pick,
}: {
  entry: BrowserEntry;
  id: string;
  view: ViewMode;
  phone: boolean;
  selected: boolean;
  onSelect: (path: string) => void;
  onOpen: (entry: BrowserEntry) => void;
  tapOpens: boolean;
  menu: ((entry: BrowserEntry) => ContextMenuNodes) | undefined;
  thumbnail: string | undefined;
  drop: FileDrop | undefined;
  pick: EntryPick | undefined;
}) {
  const picked = pick?.picked.has(entry.path) ?? false;
  const withMenu = menu !== undefined && entry.kind !== "symlink";
  const rowMenu = useRowMenu(`${entry.name} actions`, () => menu?.(entry) ?? [], withMenu);
  const [broken, setBroken] = useState(false);
  const category = categoryOf(entry);
  const dropHere = drop !== undefined && entry.kind === "dir";
  const over = dropHere && drop.target === entry.path;
  const shown = thumbnail && !broken ? thumbnail : undefined;
  const overFolder = (e: React.DragEvent) => {
    if (!dropHere || !hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    drop.onTarget(entry.path);
  };
  const wash =
    selected || picked
      ? "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] group-focus-visible/list:ring-2 group-focus-visible/list:ring-splash/50"
      : "hover:bg-wash";
  return (
    <div
      role="none"
      {...rowMenu.props}
      onContextMenuCapture={() => onSelect(entry.path)}
      onDragEnter={overFolder}
      onDragOver={overFolder}
      onDrop={
        dropHere
          ? (e) => {
              if (!e.dataTransfer.files.length) return;
              e.preventDefault();
              e.stopPropagation();
              drop.onFiles(Array.from(e.dataTransfer.files), entry.path);
            }
          : undefined
      }
      className={`group/item relative rounded-md ${over ? "outline-2 outline-dashed outline-[var(--color-splash)] -outline-offset-2" : ""}`}
    >
      {/* biome-ignore lint/a11y/useFocusableInteractive: focus stays on the listbox, which points at the selected option. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the listbox handles Enter and the arrows for every option. */}
      <div
        role="option"
        id={id}
        aria-selected={selected}
        aria-label={entry.name}
        onClick={() => {
          onSelect(entry.path);
          if (tapOpens) onOpen(entry);
        }}
        onDoubleClick={tapOpens ? undefined : () => onOpen(entry)}
        className={
          view === "grid"
            ? `flex cursor-default select-none flex-col items-center gap-1 rounded-md p-2 text-center ${wash}`
            : `flex min-h-10 cursor-default select-none items-center gap-3 rounded-sm py-1 ${pick ? "pl-11 coarse:pl-14" : "pl-3"} pr-12 text-ui coarse:min-h-14 ${wash}`
        }
      >
        {view === "grid" ? (
          <>
            <span className={`flex items-center justify-center ${phone ? "size-12" : "size-16"}`}>
              {shown ? (
                <img
                  src={shown}
                  alt=""
                  loading="lazy"
                  draggable={false}
                  onError={() => setBroken(true)}
                  className="size-full rounded-sm bg-well object-cover"
                />
              ) : (
                <CategoryIcon category={category} large />
              )}
            </span>
            <span title={entry.name} className="line-clamp-2 w-full break-all text-ui leading-snug">
              {entry.name}
            </span>
          </>
        ) : (
          <>
            <CategoryIcon category={category} />
            {phone ? (
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium" title={entry.name}>
                  {entry.name}
                </span>
                <span className="truncate font-mono text-micro text-ink-subtle">
                  {entry.kind === "file" && entry.size !== undefined ? `${formatBytes(entry.size)} · ` : ""}
                  {entry.modifiedAt !== undefined ? <Time iso={entry.modifiedAt} /> : null}
                </span>
              </span>
            ) : (
              <>
                <span className="min-w-0 flex-1 truncate font-medium" title={entry.name}>
                  {entry.name}
                </span>
                <span className="w-20 shrink-0 text-right font-mono text-micro text-ink-subtle">
                  {entry.kind === "file" && entry.size !== undefined ? formatBytes(entry.size) : ""}
                </span>
                {entry.modifiedAt !== undefined ? (
                  <Time iso={entry.modifiedAt} className="w-28 shrink-0 text-right" />
                ) : null}
                <span className="w-20 shrink-0 text-micro text-ink-subtle">{CATEGORY_LABEL[category]}</span>
              </>
            )}
          </>
        )}
      </div>
      {pick ? (
        <CheckBox
          label={`Choose ${entry.name}`}
          checked={picked}
          tabIndex={-1}
          onCheckedChange={(on) => pick.onPick(entry, on)}
          className={`absolute left-3 coarse:left-4 ${view === "list" ? "top-1/2 -translate-y-1/2" : "top-2"} ${picked || selected ? "" : "opacity-0 focus-visible:opacity-100 group-hover/item:opacity-100 coarse:opacity-100"} ${view === "list" ? "!opacity-100" : ""}`}
        />
      ) : null}
      {withMenu ? (
        <IconButton
          label={`Actions for ${entry.name}`}
          tabIndex={selected ? 0 : -1}
          onClick={(e) => {
            onSelect(entry.path);
            const box = e.currentTarget.getBoundingClientRect();
            rowMenu.openAt({ x: box.left, y: box.bottom });
          }}
          className={`absolute right-1 top-1 !size-8 coarse:!size-11 ${view === "list" ? "!top-1/2 -translate-y-1/2" : ""} ${selected ? "" : "opacity-0 focus-visible:opacity-100 group-hover/item:opacity-100 coarse:opacity-100"}`}
        >
          <EllipsisHorizontalIcon aria-hidden="true" className="size-5" />
        </IconButton>
      ) : null}
      {rowMenu.menu}
    </div>
  );
}

/**
 * The folder's entries as a grid of tiles or a list with sortable columns: one listbox, one selected entry. A
 * click selects, a double click or Enter opens (a tap opens on a phone), the arrows move, Backspace or Alt+Up
 * goes up. Folders come first in every order.
 */
export function EntryView({
  label,
  entries,
  filter,
  view,
  phone = false,
  selected,
  onSelect,
  onOpen,
  onUp,
  menu,
  thumbnail,
  drop,
  pick,
}: {
  label: string;
  entries: readonly BrowserEntry[];
  filter: string;
  view: ViewMode;
  phone?: boolean;
  selected: string | null;
  onSelect: (path: string | null) => void;
  onOpen: (entry: BrowserEntry) => void;
  onUp?: (() => void) | undefined;
  /** What a right-click or the "..." button offers; absent for none. */
  menu?: ((entry: BrowserEntry) => ContextMenuNodes) | undefined;
  /** The address of a picture to show instead of the icon, when there is one. */
  thumbnail?: ((entry: BrowserEntry) => string | undefined) | undefined;
  drop?: FileDrop | undefined;
  /** A box on every entry, for choosing several. */
  pick?: EntryPick | undefined;
}) {
  const [sort, setSort] = useState<Sort>({ key: "name", dir: "asc" });
  const uid = useId();
  const box = useRef<HTMLDivElement>(null);
  const rows = sortEntries(filterEntries(entries, filter), sort);
  const at = rows.findIndex((r) => r.path === selected);
  const idOf = (i: number) => `${uid}-${i}`;

  useEffect(() => {
    if (at >= 0) document.getElementById(idOf(at))?.scrollIntoView({ block: "nearest" });
  }, [at]);

  const columns = () => {
    if (view === "list") return 1;
    const items = Array.from(box.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
    const top = items[0]?.offsetTop;
    return Math.max(1, items.filter((i) => i.offsetTop === top).length);
  };
  const chooser = pick;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey) return;
    const pick = (to: number) => {
      const row = rows[Math.min(rows.length - 1, Math.max(0, to))];
      if (row) onSelect(row.path);
    };
    const grid = view === "grid";
    if (e.key === "ArrowDown") pick(at < 0 ? 0 : at + (grid ? columns() : 1));
    else if (e.key === "ArrowUp" && e.altKey) onUp?.();
    else if (e.key === "ArrowUp") pick(at < 0 ? 0 : at - (grid ? columns() : 1));
    else if (e.key === "ArrowRight" && grid) pick(at < 0 ? 0 : at + 1);
    else if (e.key === "ArrowLeft" && grid) pick(at < 0 ? 0 : at - 1);
    else if (e.key === "Home") pick(0);
    else if (e.key === "End") pick(rows.length - 1);
    else if (e.key === "Enter" && at >= 0) onOpen(rows[at] as BrowserEntry);
    else if (e.key === "Backspace") onUp?.();
    else if (e.key === " " && chooser && at >= 0) {
      const row = rows[at] as BrowserEntry;
      chooser.onPick(row, !chooser.picked.has(row.path));
    } else if (e.key.length === 1 && !e.altKey && e.key !== " ") {
      // Typing a letter jumps to the next name that starts with it.
      const letter = e.key.toLowerCase();
      const next = [...rows.slice(at + 1), ...rows.slice(0, at + 1)].find((r) =>
        r.name.toLowerCase().startsWith(letter),
      );
      if (next) onSelect(next.path);
      else return;
    } else return;
    e.preventDefault();
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-1">
      {view === "list" && !phone && rows.length > 0 ? (
        <fieldset
          aria-label="Sort by"
          className={`m-0 flex min-w-0 items-center gap-3 border-0 p-0 ${pick ? "pl-11 coarse:pl-14" : "pl-3"} pr-12 text-micro`}
        >
          <span className="size-5 shrink-0" aria-hidden="true" />
          {COLUMNS.map((c) => {
            const on = sort.key === c.key;
            return (
              <button
                key={c.key}
                type="button"
                onClick={() => setSort({ key: c.key, dir: on && sort.dir === "asc" ? "desc" : "asc" })}
                className={`flex items-center gap-1 rounded-xs py-1 text-ink-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 ${c.className}`}
              >
                {c.label}
                {on ? (
                  sort.dir === "asc" ? (
                    <ChevronUpIcon aria-label="sorted ascending" className="size-3" />
                  ) : (
                    <ChevronDownIcon aria-label="sorted descending" className="size-3" />
                  )
                ) : null}
              </button>
            );
          })}
        </fieldset>
      ) : null}
      <div
        ref={box}
        role="listbox"
        aria-label={label}
        aria-orientation={view === "grid" ? undefined : "vertical"}
        aria-activedescendant={at >= 0 ? idOf(at) : undefined}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onClick={(e) => e.target === e.currentTarget && onSelect(null)}
        className={`group/list rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 ${
          view === "grid"
            ? `grid content-start gap-1 ${phone ? "grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))]" : "grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))]"}`
            : "flex flex-col"
        }`}
      >
        {rows.map((entry, i) => (
          <Item
            key={entry.path}
            entry={entry}
            id={idOf(i)}
            view={view}
            phone={phone}
            selected={entry.path === selected}
            onSelect={onSelect}
            onOpen={onOpen}
            tapOpens={phone}
            menu={menu}
            thumbnail={thumbnail?.(entry)}
            drop={drop}
            pick={pick}
          />
        ))}
      </div>
      {rows.length === 0 && entries.length > 0 ? (
        <p className="px-3 py-6 text-center text-ui text-ink-muted">
          Nothing here matches "{filter.trim()}".
        </p>
      ) : null}
    </div>
  );
}
