import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ListBulletIcon,
  PencilSquareIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { IconButton } from "../button";
import { SearchField } from "../search-field";
import type { FolderHistory, ViewMode } from "./model";

export interface Crumb {
  label: string;
  path: string;
}

/**
 * The path as links, the current folder last. Clicking the bar beside the links turns it into a text field.
 * `last` keeps only that many folders and puts "…" before them (a phone's one row).
 */
function Crumbs({
  trail,
  onGo,
  onType,
  last,
}: {
  trail: Crumb[];
  onGo: (path: string) => void;
  onType: () => void;
  last?: number | undefined;
}) {
  const shown = last && trail.length > last ? trail.slice(-last) : trail;
  const cut = shown.length < trail.length;
  const bar = useRef<HTMLElement>(null);
  // A long path keeps the current folder in view.
  useEffect(() => {
    if (bar.current) bar.current.scrollLeft = bar.current.scrollWidth;
  }, [trail]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the "Type a path" button and Ctrl/Cmd+L are the keyboard ways in.
    <nav
      ref={bar}
      aria-label="Path"
      onClick={(e) => e.target === e.currentTarget && onType()}
      className={`flex h-10 ${last ? "min-w-0 flex-1" : "min-w-[8rem] flex-[1_1_auto]"} cursor-text items-center gap-0.5 overflow-x-auto whitespace-nowrap rounded-sm bg-well px-2 font-mono text-ui hover:bg-wash`}
    >
      {cut ? (
        <span className="flex shrink-0 items-center gap-0.5 text-ink-subtle">
          <span aria-hidden="true">…</span>
          <span aria-hidden="true">/</span>
        </span>
      ) : null}
      {shown.map((c, i) => {
        const current = i === shown.length - 1;
        return (
          <span key={c.path} className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              aria-current={current ? "location" : undefined}
              onClick={() => onGo(c.path)}
              className={`rounded-xs px-1 hover:bg-sheet focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 ${current ? "font-medium text-ink" : "text-ink-muted hover:text-ink"}`}
            >
              {c.label}
            </button>
            {current || c.label === "/" ? null : (
              <span aria-hidden="true" className="text-ink-subtle">
                /
              </span>
            )}
          </span>
        );
      })}
    </nav>
  );
}

/** The path as a text field. Enter goes there; a path that fails keeps the field open with the reason. */
function PathInput({
  path,
  label,
  onGo,
  onDone,
}: {
  path: string;
  label: string;
  onGo: (path: string) => void | Promise<void>;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState(path);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onGo(draft.trim() || "/");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That path can't be opened.");
      setBusy(false);
    }
  };
  return (
    <div className="flex min-w-[8rem] flex-1 flex-col gap-1">
      <input
        ref={input}
        data-path-input=""
        aria-label={label}
        aria-invalid={error ? true : undefined}
        spellCheck={false}
        autoComplete="off"
        value={draft}
        readOnly={busy}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onDone();
          }
        }}
        onBlur={() => !busy && !error && onDone()}
        className="h-10 w-full rounded-sm bg-well px-3 font-mono text-ui focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50"
      />
      {error ? (
        <p role="alert" className="text-micro text-error-ink">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const viewButton = (on: boolean) =>
  `inline-flex size-8 items-center justify-center rounded-sm transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 coarse:size-10 ${on ? "bg-sheet text-ink shadow-float" : "text-ink-muted hover:bg-wash hover:text-ink"}`;

/**
 * The bar both file browsers share: Back, Forward, Up and Refresh, the path (links, or a text field), a filter
 * for the folder, and the Grid or List switch. On a phone Back and Forward go (the system gesture does that), the
 * path keeps its last two folders and the filter and the Grid or List switch get a row of their own.
 */
export function FileToolbar({
  path,
  trail,
  onGo,
  onJump,
  pathLabel = "File path",
  history,
  canUp,
  onUp,
  onRefresh,
  view,
  onView,
  filter,
  onFilter,
  phone = false,
}: {
  path: string;
  trail: Crumb[];
  /** Goes to a typed path. A rejection keeps the field open and shows its message. */
  onGo: (path: string) => void | Promise<void>;
  /** Goes to a folder of the path bar, which is known to exist. */
  onJump: (path: string) => void;
  pathLabel?: string;
  history: FolderHistory;
  canUp: boolean;
  onUp: () => void;
  onRefresh: () => void;
  view: ViewMode;
  onView: (next: ViewMode) => void;
  filter: string;
  onFilter: (next: string) => void;
  phone?: boolean;
}): ReactNode {
  const [typing, setTyping] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  // Ctrl or Cmd+L types a path while focus is anywhere in the browser (its parent element).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "l") return;
      const scope = root.current?.parentElement;
      if (!scope?.contains(document.activeElement)) return;
      e.preventDefault();
      setTyping(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const viewToggle = (
    <fieldset aria-label="View" className="m-0 flex min-w-0 shrink-0 gap-0.5 rounded-sm border-0 bg-well p-1">
      <button
        type="button"
        aria-label="Grid view"
        aria-pressed={view === "grid"}
        onClick={() => onView("grid")}
        className={viewButton(view === "grid")}
      >
        <Squares2X2Icon aria-hidden="true" className="size-4" />
      </button>
      <button
        type="button"
        aria-label="List view"
        aria-pressed={view === "list"}
        onClick={() => onView("list")}
        className={viewButton(view === "list")}
      >
        <ListBulletIcon aria-hidden="true" className="size-4" />
      </button>
    </fieldset>
  );
  // On a phone this is its own row. Wider, the path takes its own width first, so in a narrow column the filter
  // and the view switch wrap onto their own row together instead of clipping the path.
  const filterRow = (
    <div className={`flex min-w-0 items-center gap-1 ${phone ? "" : "max-w-[20rem] flex-[1_1_15rem]"}`}>
      <SearchField
        value={filter}
        onChange={onFilter}
        label="Filter this folder"
        placeholder="Filter"
        className="min-w-0 flex-1"
      />
      {viewToggle}
    </div>
  );
  return (
    <div ref={root} className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {phone ? null : (
          <>
            <IconButton
              label="Back"
              disabled={!history.canBack}
              onClick={history.back}
              className="disabled:opacity-40"
            >
              <ArrowLeftIcon aria-hidden="true" className="size-5" />
            </IconButton>
            <IconButton
              label="Forward"
              disabled={!history.canForward}
              onClick={history.forward}
              className="disabled:opacity-40"
            >
              <ArrowRightIcon aria-hidden="true" className="size-5" />
            </IconButton>
          </>
        )}
        <IconButton
          label="Up"
          title="Up one folder"
          disabled={!canUp}
          onClick={onUp}
          className="disabled:opacity-40"
        >
          <ArrowUpIcon aria-hidden="true" className="size-5" />
        </IconButton>
        <IconButton label="Refresh" onClick={onRefresh}>
          <ArrowPathIcon aria-hidden="true" className="size-5" />
        </IconButton>
        {typing ? (
          <PathInput key={path} path={path} label={pathLabel} onGo={onGo} onDone={() => setTyping(false)} />
        ) : (
          <>
            <Crumbs trail={trail} onGo={onJump} onType={() => setTyping(true)} last={phone ? 2 : undefined} />
            <IconButton label="Type a path" className="shrink-0" onClick={() => setTyping(true)}>
              <PencilSquareIcon aria-hidden="true" className="size-5" />
            </IconButton>
          </>
        )}
        {phone ? null : filterRow}
      </div>
      {phone ? filterRow : null}
    </div>
  );
}
