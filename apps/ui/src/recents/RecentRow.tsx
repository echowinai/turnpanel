import { ArchiveBoxIcon, BookmarkIcon } from "@heroicons/react/24/outline";
import {
  BookmarkIcon as BookmarkSolidIcon,
  CheckCircleIcon,
  ExclamationCircleIcon,
} from "@heroicons/react/24/solid";
import type { Job, Space } from "@turnpanel/api";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { ContextMenuAnchor } from "../context-menu/ContextMenu";
import { useContextMenuTrigger } from "../context-menu/useContextMenuTrigger";
import { splitTitleEmoji } from "../design/title-emoji";
import { statusLook } from "../jobs/status";
import type { JobActions } from "./actions";
import { ConfirmDelete } from "./ConfirmDelete";
import { JobMenu } from "./JobMenu";
import { type LiveState, rowName } from "./select";

const MoveJobDialog = lazy(() => import("../jobs/MoveJobDialog").then((m) => ({ default: m.MoveJobDialog })));

/** The one gutter every row in the column shares: a 12px inset, a 20px slot, 4px, then the text. */
export const SLOT_GUTTER = "pl-3 pr-3 gap-0";
export const SLOT_BOX = "flex h-full w-5 shrink-0 items-center justify-center pl-0.5";
export const SLOT_TEXT_PAD = "pl-1";
/** The label voice: sentence case, weight 600, ink-subtle. */
export const LABEL_CLASS = "text-micro font-semibold text-ink-subtle";

/** v1's `info` cyan, which v2's token set does not carry; the pair is light and dark. */
const INFO = "text-[light-dark(oklch(56%_0.12_215),oklch(68%_0.1_215))]";

/** The selected row's raised pill: its own `::before`, so it is always exactly the row's box. */
const PILL =
  "relative isolate before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-[inherit] before:bg-[color-mix(in_oklab,var(--color-sky)_13%,var(--color-sheet))] before:shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--color-sky)_34%,var(--color-line))]";

/**
 * A live state as a glyph AND a word, drawn at the head of the row's subline, never in the trailing slot the
 * hover actions use. Each state has its own shape, so colour is never the only signal: a filled "!" disc for
 * Needs you, a turning arc for Running, a check for Done. Needs you is the loudest thing on the row.
 */
export function StateMark({
  state,
  word,
  failed = false,
}: {
  state: LiveState;
  word: string;
  failed?: boolean;
}) {
  const glyph =
    state === "needs-you" ? (
      <ExclamationCircleIcon className="size-3.5 shrink-0 rounded-full text-warning ring-2 ring-warning/25" />
    ) : state === "running" ? (
      <span className="size-3 shrink-0 animate-spin rounded-full border-2 border-accent/30 border-t-accent opacity-80 motion-reduce:animate-none" />
    ) : failed ? (
      <ExclamationCircleIcon className="size-3.5 shrink-0 text-error" />
    ) : (
      <CheckCircleIcon className={`size-3.5 shrink-0 ${INFO}`} />
    );
  return (
    <span
      data-recent-job-status={state}
      className={`inline-flex items-center gap-1 align-top ${
        state === "needs-you"
          ? "font-semibold text-warning-ink"
          : state === "running"
            ? "font-medium text-accent-deep"
            : "text-ink-muted"
      }`}
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
        {glyph}
      </span>
      {word}
    </span>
  );
}

/**
 * The row's two hover actions (archive, pin). Hidden at rest and revealed by hover or keyboard focus anywhere in
 * the row; where there is no hover (a touch screen) they stay visible, and under a coarse pointer each grows to
 * the 44px target.
 */
const ROW_ACTION =
  "flex size-6 coarse:size-11 shrink-0 items-center justify-center rounded-sm transition-opacity duration-100 hover:text-ink focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/40";
const ROW_ACTION_REVEAL =
  "pointer-events-none opacity-0 group-focus-within/recent:pointer-events-auto group-focus-within/recent:opacity-100 group-hover/recent:pointer-events-auto group-hover/recent:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100";
/**
 * The room one action takes at the end of the row (the actions sit absolutely over it, since a button may not
 * be inside the link). A room is laid out exactly when its action shows, so at rest the title and space line
 * run to the row's end and the revealed action never covers text. The row's box never changes.
 */
const ROW_ROOM = "h-6 w-6 coarse:w-11 shrink-0";
const ROW_ROOM_REVEAL =
  "hidden group-focus-within/recent:block group-hover/recent:block [@media(hover:none)]:block";

function Leading({ emoji }: { emoji: string | null }) {
  return (
    <span
      data-recent-job-emoji=""
      className={`flex size-[35px] items-center justify-center overflow-hidden text-[25px] leading-none ${emoji ? "" : "opacity-70"}`}
    >
      {emoji ?? "\u{1F4AC}"}
    </span>
  );
}

/**
 * One recent job: the shared two-line row with the job's context menu (right-click or touch hold). Rename is
 * inline; delete confirms; every action is a registry tool call in the job's own space.
 */
export function RecentRow({
  job,
  space,
  state,
  waiting,
  pinned,
  active,
  to,
  actions,
  canArchive,
  onPinnedChange,
  onNavigate,
}: {
  job: Job;
  space: Space;
  state: LiveState | null;
  /** Who the job waits for when that isn't you (`waitingFor`); it then reads "Waiting for Nishan". */
  waiting?: string | undefined;
  pinned: boolean;
  active: boolean;
  to: string;
  actions: JobActions;
  canArchive: boolean;
  /** Omitted: the row draws no pin control. */
  onPinnedChange?: (pinned: boolean) => void;
  /** The host's row-picked hook (the phone sheet closes on it). */
  onNavigate?: () => void;
}) {
  const [menu, setMenu] = useState<{ anchor: ContextMenuAnchor; fromTouch: boolean } | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(job.title);
  const [moving, setMoving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();

  const openMenu = useCallback((anchor: ContextMenuAnchor, opts?: { fromTouch?: boolean }) => {
    setMenu({ anchor, fromTouch: Boolean(opts?.fromTouch) });
  }, []);
  const closeMenu = useCallback(() => setMenu(null), []);
  const { onContextMenu, onTouchStart, onTouchMove, onTouchEnd, onTouchCancel, onClickCapture } =
    useContextMenuTrigger({ enabled: !editing, onOpen: openMenu });

  useEffect(() => {
    if (!editing) return;
    setDraft(job.title);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing, job.title]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), copied === "failed" ? 4000 : 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    if (!failed) return;
    const timer = window.setTimeout(() => setFailed(null), 4000);
    return () => window.clearTimeout(timer);
  }, [failed]);

  /** An action that can be refused says so on the row for a moment, as a copy failure does. */
  const attempt = (run: () => Promise<void>, what: string) => {
    run().catch(() => setFailed(`${what} failed`));
  };

  const commitRename = () => {
    setEditing(false);
    const title = draft.trim();
    if (title && title !== job.title) attempt(() => actions.rename(job, title), "Rename");
  };

  const look = statusLook(job, waiting);
  const titleParts = splitTitleEmoji(job.title);
  const subline: ReactNode = state ? (
    <>
      <StateMark state={state} word={look.word} failed={job.status === "failed"} />
      <span aria-hidden="true"> {"·"} </span>
      {space.name}
    </>
  ) : (
    space.name
  );
  const meta = failed ?? (copied ? (copied === "copied" ? "Copied" : "Copy failed") : undefined);
  const pinnable = Boolean(onPinnedChange);

  return (
    <>
      {editing ? (
        // Same fixed two-line height as a row, so entering rename never shifts the rows beneath it.
        <div className={`flex h-11 items-center rounded-sm ring-1 ring-inset ring-splash/45 ${SLOT_GUTTER}`}>
          <span className={SLOT_BOX} aria-hidden="true" />
          <input
            ref={inputRef}
            value={draft}
            aria-label={`Rename ${job.title}`}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitRename}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitRename();
              if (event.key === "Escape") setEditing(false);
            }}
            className={`h-full min-w-0 grow ${SLOT_TEXT_PAD} bg-transparent text-ui font-medium text-ink focus:outline-none`}
          />
        </div>
      ) : (
        <div className="group/recent relative">
          <Link
            to={to}
            title={job.title}
            aria-label={rowName({ title: job.title, state, pinned, word: look.word })}
            aria-current={active ? "page" : undefined}
            data-recent-active={active ? "" : undefined}
            onClick={onNavigate}
            onContextMenu={onContextMenu}
            onTouchStart={onTouchStart}
            onTouchMove={onTouchMove}
            onTouchEnd={onTouchEnd}
            onTouchCancel={onTouchCancel}
            onClickCapture={onClickCapture}
            className={`group relative flex h-11 items-center ${SLOT_GUTTER} rounded-sm py-1 text-ui font-medium outline-none transition-colors duration-100 ${
              active ? `${PILL} text-ink` : "text-ink-muted hover:bg-wash hover:text-ink"
            }`}
          >
            <span className="shrink-0" aria-hidden="true">
              <Leading emoji={titleParts.emoji} />
            </span>
            <span className={`flex min-w-0 grow flex-col justify-center text-left ${SLOT_TEXT_PAD}`}>
              <span className="truncate">{titleParts.label}</span>
              <span className={`truncate text-micro ${active ? "text-ink-muted" : "text-ink-subtle"}`}>
                {subline}
              </span>
            </span>
            {meta ? (
              <span
                className={`shrink-0 pl-2 font-mono text-micro tabular-nums ${active ? "text-ink-muted" : "text-ink-subtle"}`}
              >
                {meta}
              </span>
            ) : null}
            <span data-recent-job-actions-room="" className="flex shrink-0" aria-hidden="true">
              {canArchive ? (
                <span
                  data-recent-job-room="archive"
                  className={`${ROW_ROOM} ${ROW_ROOM_REVEAL} ${pinnable ? "" : "-mr-1"}`}
                />
              ) : null}
              {pinnable ? (
                <span
                  data-recent-job-room="pin"
                  className={`${ROW_ROOM} -mr-1 ${pinned ? "" : ROW_ROOM_REVEAL}`}
                />
              ) : null}
            </span>
          </Link>
          <div className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center text-ink-muted">
            {canArchive ? (
              <button
                type="button"
                aria-label={`Archive ${job.title}`}
                title="Archive"
                onClick={() => attempt(() => actions.archive(job, true), "Archive")}
                className={`${ROW_ACTION} ${ROW_ACTION_REVEAL}`}
              >
                <ArchiveBoxIcon className="size-4" aria-hidden="true" />
              </button>
            ) : null}
            {pinnable ? (
              // The pin sits at the row's far edge: a pinned row keeps its filled mark there at rest, and an
              // unpinned row's outline mark appears with the archive. One toggle, so its name stays put.
              <button
                type="button"
                data-recent-job-pin=""
                aria-label={`Pin ${job.title}`}
                aria-pressed={pinned}
                title={pinned ? "Unpin" : "Pin to top"}
                onClick={() => onPinnedChange?.(!pinned)}
                className={`${ROW_ACTION} ${pinned ? "" : ROW_ACTION_REVEAL}`}
              >
                {pinned ? (
                  <BookmarkSolidIcon className="size-4" aria-hidden="true" />
                ) : (
                  <BookmarkIcon className="size-4" aria-hidden="true" />
                )}
              </button>
            ) : null}
          </div>
        </div>
      )}
      {menu ? (
        <JobMenu
          anchor={menu.anchor}
          job={job}
          space={space}
          deferInteraction={menu.fromTouch}
          onClose={closeMenu}
          onOpen={() => {
            navigate(to);
            onNavigate?.();
          }}
          onStartRename={() => setEditing(true)}
          onDelete={() => setConfirming(true)}
          onArchive={() => attempt(() => actions.archive(job, true), "Archive")}
          onCompact={() => attempt(() => actions.compact(job), "Compact")}
          onMove={() => setMoving(true)}
          onCopied={setCopied}
        />
      ) : null}
      {moving ? (
        <Suspense fallback={null}>
          <MoveJobDialog jobId={job.id} spaceId={space.id} onClose={() => setMoving(false)} />
        </Suspense>
      ) : null}
      {confirming ? (
        <ConfirmDelete
          title={job.title}
          onConfirm={() => {
            setConfirming(false);
            attempt(() => actions.remove(job), "Delete");
          }}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </>
  );
}

/**
 * The open job, standing in at the top of the card while it is not one of the rows on show. The same two-line
 * row as a real one, drawn as the selection and tagged "Current", so it reads as where you are. It carries no
 * menu or archive control: it is a place marker, not a member of the list.
 */
export function ShadowRow({
  job,
  space,
  to,
  onNavigate,
  active = true,
}: {
  job: Job;
  space: Space;
  to: string;
  onNavigate?: () => void;
  active?: boolean;
}) {
  const titleParts = splitTitleEmoji(job.title);
  return (
    <div data-recent-job-shadow="" title="Open now, not in Recent">
      <Link
        to={to}
        title={job.title}
        aria-label={`${job.title}, current`}
        aria-current={active ? "page" : undefined}
        data-recent-active={active ? "" : undefined}
        onClick={onNavigate}
        className={`group relative flex h-11 items-center ${SLOT_GUTTER} ${PILL} rounded-sm py-1 text-ui font-medium text-ink outline-none`}
      >
        <span className="shrink-0" aria-hidden="true">
          <Leading emoji={titleParts.emoji} />
        </span>
        <span className={`flex min-w-0 grow flex-col justify-center text-left ${SLOT_TEXT_PAD}`}>
          <span className="truncate">{titleParts.label}</span>
          <span className="truncate text-micro text-ink-muted">{space.name}</span>
        </span>
        <span className="shrink-0 pl-2 text-micro font-semibold text-ink-subtle" aria-hidden="true">
          Current
        </span>
      </Link>
    </div>
  );
}
