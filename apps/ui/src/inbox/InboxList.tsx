import {
  AtSymbolIcon,
  BellIcon,
  ChatBubbleLeftEllipsisIcon,
  CheckCircleIcon,
  CheckIcon,
  Cog6ToothIcon,
  ExclamationTriangleIcon,
  HandRaisedIcon,
  InboxIcon,
  KeyIcon,
  PauseCircleIcon,
  PuzzlePieceIcon,
  ServerStackIcon,
  ShieldExclamationIcon,
  SparklesIcon,
  ViewColumnsIcon,
  XCircleIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { ApprovalOption, Space } from "@turnpanel/api";
import { type ComponentType, type ReactNode, type SVGProps, useCallback, useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { toolKey, useTool, useToolMutation, useToolPages } from "../api/hooks";
import { Button, field } from "../design/button";
import {
  Chip,
  EmptyState,
  ErrorBlock,
  Outcome,
  RadioGroup,
  RowsSkeleton,
  Select,
  TONES,
  type Tone,
} from "../design/kit";
import { Time } from "../design/time";
import { Tip } from "../design/tip";
import { useInboxCounts } from "./counts";
import { InboxKanbanBoard } from "./InboxKanbanBoard";
import {
  dayGroup,
  type Notification,
  notificationBody,
  PRIORITY_WORDS,
  type Priority,
  safeRoute,
} from "./notify";

/** Refetches every inbox list, Kanban backlog and badge count after a change. */
export function useRefreshInbox() {
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries({ queryKey: toolKey("notifications.list", null) });
    void client.invalidateQueries({ queryKey: toolKey("notifications.counts", null) });
    void client.invalidateQueries({ queryKey: toolKey("inbox.tasks.list", null) });
  }, [client]);
}

const isReject = (o: ApprovalOption) => o.kind === "reject_once" || o.kind === "reject_always";

/** Allow once is the recommended answer; allow always a quieter second; deny once quiet; deny always a danger tint. */
const OPTION_VARIANT: Record<ApprovalOption["kind"], "primary" | "neutral" | "ghost" | "danger"> = {
  allow_once: "primary",
  allow_always: "neutral",
  reject_once: "ghost",
  reject_always: "danger",
};

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/** What a notification is about, at a glance: an icon for its kind and the hue of its outcome (design.md, Spectrum). */
function kindMark(n: Pick<Notification, "kind" | "type">): { icon: Icon; tone: Tone } {
  switch (n.kind) {
    case "job.finished":
    case "automation.finished":
      return { icon: CheckCircleIcon, tone: "success" };
    case "job.failed":
      return { icon: XCircleIcon, tone: "danger" };
    case "job.usage_paused":
      return { icon: PauseCircleIcon, tone: "neutral" };
    case "job.question":
    case "job.input":
      return { icon: ChatBubbleLeftEllipsisIcon, tone: "warning" };
  }
  switch (n.type) {
    case "needs_you":
      return { icon: HandRaisedIcon, tone: "warning" };
    case "automation_failed":
      return { icon: ExclamationTriangleIcon, tone: "danger" };
    case "agent":
      return { icon: SparklesIcon, tone: "splash" };
    case "access":
      return { icon: KeyIcon, tone: "neutral" };
    case "integration":
      return { icon: PuzzlePieceIcon, tone: "neutral" };
    case "security":
      return { icon: ShieldExclamationIcon, tone: "danger" };
    case "mention":
      return { icon: AtSymbolIcon, tone: "info" };
    default:
      return { icon: ServerStackIcon, tone: "neutral" };
  }
}

/** The kind's icon on a small tile, in its hue while unread and quiet once read, with the unread dot on its corner. */
function KindTile({ n, unread }: { n: Notification; unread: boolean }) {
  const { icon: Glyph, tone } = kindMark(n);
  return (
    <span
      aria-hidden="true"
      className={`relative mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-sm ${unread ? TONES[tone] : "bg-wash text-ink-subtle"}`}
    >
      <Glyph className="size-4.5" />
      {unread ? (
        <span
          data-unread=""
          className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-sky ring-2 ring-well"
        />
      ) : null}
    </span>
  );
}

function Row({ n, spaceName }: { n: Notification; spaceName?: string | undefined }) {
  const refresh = useRefreshInbox();
  const mark = useToolMutation("notifications.markRead", { onSuccess: refresh });
  const respond = useToolMutation("jobs.respond", { space: n.spaceId ?? undefined });
  const unread = n.readAt === null;
  const route = safeRoute(n.link?.route);
  const markRead = () => {
    if (unread) mark.mutate({ ids: [n.id] });
  };
  // Only a request still waiting is answered here; once read it is history.
  const request = unread ? n.request : null;
  const approval = request?.kind === "approval" && request.options.length > 0 ? request : null;
  const jobRoute = route ?? (request && n.spaceId ? `/spaces/${n.spaceId}/jobs/${request.jobId}` : null);

  // A deny option that carries a note to the agent, as on the job's own card ("Deny with a note").
  const withNote = approval?.options.find((o) => isReject(o) && o.feedback);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState("");

  const answer = (option: ApprovalOption, feedback?: string) => {
    if (!approval) return;
    respond.mutate(
      {
        jobId: approval.jobId,
        requestId: approval.requestId,
        optionId: option.id,
        ...(feedback ? { answer: feedback } : {}),
      },
      { onSuccess: () => mark.mutate({ ids: [n.id] }) },
    );
  };
  const sendNote = () => {
    if (withNote && note.trim()) answer(withNote, note.trim());
  };

  const body = notificationBody(n);
  const content: ReactNode = (
    <span className="flex items-start gap-3">
      <KindTile n={n} unread={unread} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-start gap-2 sm:items-center">
          <span
            className={`min-w-0 flex-1 text-ui max-sm:line-clamp-2 sm:truncate ${unread ? "font-semibold text-ink" : "text-ink-muted"}`}
          >
            {unread ? <span className="sr-only">Unread: </span> : null}
            {n.title}
          </span>
          {unread && n.priority === "urgent" ? <Chip tone="warning">{PRIORITY_WORDS.urgent}</Chip> : null}
          <Time iso={n.createdAt} className="shrink-0" />
        </span>
        {spaceName || body ? (
          <span
            className={
              n.kind === "job.failed"
                ? "block text-micro text-ink-muted [overflow-wrap:anywhere]"
                : "block truncate text-micro text-ink-subtle"
            }
            title={body || undefined}
          >
            {spaceName ? <span className="font-medium text-ink-muted">{spaceName}</span> : null}
            {spaceName && body ? " · " : null}
            {body}
          </span>
        ) : null}
      </span>
    </span>
  );
  const rowClass =
    "block min-h-12 min-w-0 flex-1 px-3.5 py-2.5 text-left transition-colors duration-[140ms] hover:bg-wash coarse:min-h-14";
  // A waiting request is the loudest thing in the list: the approval card's warm tint (design.md, Approval card).
  const waiting = request !== null;

  return (
    <li
      data-notification={n.id}
      className={`group flex flex-col ${
        waiting
          ? "rounded-md border border-[color-mix(in_oklab,var(--color-warning)_32%,var(--color-line))] bg-[color-mix(in_oklab,var(--color-warning)_9%,var(--color-sheet))]"
          : ""
      }`}
    >
      <div className="flex items-start">
        {route ? (
          <Link to={route} className={rowClass} onClick={markRead}>
            {content}
          </Link>
        ) : (
          <button type="button" className={rowClass} onClick={markRead}>
            {content}
          </button>
        )}
        {/* Always reserved, so times line up whether or not a row can still be marked read. */}
        <span className="flex w-10 shrink-0 justify-center pt-2.5 max-sm:hidden coarse:hidden">
          {unread && !waiting ? (
            <Tip label="Mark read">
              <button
                type="button"
                aria-label="Mark read"
                disabled={mark.isPending}
                onClick={markRead}
                className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted opacity-0 transition-opacity duration-100 hover:bg-wash hover:text-ink focus-visible:opacity-100 group-hover:opacity-100"
              >
                <CheckIcon aria-hidden="true" className="size-4.5" />
              </button>
            </Tip>
          ) : null}
        </span>
      </div>
      {approval ? (
        <div className="flex flex-col gap-2 pb-3 pl-[58px] pr-3.5">
          {approval.summary ? (
            <code
              title={approval.summary}
              className="block truncate rounded-xs border border-line bg-sheet px-2.5 py-1.5 font-mono text-micro text-ink"
            >
              {approval.summary}
            </code>
          ) : null}
          {writing && withNote ? (
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                sendNote();
              }}
            >
              <label className="flex flex-col gap-1">
                <span className="text-micro font-medium text-ink">Tell it what to do instead</span>
                <textarea
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      sendNote();
                    }
                    if (e.key === "Escape") setWriting(false);
                  }}
                  rows={2}
                  className={`${field} h-auto min-h-16 resize-y py-2`}
                  placeholder="Don't run that. Instead..."
                />
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={respond.isPending}
                  onClick={() => setWriting(false)}
                >
                  Back
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={respond.isPending || mark.isPending || !note.trim()}
                >
                  Deny and send
                </Button>
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {[...approval.options.filter((o) => !isReject(o)), ...approval.options.filter(isReject)].map(
                (o) => (
                  <Button
                    key={o.id}
                    size="sm"
                    variant={OPTION_VARIANT[o.kind]}
                    disabled={respond.isPending || mark.isPending}
                    onClick={() => answer(o)}
                  >
                    {o.label}
                  </Button>
                ),
              )}
              {withNote ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={respond.isPending || mark.isPending}
                  onClick={() => setWriting(true)}
                >
                  Deny with a note
                </Button>
              ) : null}
            </div>
          )}
          {respond.error ? <Outcome error={respond.error} /> : null}
        </div>
      ) : request && jobRoute ? (
        <div className="pb-3 pl-[58px] pr-3.5">
          <Link
            to={jobRoute}
            onClick={markRead}
            className="inline-flex h-8 items-center rounded-sm bg-primary px-3 text-ui font-medium text-primary-content hover:brightness-[.88] coarse:h-11"
          >
            Answer
          </Link>
        </div>
      ) : null}
    </li>
  );
}

type Show = "all" | "unread";
type InboxView = "overview" | "board" | "feed";
type PriorityFilter = "all" | Priority;

/** The list cut into days, newest first, keeping the server's order inside each. */
function byDay(items: readonly Notification[]): [string, Notification[]][] {
  const groups = new Map<string, Notification[]>();
  for (const n of items) {
    const day = dayGroup(n.createdAt);
    groups.set(day, [...(groups.get(day) ?? []), n]);
  }
  return [...groups];
}

const VIEW_TABS: readonly { id: InboxView; label: string; Icon: typeof InboxIcon }[] = [
  { id: "overview", label: "Overview", Icon: InboxIcon },
  { id: "board", label: "Action board", Icon: ViewColumnsIcon },
  { id: "feed", label: "Notifications", Icon: BellIcon },
];

/**
 * Redesigned Inbox: combines a Director/user Kanban Action Board for decisions, feedback and input
 * with a structured Notifications triage feed (pinning waiting approvals and questions on top).
 */
export function InboxList({ spaceId, spaces }: { spaceId?: string; spaces?: readonly Space[] }) {
  const [view, setView] = useState<InboxView>("overview");
  const location = useLocation();
  const taskId = new URLSearchParams(location.search).get("task");
  useEffect(() => {
    if (taskId) setView("board");
  }, [location.key, taskId]);
  const [show, setShow] = useState<Show>("all");
  const [priority, setPriority] = useState<PriorityFilter>("all");
  const refresh = useRefreshInbox();
  const counts = useInboxCounts();
  const markAll = useToolMutation("notifications.markRead", { onSuccess: refresh });

  const tasksQuery = useTool(
    "inbox.tasks.list",
    { includeDone: true, ...(spaceId ? { spaceId } : {}) },
    { staleTime: 10_000, retry: false },
  );
  const page = tasksQuery.data?.items ?? [];
  const outsidePage = !!taskId && !page.some((t) => t.id === taskId);
  const target = useTool(
    "inbox.tasks.list",
    { taskId: taskId ?? "", ...(spaceId ? { spaceId } : {}) },
    { enabled: outsidePage, retry: false, staleTime: 0 },
  );
  const linked = outsidePage && target.isSuccess && target.data.items.find((t) => t.id === taskId);
  const tasks = linked ? [linked, ...page] : page;
  const needsActionTasks = tasks.filter((t) => t.status === "needs_action").length;
  const openTasks = tasks.filter((t) => t.status !== "done").length;

  const pages = useToolPages("notifications.list", {
    limit: 30,
    unreadOnly: show === "unread",
    ...(spaceId ? { spaceId } : {}),
    ...(priority !== "all" ? { priority } : {}),
  });
  const items = pages.data?.pages.flatMap((p) => p.items) ?? [];
  const listUnread = pages.data?.pages[0]?.unread ?? 0;
  const unread = counts.data
    ? spaceId
      ? (counts.data.spaces[spaceId]?.unread ?? 0)
      : counts.data.unread
    : listUnread;
  const names = new Map((spaces ?? []).map((s) => [s.id, s.name]));

  const waitingItems = items.filter((n) => n.readAt === null && n.request !== null);
  const regularItems = items.filter((n) => !(n.readAt === null && n.request !== null));
  const waitingTotal = waitingItems.length + needsActionTasks;

  return (
    <div className="flex flex-col gap-5">
      {/* Top Pulse Summary Strip */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <button
          type="button"
          onClick={() => setView("overview")}
          className={`flex items-center justify-between rounded-md border px-3.5 py-2.5 text-left transition-colors duration-[140ms] ${
            waitingTotal > 0
              ? "border-[color-mix(in_oklab,var(--color-warning)_36%,var(--color-line))] bg-[color-mix(in_oklab,var(--color-warning)_8%,var(--color-well))] hover:bg-[color-mix(in_oklab,var(--color-warning)_12%,var(--color-well))]"
              : "border-line bg-well hover:bg-wash"
          }`}
        >
          <div>
            <p className="text-micro font-medium text-ink-muted">Waiting on you</p>
            <p className="mt-0.5 text-micro text-ink-subtle">Approvals, decisions & input</p>
          </div>
          <span
            className={`font-display text-xl font-semibold tabular-nums ${
              waitingTotal > 0 ? "text-warning-ink" : "text-ink"
            }`}
          >
            {waitingTotal}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setView("board")}
          className="flex items-center justify-between rounded-md border border-line bg-well px-3.5 py-2.5 text-left transition-colors duration-[140ms] hover:bg-wash"
        >
          <div>
            <p className="text-micro font-medium text-ink-muted">Action board</p>
            <p className="mt-0.5 text-micro text-ink-subtle">Director & personal backlog</p>
          </div>
          <span className="font-display text-xl font-semibold text-ink tabular-nums">{openTasks}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setView("feed");
            setShow("unread");
          }}
          className="flex items-center justify-between rounded-md border border-line bg-well px-3.5 py-2.5 text-left transition-colors duration-[140ms] hover:bg-wash"
        >
          <div>
            <p className="text-micro font-medium text-ink-muted">Unread updates</p>
            <p className="mt-0.5 text-micro text-ink-subtle">Alerts & space activity</p>
          </div>
          <span className="font-display text-xl font-semibold text-ink tabular-nums">{unread}</span>
        </button>
      </div>

      {/* Primary Toolbar: View switcher + Filters + Mark all read + Settings */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
        <nav aria-label="Inbox views" className="inline-flex items-center gap-1">
          {VIEW_TABS.map(({ id, label, Icon }) => {
            const active = view === id;
            const badge = id === "board" ? openTasks : id === "feed" ? unread : 0;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => setView(id)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-sm px-2.5 text-ui transition-colors duration-[140ms] coarse:h-10 ${
                  active ? "bg-well font-medium text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
                }`}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span>{label}</span>
                {badge > 0 ? (
                  <span className="font-mono text-micro text-ink-subtle tabular-nums">{badge}</span>
                ) : null}
              </button>
            );
          })}
        </nav>

        <span className="flex-1" />

        {view !== "board" ? (
          <>
            <RadioGroup<Show>
              variant="segmented"
              label="Show"
              value={show}
              onValueChange={setShow}
              options={[
                { value: "all", label: "All" },
                { value: "unread", label: "Unread" },
              ]}
            />
            <Select<PriorityFilter>
              size="sm"
              width="w-36"
              label="Priority"
              value={priority}
              onValueChange={setPriority}
              options={[
                { value: "all", label: "Any priority" },
                { value: "urgent", label: PRIORITY_WORDS.urgent },
                { value: "important", label: PRIORITY_WORDS.important },
                { value: "info", label: PRIORITY_WORDS.info },
              ]}
            />
            <Button
              size="sm"
              variant="ghost"
              disabled={unread === 0 || markAll.isPending}
              onClick={() => markAll.mutate({ all: true, ...(spaceId ? { spaceId } : {}) })}
            >
              Mark all read
            </Button>
          </>
        ) : null}

        <Tip label="Notification settings">
          <Link
            to="/settings/notifications"
            aria-label="Notification settings"
            className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
          >
            <Cog6ToothIcon aria-hidden="true" className="size-5" />
          </Link>
        </Tip>
      </div>

      {markAll.error ? <Outcome error={markAll.error} /> : null}

      {/* Action Board (Kanban) */}
      {view === "board" || (view === "overview" && tasks.length > 0) ? (
        <InboxKanbanBoard
          tasks={tasks}
          spaces={spaces}
          spaceId={spaceId}
          compact={view === "overview"}
          onExpandBoard={view === "overview" ? () => setView("board") : undefined}
        />
      ) : null}

      {/* Notifications Triage Feed */}
      {view !== "board" ? (
        pages.isPending ? (
          <RowsSkeleton label="Loading notifications" rows={6} />
        ) : pages.isError ? (
          <ErrorBlock error={pages.error} onRetry={() => void pages.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState title="You're all caught up">
            {show === "unread" || priority !== "all"
              ? "Nothing matches these filters."
              : spaceId
                ? "What needs you or finishes in this space shows up here."
                : "What needs you or finishes in your spaces shows up here."}
          </EmptyState>
        ) : (
          <section aria-label="Notifications" className="flex flex-col gap-5">
            {waitingItems.length > 0 ? (
              <section aria-label="Needs your response" className="flex flex-col gap-2">
                <div className="flex items-center justify-between px-0.5">
                  <h2 className="flex items-center gap-2 text-micro font-semibold text-warning-ink">
                    <span aria-hidden="true" className="size-2 rounded-full bg-warning" />
                    Needs your response
                    <span className="font-mono font-normal tabular-nums">{waitingItems.length}</span>
                  </h2>
                </div>
                <ul className="flex flex-col gap-2">
                  {waitingItems.map((n) => (
                    <Row
                      key={n.id}
                      n={n}
                      spaceName={!spaceId && n.spaceId ? (names.get(n.spaceId) ?? undefined) : undefined}
                    />
                  ))}
                </ul>
              </section>
            ) : null}

            {byDay(regularItems).map(([day, group]) => (
              <section key={day} aria-label={day} className="flex flex-col gap-1.5">
                <h2 className="px-0.5 text-micro font-semibold text-ink-subtle">{day}</h2>
                <ul className="divide-y divide-line overflow-hidden rounded-md border border-line bg-well">
                  {group.map((n) => (
                    <Row
                      key={n.id}
                      n={n}
                      spaceName={!spaceId && n.spaceId ? (names.get(n.spaceId) ?? undefined) : undefined}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </section>
        )
      ) : null}

      {view !== "board" && pages.hasNextPage ? (
        <Button
          variant="neutral"
          className="self-start"
          disabled={pages.isFetchingNextPage}
          onClick={() => void pages.fetchNextPage()}
        >
          {pages.isFetchingNextPage ? "Loading" : "Load more"}
        </Button>
      ) : null}
    </div>
  );
}
