import { BoltIcon } from "@heroicons/react/16/solid";
import {
  ArchiveBoxIcon,
  ArrowsPointingInIcon,
  ArrowTopRightOnSquareIcon,
  ArrowUturnLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  ClipboardDocumentIcon,
  MapPinIcon,
  PencilIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { Job } from "@turnpanel/api";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router";
import { useApi } from "../api/hooks";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuNodes } from "../context-menu/ContextMenu";
import { useContextMenuTrigger } from "../context-menu/useContextMenuTrigger";
import { PersonAvatar } from "../design/avatar";
import { writeClipboard } from "../design/clipboard";
import { splitTitleEmoji } from "../design/title-emoji";
import { useVisibleNow } from "../design/visibility";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { BACKGROUND_WORD, statusLook } from "../jobs/status";
import { prefetchThread } from "../jobs/thread-cache";
import { useModelName } from "../models/useModelName";
import { prefetchJobPage } from "../routes";
import { ConfirmDelete } from "./ConfirmDelete";
import { formatLastActive, formatOpenDuration, harnessLabel } from "./hover-stats";
import { JobTerminals, useJobTerminals } from "./JobTerminals";

const MoveJobDialog = lazy(() => import("../jobs/MoveJobDialog").then((m) => ({ default: m.MoveJobDialog })));

/** Delay before a row's stats popup appears (avoids flicker while scrolling). */
const HOVER_STATS_DELAY_MS = 380;
/** How long the pointer rests on a row before its thread is fetched: long enough to skip a sweep past it. */
const PREFETCH_DELAY_MS = 150;

/** True on pointer devices only: a tap fires mouseenter with no leave. */
const canHover = (): boolean =>
  typeof window === "undefined" || !window.matchMedia || window.matchMedia("(hover: hover)").matches;

/** What a row's status dot says, in words, or null when it has nothing to say. */
export function jobDotWord(
  job: Pick<Job, "status" | "archivedAt">,
  error?: string | null,
  waitingOn?: string,
  waiting?: string,
): string | null {
  if (error) return error;
  if (job.archivedAt) return "Archived";
  if (waitingOn) return waitingOn;
  const look = statusLook(job, waiting);
  if (waiting && job.status === "waiting") return look.word;
  if (
    job.status === "paused_usage_limit" ||
    look.dot === "attention" ||
    look.dot === "running" ||
    look.dot === "failed"
  )
    return look.word;
  return null;
}

export function jobDotClass(
  job: Pick<Job, "status" | "archivedAt">,
  error?: string | null,
  waitingOn?: string,
  waiting?: string,
): string {
  if (error) return "bg-error/75";
  // Waiting in the background: a hollow ring with a slow ripple, apart from working (filled, pulsing) and done.
  if (waitingOn && !job.archivedAt) return "background-wait-ring";
  const dot = statusLook(job, waiting).dot;
  if (dot === "attention")
    return "bg-warning ring-2 ring-warning/25 shadow-[0_0_8px_color-mix(in_oklab,var(--color-warning)_65%,transparent)]";
  if (dot === "running")
    return "bg-accent sidebar-working-dot shadow-[0_0_8px_color-mix(in_oklab,var(--color-accent)_65%,transparent)]";
  if (dot === "failed") return "bg-error/75";
  if (job.archivedAt) return "bg-ink-muted/20";
  return "bg-ink-muted/40";
}

/**
 * A job's leading mark, spanning both lines: the title's emoji, or a dimmed speech bubble when it has none: the
 * same 35px tile and 25px glyph as the recent jobs column, so a job looks the same on both sides.
 */
export function JobLeadingEmoji({ emoji }: { emoji: string | null | undefined }) {
  return (
    <span
      aria-hidden="true"
      className={`flex size-[35px] select-none items-center justify-center overflow-hidden text-[25px] leading-none ${
        emoji ? "" : "opacity-70"
      }`}
    >
      {emoji ?? "\u{1F4AC}"}
    </span>
  );
}

/** Who owns a job as a row draws it: a person (name, photo), or the space itself for a job an automation runs as the space. */
export interface JobOwner {
  /** The owner's person id, or `space` for a job that runs as the space. */
  id: string;
  name: string;
  image?: string | null;
  /** True when the signed-in person owns it; the label then says "you". */
  you?: boolean;
}

/** The words for an owner mark: "Started by Sam Rivera", "Started by you", "Runs as the space (automation)". */
export function jobOwnerLabel(owner: JobOwner, createdByAutomation: boolean): string {
  if (owner.id === "space") return "Runs as the space (automation)";
  const who = owner.you ? "you" : owner.name;
  return createdByAutomation ? `Started by an automation for ${who}` : `Started by ${who}`;
}

/**
 * The owner's small face before the engine line: a 16px avatar (photo or initials), or a bolt for a job an
 * automation runs as the space. Always the same box, so rows line up whether or not the owner is known.
 */
export function JobOwnerMark({ owner, automation }: { owner: JobOwner; automation: boolean }) {
  const label = jobOwnerLabel(owner, automation);
  return (
    <span
      data-job-owner={owner.id}
      title={label}
      className="inline-flex size-4 shrink-0 items-center justify-center"
    >
      <span className="sr-only">{label}. </span>
      {owner.id === "space" ? (
        <BoltIcon aria-hidden="true" className="size-3.5 text-ink-subtle" />
      ) : (
        <PersonAvatar name={owner.name} id={owner.id} image={owner.image} size="2xs" />
      )}
    </span>
  );
}

/** Who does a job, in one quiet line: the owner's face, the harness's logo, then the model's name. */
export function JobEngineLine({
  job,
  owner,
}: {
  job: Pick<Job, "spaceId" | "harness" | "model"> & Partial<Pick<Job, "createdBy">>;
  owner?: JobOwner | undefined;
}) {
  const tool = harnessLabel(job.harness);
  const model = useModelName(job.spaceId, job.harness, job.model);
  const full = model ? `${tool} · ${model}` : tool;
  return (
    <span className="flex min-w-0 items-center gap-1 text-micro text-ink-subtle" title={full}>
      {owner ? <JobOwnerMark owner={owner} automation={job.createdBy?.type === "automation"} /> : null}
      <HarnessLogo id={job.harness} label={tool} className="size-3 text-[9px]" />
      <span className="sr-only">{tool} · </span>
      <span className="min-w-0 truncate">{model ?? tool}</span>
    </span>
  );
}

function HoverStatRow({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="shrink-0 text-ink-muted">{label}</span>
      <span
        className={`min-w-0 text-right text-ink ${mono ? "font-mono tabular-nums" : "truncate"}`}
        title={value}
      >
        {value}
      </span>
    </div>
  );
}

export function useJobHover<T extends HTMLElement>() {
  const [hoverAnchor, setHoverAnchor] = useState<DOMRect | null>(null);
  const rowRef = useRef<T>(null);
  const hoverTimer = useRef<number | null>(null);
  const clearHover = useCallback(() => {
    if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    setHoverAnchor(null);
  }, []);

  const startHover = useCallback(() => {
    if (!canHover()) return;
    if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null;
      const rect = rowRef.current?.getBoundingClientRect();
      if (rect) setHoverAnchor(rect);
    }, HOVER_STATS_DELAY_MS);
  }, []);
  useEffect(
    () => () => {
      if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current);
    },
    [],
  );
  return { rowRef, hoverAnchor, clearHover, startHover };
}

/** A portaled readout for a job row. Pointer-events none, so it never steals hover from the row. */
export function JobHoverStats({
  job,
  spaceName,
  anchor,
  waitingOn,
  waiting,
}: {
  job: { title: string | null } & Pick<
    Job,
    "spaceId" | "status" | "createdAt" | "updatedAt" | "harness" | "model"
  > &
    Partial<Pick<Job, "archivedAt" | "resumesAt">>;
  spaceName: string;
  anchor: DOMRect;
  waitingOn?: string | undefined;
  waiting?: string | undefined;
}) {
  const model = useModelName(job.spaceId, job.harness, job.model);
  const now = useVisibleNow(true, 15_000);
  const status = [
    waitingOn ? BACKGROUND_WORD : statusLook(job, waiting).word,
    job.archivedAt ? "Archived" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // Prefer the right of the row; flip left when the window is tight.
  const width = 220;
  const height = 148;
  let left = anchor.right + 8;
  if (left + width > window.innerWidth - 8) left = Math.max(8, anchor.left - width - 8);
  const top = Math.max(
    8,
    Math.min(anchor.top + (anchor.height - height) / 2, window.innerHeight - height - 8),
  );
  return createPortal(
    <div
      role="tooltip"
      style={{ position: "fixed", top, left, width }}
      className="fade-in pointer-events-none z-[105] rounded-md bg-sheet p-3 shadow-float"
    >
      <p className="mb-2 line-clamp-2 text-ui font-medium leading-snug text-ink">
        {job.title || "Untitled job"}
      </p>
      <div className="flex flex-col gap-1 font-mono text-micro">
        <HoverStatRow label="Open since" value={formatOpenDuration(job.createdAt, now)} />
        <HoverStatRow label="Last active" value={formatLastActive(job.updatedAt, now)} />
        <HoverStatRow label="Model" value={model ?? "Harness default"} mono={false} />
        <HoverStatRow label="Harness" value={harnessLabel(job.harness)} mono={false} />
        <HoverStatRow label="Space" value={spaceName} mono={false} />
        <HoverStatRow label="Status" value={status} mono={false} />
      </div>
    </div>,
    document.body,
  );
}

export interface JobRowActions {
  rename: (job: Job, title: string) => void;
  archive: (job: Job, restore: boolean) => void;
  remove: (job: Job) => void;
  compact: (job: Job) => void;
}

export interface JobRowCan {
  rename: boolean;
  archive: boolean;
  remove: boolean;
  compact: boolean;
}

/**
 * One job in the space panel, as v1's chat row: a 44px row with the title's emoji in a 35px tile, the name over
 * who does it (harness and model), a status dot at the right that clears for the hover actions (archive or
 * restore), the stats readout after a short hover, inline rename, and the right-click and long-press menu.
 * Right-click opens the job first, as v1 does; a touch hold only asks for the actions.
 */
export const JobRow = memo(function JobRow({
  job,
  to,
  spaceName,
  active,
  actions,
  can,
  compactable,
  error,
  onNavigate,
  disclosure,
  owner,
  pinned,
  onPin,
  waitingOn,
  waiting,
  inactive: stale,
}: {
  job: Job;
  /** Whose job it is, for the small face on the second line; left out while the people aren't known yet. */
  owner?: JobOwner | undefined;
  to: string;
  spaceName: string;
  active: boolean;
  inactive?: boolean;
  actions: JobRowActions;
  can: JobRowCan;
  /** Whether the job's harness can compact its context. */
  compactable: boolean;
  /** A failed action's reason: tints the dot for a few seconds. */
  error?: string | null;
  onNavigate?: () => void;
  /** Present only for a job that has child jobs (forks, helpers) in the tree. */
  disclosure?: { expanded: boolean; childCount: number; onToggle: () => void };
  /** Whether the person pinned this job to the top of the list; marked with a pin. */
  pinned?: boolean;
  /** Pins or unpins the job (`jobs.pin`). Without it the menu has no Pin. */
  onPin?: (job: Job, pinned: boolean) => void;
  /**
   * What the job waits for in the background now that its turn is over ("Waiting for npm test"), when it does
   * (jobs.md section 3, "Waiting in the background"). It then doesn't look done.
   */
  waitingOn?: string | undefined;
  /**
   * Who the job waits for when it waits on someone other than you ("Nishan", "a space admin"; `waitingFor`).
   * It then says so quietly instead of "Needs you" (jobs.md §4).
   */
  waiting?: string | undefined;
}) {
  const { sessions: terminalSessions, loading: terminalsLoading } = useJobTerminals(job);
  const terminalWaiting = terminalSessions.find((t) => t.waiting);
  waitingOn ??= terminalWaiting ? `Waiting for input in ${terminalWaiting.title ?? "terminal"}` : undefined;
  const navigate = useNavigate();
  const [moving, setMoving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(job.title);
  const [menu, setMenu] = useState<{ anchor: ContextMenuAnchor; touch: boolean } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<"copied" | "failed" | null>(null);
  const { rowRef, hoverAnchor, clearHover, startHover } = useJobHover<HTMLDivElement>();
  const inputRef = useRef<HTMLInputElement>(null);
  const copyTimer = useRef<number | null>(null);
  const { emoji, label } = splitTitleEmoji(job.title || "");
  const inactive = stale && !waitingOn && !terminalsLoading && terminalSessions.length === 0;
  const archiveSuggested = inactive && can.archive && !error;
  const word = jobDotWord(job, error, waitingOn, waiting);
  const busy = statusLook(job, waiting).rank <= 1;

  useEffect(
    () => () => {
      if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const openMenu = useCallback(
    (anchor: ContextMenuAnchor, opts?: { fromTouch?: boolean }) => {
      clearHover();
      setMenu({ anchor, touch: Boolean(opts?.fromTouch) });
    },
    [clearHover],
  );
  const trigger = useContextMenuTrigger({
    enabled: !editing,
    onOpen: openMenu,
    // A long-press asks for the row's actions without opening it; a right-click opens it first.
    onActivate: (fromTouch) => {
      if (fromTouch) return;
      (document.activeElement as HTMLElement | null)?.blur?.();
      navigate(to);
    },
  });

  useEffect(() => {
    if (!editing) return;
    setDraft(job.title);
    inputRef.current?.focus();
    inputRef.current?.select();
    clearHover();
  }, [editing, job.title, clearHover]);

  // A row the pointer rests on, or the keyboard reaches, is likely opened next: its thread's first page loads now
  // (ticket #112), once, so the click shows it at once.
  const api = useApi();
  const queries = useQueryClient();
  const prefetchTimer = useRef<number | null>(null);
  const prefetch = useCallback(() => {
    prefetchJobPage();
    const me = queries.getQueryData<{ id: string } | null>(["session"]);
    if (me?.id) void prefetchThread(api, me.id, job.spaceId, job.id);
  }, [api, queries, job.spaceId, job.id]);
  const prefetchSoon = useCallback(() => {
    if (prefetchTimer.current != null) window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = null;
      prefetch();
    }, PREFETCH_DELAY_MS);
  }, [prefetch]);
  const cancelPrefetch = useCallback(() => {
    if (prefetchTimer.current != null) window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = null;
  }, []);
  useEffect(() => cancelPrefetch, [cancelPrefetch]);

  const onEnter = useCallback(() => {
    if (canHover() && !editing) prefetchSoon();
    if (editing || menu || !canHover()) return;
    startHover();
  }, [editing, menu, startHover]);

  const commit = () => {
    setEditing(false);
    const title = draft.trim();
    if (title && title !== job.title) actions.rename(job, title);
  };

  const items = useMemo<ContextMenuNodes>(
    () => [
      can.archive && {
        kind: "action",
        id: "archive",
        label: job.archivedAt ? "Restore" : "Archive",
        icon: job.archivedAt ? ArrowUturnLeftIcon : ArchiveBoxIcon,
        onSelect: () => actions.archive(job, Boolean(job.archivedAt)),
      },
      {
        kind: "action",
        id: "open",
        label: "Open job",
        icon: ArrowTopRightOnSquareIcon,
        onSelect: () => navigate(to),
      },
      onPin &&
        !job.archivedAt && {
          kind: "action",
          id: "pin",
          label: pinned ? "Unpin" : "Pin",
          icon: MapPinIcon,
          onSelect: () => onPin(job, !pinned),
        },
      { kind: "separator" },
      can.compact &&
        compactable &&
        job.origin?.kind !== "harness_subagent" && {
          kind: "action",
          id: "compact",
          label: "Compact now",
          icon: ArrowsPointingInIcon,
          disabled: busy,
          title: busy ? "Wait for the job to finish its turn" : undefined,
          onSelect: () => actions.compact(job),
        },
      can.rename && {
        kind: "action",
        id: "move",
        label: "Move to space",
        icon: ArrowTopRightOnSquareIcon,
        onSelect: () => setMoving(true),
      },
      can.rename && {
        kind: "action",
        id: "rename",
        label: "Rename",
        icon: PencilIcon,
        onSelect: () => setEditing(true),
      },
      {
        kind: "action",
        id: "copy-job-id",
        label: "Copy job ID",
        icon: ClipboardDocumentIcon,
        onSelect: () => {
          const show = (outcome: "copied" | "failed") => {
            if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
            setCopyFeedback(outcome);
            copyTimer.current = window.setTimeout(
              () => setCopyFeedback(null),
              outcome === "failed" ? 4000 : 1500,
            );
          };
          writeClipboard(job.id).then(
            () => show("copied"),
            () => show("failed"),
          );
        },
      },
      can.remove && {
        kind: "action",
        id: "delete",
        label: "Delete",
        icon: TrashIcon,
        tone: "danger",
        onSelect: () => setConfirming(true),
      },
    ],
    [actions, busy, can, compactable, job, navigate, to, pinned, onPin],
  );

  if (editing) {
    return (
      <div className="sidebar-chat-row sidebar-job-row flex h-11 shrink-0 items-center gap-1 rounded-sm bg-sheet px-2 ring-1 ring-splash/45">
        <input
          ref={inputRef}
          aria-label="Job name"
          className="w-full bg-transparent text-ui text-ink focus:outline-none"
          value={draft}
          maxLength={200}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") setEditing(false);
          }}
        />
        <button
          type="button"
          title="Save name"
          aria-label="Save name"
          className="shrink-0 rounded-sm p-1 text-ink-muted hover:text-ink"
          // onMouseDown so it wins over the input's blur
          onMouseDown={(e) => {
            e.preventDefault();
            commit();
          }}
        >
          <CheckIcon className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  }

  const archiveLabel = job.archivedAt
    ? "Restore this job"
    : archiveSuggested
      ? "Archive inactive job"
      : "Archive this job";
  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the row's own controls are a link and buttons; this wrapper only adds the stats readout and the menu for secondary gestures */}
      <div
        ref={rowRef}
        onMouseEnter={onEnter}
        onMouseLeave={() => {
          clearHover();
          cancelPrefetch();
        }}
        onContextMenu={trigger.onContextMenu}
        onTouchStart={trigger.onTouchStart}
        onTouchMove={trigger.onTouchMove}
        onTouchEnd={trigger.onTouchEnd}
        onTouchCancel={trigger.onTouchCancel}
        onClickCapture={trigger.onClickCapture}
        data-sidebar-action-error={error ? job.id : undefined}
        data-job-row={job.id}
        data-inactive={inactive || undefined}
        className={`sidebar-chat-row sidebar-job-row group relative flex h-11 shrink-0 items-center pl-5 transition-colors duration-100 ${
          active
            ? "panel-row-active rounded-sm text-ink"
            : `rounded-sm hover:bg-wash hover:text-ink ${inactive ? "text-ink-subtle" : "text-ink-muted"} ${pinned ? "bg-splash/6" : ""}`
        }`}
      >
        {/* The dot shares the right gutter with the hover action, so it clears for hover and keyboard focus. */}
        <span
          className={`sidebar-status-dot pointer-events-none absolute right-2 top-1/2 h-2 w-2 -translate-y-1/2 rounded-full transition-opacity duration-100 group-hover:opacity-0 group-has-[:focus-visible]:opacity-0 ${jobDotClass(job, error, waitingOn, waiting)} ${archiveSuggested ? "invisible" : ""}`}
          {...(word ? { role: "status", "aria-label": word } : {})}
          title={word ?? undefined}
        />
        {/* The caret sits in the 20px inset every row shares, so a row with children starts its icon where the others do. */}
        {disclosure ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              disclosure.onToggle();
            }}
            aria-expanded={disclosure.expanded}
            aria-label={`${disclosure.expanded ? "Hide" : "Show"} jobs started from ${job.title || "this job"}`}
            title={disclosure.expanded ? "Hide child jobs" : "Show child jobs"}
            data-job-disclosure={job.id}
            className="absolute inset-y-0 left-0 z-10 flex w-5 items-center justify-center text-ink-muted hover:text-ink"
          >
            <ChevronRightIcon
              aria-hidden="true"
              className={`size-3 shrink-0 transition-transform duration-100 ${disclosure.expanded ? "rotate-90" : ""}`}
            />
          </button>
        ) : null}
        <div
          className={`flex h-full w-[35px] shrink-0 items-center justify-center ${inactive ? "opacity-60" : ""}`}
        >
          <JobLeadingEmoji emoji={emoji} />
        </div>
        <Link
          to={to}
          onClick={onNavigate}
          onFocus={prefetch}
          aria-current={active ? "page" : undefined}
          aria-label={`${job.title || "Untitled job"}, ${pinned ? "pinned, " : ""}${inactive ? "inactive, " : ""}${(waitingOn && !job.archivedAt ? BACKGROUND_WORD : statusLook(job, waiting).word).toLowerCase()}`}
          data-job-title-id={job.id}
          className={`chat-row-title flex h-full min-w-0 grow flex-col justify-center gap-0.5 truncate pl-1 text-left text-ui outline-offset-[-2px] ${archiveSuggested ? "pr-9" : "pr-6"}`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {pinned ? (
              <MapPinIcon
                aria-hidden="true"
                data-job-pinned={job.id}
                className="-mr-0.5 size-3 shrink-0 text-splash-ink"
              />
            ) : null}
            <span className="min-w-0 truncate">{label || "Untitled job"}</span>
            {disclosure && !disclosure.expanded ? (
              <span
                className="shrink-0 font-mono text-micro tabular-nums leading-none text-ink-muted"
                aria-hidden="true"
              >
                {disclosure.childCount}
              </span>
            ) : null}
          </span>
          <JobEngineLine job={job} owner={owner} />
        </Link>
        {can.archive ? (
          <div
            className={`absolute inset-y-0 right-0.5 flex items-center gap-0.5 ${archiveSuggested ? "" : "pointer-events-none group-hover:pointer-events-auto group-has-[:focus-visible]:pointer-events-auto"}`}
          >
            <button
              type="button"
              title={archiveLabel}
              aria-label={archiveLabel}
              onClick={(e) => {
                e.stopPropagation();
                actions.archive(job, Boolean(job.archivedAt));
              }}
              className={`rounded-sm p-1 transition-opacity duration-100 hover:bg-wash hover:text-ink hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-primary/40 focus-visible:outline-none coarse:p-2 ${archiveSuggested ? "bg-wash text-ink" : "text-ink-muted opacity-0 group-hover:opacity-50 group-has-[:focus-visible]:opacity-50"}`}
            >
              {job.archivedAt ? (
                <ArrowUturnLeftIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <ArchiveBoxIcon className="size-3.5" aria-hidden="true" />
              )}
            </button>
          </div>
        ) : null}
        {copyFeedback ? (
          <span
            role="status"
            aria-live="polite"
            data-copy-job-id-feedback={copyFeedback}
            className={`pointer-events-none absolute inset-y-1 right-1 flex items-center rounded-xs bg-sheet px-2 font-mono text-micro shadow-float ${
              copyFeedback === "failed" ? "text-error-ink" : "text-accent-deep"
            }`}
          >
            {copyFeedback === "failed" ? "Copy failed. Check clipboard access." : "Job ID copied"}
          </span>
        ) : null}
      </div>
      <JobTerminals job={job} />
      {hoverAnchor && !menu ? (
        <JobHoverStats
          job={job}
          spaceName={spaceName}
          anchor={hoverAnchor}
          waitingOn={waitingOn}
          waiting={waiting}
        />
      ) : null}
      {menu ? (
        <ContextMenu
          anchor={menu.anchor}
          items={items}
          label="Job actions"
          onClose={() => setMenu(null)}
          deferInteraction={menu.touch}
        />
      ) : null}
      {moving ? (
        <Suspense fallback={null}>
          <MoveJobDialog jobId={job.id} spaceId={job.spaceId} onClose={() => setMoving(false)} />
        </Suspense>
      ) : null}
      {confirming ? (
        <ConfirmDelete
          heading="Delete this job?"
          description={`Delete “${job.title}” with its events, outputs and attachments? This can't be undone.`}
          onConfirm={() => {
            setConfirming(false);
            actions.remove(job);
          }}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </>
  );
});
