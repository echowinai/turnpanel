import {
  ArrowTopRightOnSquareIcon,
  ArrowUpRightIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  DocumentTextIcon,
  MagnifyingGlassIcon,
  PencilSquareIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { DirectorWorkItem, Space } from "@turnpanel/api";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useTool, useToolPages } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button, field, IconButton } from "../design/button";
import { CheckBox, RadioGroup } from "../design/controls";
import { Outcome } from "../design/kit";
import { splitTitleEmoji } from "../design/title-emoji";
import { useVisibleNow } from "../design/visibility";
import { BACKGROUND_WORD, STATUS, statusLook } from "../jobs/status";
import { formatLastActive } from "../sidebar/hover-stats";
import {
  JobEngineLine,
  JobHoverStats,
  JobLeadingEmoji,
  type JobOwner,
  jobDotClass,
  useJobHover,
} from "../sidebar/JobRow";
import {
  DelegatePrompt,
  type Plan,
  PlanMarkdownEditor,
  type PlanTask,
  QuickTask,
  ResponsibilitiesView,
  TaskRow,
} from "./DirectorPlan";
import { formatSpaceTitle, spaceEmoji } from "./topology-data";
import type { InspectTarget } from "./useDirectorData";
import { workGroup } from "./work-group";

interface DirectorWorkViewProps {
  items: DirectorWorkItem[];
  spaces?: readonly Space[] | undefined;
  workError: Error | null;
  plan: Plan;
  space: string;
  jobId: string;
  paused: boolean;
  /** True when the Operations panel is expanded full width; hints multi-column board layout immediately. */
  expanded?: boolean | undefined;
  onInspect: (target: InspectTarget) => void;
  onChatActivity?: (() => void) | undefined;
}

type ScopeMode = "delegated" | "all";

interface WorkTicket {
  jobId: string;
  spaceId: string;
  spaceName: string | null;
  title: string | null;
  status: DirectorWorkItem["status"];
  background: boolean;
  updatedAt?: string | undefined;
  note?: string | undefined;
  waitingCount: number;
  /** Present for delegated jobs from `director.work`, enabling engine badge and hover stats. */
  source?: DirectorWorkItem | undefined;
}

const BOARD_MIN_WIDTH = 640;

const LANES = [
  { key: "Needs attention", dot: "bg-warning" },
  { key: "In progress", dot: "bg-accent" },
  { key: "Planned", dot: "bg-sky" },
  { key: "Done", dot: "bg-ink-subtle" },
] as const;

/**
 * Unified Work and Board view for Director's Operations panel.
 * Combines live delegated or cross-space jobs, planned Markdown tasks (`/work/Director/Plan.md`),
 * quick capture, delegation and standing Responsibilities in one adaptive surface:
 * - Compact stacked ticket stream when docked beside Director Chat (`< 640px`)
 * - Multi-column Kanban board when expanded (`>= 640px`, 2 columns at 640px, 4 at 1080px)
 */
export function DirectorWorkView({
  items,
  spaces: propSpaces = [],
  workError,
  plan,
  space,
  jobId,
  paused,
  expanded = false,
  onInspect,
  onChatActivity,
}: DirectorWorkViewProps) {
  const [scope, setScope] = useState<ScopeMode>("delegated");
  const [showRules, setShowRules] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [showStopped, setShowStopped] = useState(false);
  const [delegating, setDelegating] = useState<PlanTask | null>(null);
  const [sentNotice, setSentNotice] = useState(false);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [wideContainer, setWideContainer] = useState(expanded);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      setWideContainer(expanded);
      return;
    }
    const measure = () => {
      // In tests without layout metrics (`clientWidth === 0`), fall back to the `expanded` hint.
      setWideContainer(el.clientWidth > 0 ? el.clientWidth >= BOARD_MIN_WIDTH : expanded);
    };
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, [expanded]);

  const boardLayout = expanded || wideContainer;

  const all = scope === "all";
  const recent = useToolPages("jobs.recent", { limit: 100 }, { enabled: all });
  const spacesQuery = useTool("spaces.list", {}, { enabled: all });
  const knownSpaces = spacesQuery.data?.items ?? propSpaces;
  const spaceEmojiById = new Map(knownSpaces.map((s) => [s.id, spaceEmoji(s)]));
  const recentJobs = recent.data?.pages.flatMap((p) => p.items) ?? [];

  const activeParents = new Set(
    recentJobs
      .filter((j) => j.origin?.kind === "harness_subagent" && ["running", "starting"].includes(j.status))
      .map((j) => j.parentJobId),
  );

  const tickets: WorkTicket[] = all
    ? recentJobs
        .filter((j) => j.spaceId !== space)
        .map((j) => ({
          jobId: j.id,
          spaceId: j.spaceId,
          spaceName: knownSpaces.find((s) => s.id === j.spaceId)?.name ?? null,
          title: j.title,
          status: j.status,
          background: !!j.tasks?.some((t) => t.status === "running") || activeParents.has(j.id),
          updatedAt: j.updatedAt,
          waitingCount: j.status === "waiting" ? 1 : 0,
        }))
    : items.map((i) => ({
        jobId: i.jobId,
        spaceId: i.spaceId,
        spaceName: i.spaceName,
        title: i.title,
        status: i.status,
        background: Boolean(i.background),
        updatedAt: i.updatedAt,
        note: i.waiting[0]?.text ?? i.lastMessage ?? undefined,
        waitingCount: i.waiting.length,
        source: i,
      }));

  const me = useSession().data;
  const owner: JobOwner | undefined = me
    ? { id: me.id, name: me.name, image: me.image, you: true }
    : undefined;
  const now = useVisibleNow(true, 30_000);

  useEffect(() => {
    if (!sentNotice) return;
    const t = window.setTimeout(() => setSentNotice(false), 6000);
    return () => window.clearTimeout(t);
  }, [sentNotice]);

  const term = filter.trim().toLowerCase();
  const match = (text: string) => !term || text.toLowerCase().includes(term);

  const filteredTickets = tickets.filter((t) =>
    match(`${t.title ?? ""} ${t.spaceName ?? ""} ${t.note ?? ""} ${t.status}`),
  );
  const groups = Object.groupBy(filteredTickets, workGroup);

  const matchingTasks = plan.tasks.filter((t) => match(t.text));
  const plannedTasks = matchingTasks.filter(
    (t) => !t.done && !tickets.some((c) => t.link === `/spaces/${c.spaceId}/jobs/${c.jobId}`),
  );
  const completedTasks = matchingTasks.filter((t) => t.done);
  const stopped = groups.Stopped ?? [];

  const needsAttention = groups["Needs attention"] ?? [];
  const inProgress = groups["In progress"] ?? [];
  const doneTickets = groups.Done ?? [];
  const hasActiveWork = needsAttention.length > 0 || inProgress.length > 0 || plannedTasks.length > 0;

  const visibleBoardLanes = showStopped ? [...LANES, { key: "Stopped" as const, dot: "bg-error" }] : LANES;

  const openInspect = (t: WorkTicket) =>
    onInspect({
      kind: "job",
      spaceId: t.spaceId,
      spaceName: t.spaceName ?? undefined,
      jobId: t.jobId,
      title: t.title ?? undefined,
    });

  return (
    <div
      ref={scrollerRef}
      className="@container min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
    >
      <div
        className={`mx-auto flex w-full flex-col gap-3.5 px-4 pt-3.5 pb-20 ${
          boardLayout ? "max-w-[1440px] sm:px-6" : ""
        }`}
      >
        {/* Single calm toolbar: scope on the left, subtle search / rules / Markdown controls on the right */}
        <div className="flex flex-wrap items-center gap-2">
          {!showRules ? (
            <RadioGroup
              label="Job scope"
              variant="segmented"
              value={scope}
              onValueChange={setScope}
              options={[
                { value: "delegated", label: "Delegated" },
                { value: "all", label: "All spaces" },
              ]}
            />
          ) : (
            <span className="text-micro font-semibold text-ink-muted">Plan &amp; rules</span>
          )}

          <div className="ml-auto flex items-center gap-1">
            {!showRules ? (
              <IconButton
                label="Search work"
                aria-pressed={searchOpen || filter.length > 0}
                onClick={() => {
                  if (searchOpen && !filter) {
                    setSearchOpen(false);
                  } else {
                    setSearchOpen(true);
                    requestAnimationFrame(() => searchInputRef.current?.focus());
                  }
                }}
                className={`!size-8 coarse:!size-10 ${searchOpen || filter ? "bg-well text-ink" : ""}`}
              >
                <MagnifyingGlassIcon aria-hidden="true" className="size-4" />
              </IconButton>
            ) : null}

            <button
              type="button"
              aria-pressed={showRules}
              onClick={() => setShowRules((v) => !v)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-sm px-2 text-micro font-medium transition-colors duration-[140ms] coarse:h-10 ${
                showRules ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
              }`}
            >
              <DocumentTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span>Rules</span>
            </button>

            {plan.version && !plan.draft ? (
              <IconButton
                label="Edit Markdown"
                onClick={() => {
                  plan.write.reset();
                  plan.setDraft(plan.version ?? null);
                }}
                className="!size-8 coarse:!size-10"
              >
                <PencilSquareIcon aria-hidden="true" className="size-4" />
              </IconButton>
            ) : null}
          </div>
        </div>

        {/* Collapsible search input (keeps the docked sidebar clean unless actively filtering) */}
        {!showRules && (searchOpen || filter.length > 0) ? (
          <div className="relative flex items-center">
            <MagnifyingGlassIcon
              aria-hidden="true"
              className="pointer-events-none absolute left-3 size-4 text-ink-subtle"
            />
            <input
              ref={searchInputRef}
              type="search"
              aria-label="Filter work"
              placeholder="Filter tickets, tasks or spaces…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setFilter("");
                  setSearchOpen(false);
                }
              }}
              className={`${field} !h-8 !pr-8 !pl-9 !text-ui coarse:!h-11`}
            />
            {filter ? (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => {
                  setFilter("");
                  setSearchOpen(false);
                }}
                className="absolute right-2 inline-flex size-6 items-center justify-center rounded-xs text-ink-subtle hover:bg-wash hover:text-ink"
              >
                <XMarkIcon aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </div>
        ) : null}

        {workError ? <Outcome error={workError} /> : null}
        {all && recent.error ? <Outcome error={recent.error} /> : null}
        {plan.error ? <Outcome error={plan.error} /> : null}
        {plan.write.error ? <Outcome error={plan.write.error} /> : null}

        {plan.draft ? (
          <PlanMarkdownEditor plan={plan} />
        ) : showRules ? (
          <ResponsibilitiesView
            plan={plan}
            jobId={jobId}
            space={space}
            paused={paused}
            onSent={onChatActivity}
          />
        ) : (
          <>
            <QuickTask plan={plan} />

            {delegating ? (
              <DelegatePrompt
                task={delegating}
                tasks={plan.tasks}
                jobId={jobId}
                space={space}
                paused={paused}
                onDone={() => {
                  setDelegating(null);
                  setSentNotice(true);
                  onChatActivity?.();
                }}
                onCancel={() => setDelegating(null)}
              />
            ) : null}

            {sentNotice ? (
              <div role="status" className="flex items-center justify-between gap-2 text-ui text-accent-deep">
                <span>Sent to Director. Follow progress in chat.</span>
                <button
                  type="button"
                  aria-label="Dismiss notice"
                  onClick={() => setSentNotice(false)}
                  className="inline-flex size-6 items-center justify-center rounded-xs text-ink-subtle hover:bg-wash hover:text-ink"
                >
                  <XMarkIcon aria-hidden="true" className="size-3.5" />
                </button>
              </div>
            ) : null}

            {boardLayout ? (
              /* WIDE / EXPANDED: Multi-column responsive Kanban board (2 cols >= 640px, 4 cols >= 1080px) */
              <div className="grid min-h-0 flex-1 grid-cols-1 gap-3.5 pb-1 @[640px]:grid-cols-2 @[1080px]:grid-cols-4">
                {visibleBoardLanes.map((lane) => {
                  const laneTickets = lane.key === "Planned" ? [] : (groups[lane.key] ?? []);
                  const count =
                    lane.key === "Planned"
                      ? plannedTasks.length
                      : lane.key === "Done"
                        ? laneTickets.length + completedTasks.length
                        : laneTickets.length;
                  return (
                    <section
                      key={lane.key}
                      aria-label={lane.key}
                      className="flex min-h-56 min-w-0 flex-col rounded-md bg-well p-3"
                    >
                      <div className="flex items-center gap-2 px-1.5 pb-2.5">
                        <span aria-hidden="true" className={`size-2 rounded-full ${lane.dot}`} />
                        <h3 className="text-micro font-semibold text-ink-muted">{lane.key}</h3>
                        <span className="ml-auto font-mono text-micro tabular-nums text-ink-subtle">
                          {count}
                        </span>
                      </div>

                      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain">
                        {lane.key === "Planned" ? (
                          plannedTasks.map((t) => (
                            <PlannedTaskCard
                              key={t.line}
                              task={t}
                              busy={plan.write.isPending}
                              paused={paused}
                              onToggle={() => plan.toggle(t)}
                              onDelegate={() => {
                                setSentNotice(false);
                                setDelegating(t);
                              }}
                            />
                          ))
                        ) : (
                          <>
                            {laneTickets.map((ticket) => (
                              <BoardTicketCard
                                key={ticket.jobId}
                                ticket={ticket}
                                lane={lane.key}
                                spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                                now={now}
                                onInspect={() => openInspect(ticket)}
                              />
                            ))}
                            {lane.key === "Done"
                              ? completedTasks.map((t) => (
                                  <PlannedTaskCard
                                    key={t.line}
                                    task={t}
                                    busy={plan.write.isPending}
                                    paused={paused}
                                    onToggle={() => plan.toggle(t)}
                                    onDelegate={() => {
                                      setSentNotice(false);
                                      setDelegating(t);
                                    }}
                                  />
                                ))
                              : null}
                          </>
                        )}

                        {count === 0 ? (
                          <p className="py-6 text-center text-micro text-ink-subtle">
                            {all && recent.isFetching
                              ? "Loading…"
                              : lane.key === "Planned"
                                ? "No planned tasks"
                                : "Nothing here"}
                          </p>
                        ) : null}
                      </div>
                    </section>
                  );
                })}
              </div>
            ) : (
              /* DOCKED SIDEBAR: Compact, priority-ordered ticket sections with zero wasted height */
              <div className="flex flex-col gap-4">
                {needsAttention.length > 0 ? (
                  <section aria-label="Needs attention" className="flex flex-col gap-1.5">
                    <SectionHeading dot="bg-warning" title="Needs attention" count={needsAttention.length} />
                    <ul className="flex flex-col gap-1 rounded-md bg-well p-1.5">
                      {needsAttention.map((ticket) => (
                        <CompactTicketRow
                          key={ticket.jobId}
                          ticket={ticket}
                          spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                          owner={owner}
                          now={now}
                          onInspect={() => openInspect(ticket)}
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {inProgress.length > 0 ? (
                  <section aria-label="In progress" className="flex flex-col gap-1.5">
                    <SectionHeading dot="bg-accent" title="In progress" count={inProgress.length} />
                    <ul className="flex flex-col gap-1 rounded-md bg-well p-1.5">
                      {inProgress.map((ticket) => (
                        <CompactTicketRow
                          key={ticket.jobId}
                          ticket={ticket}
                          spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                          owner={owner}
                          now={now}
                          onInspect={() => openInspect(ticket)}
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {plannedTasks.length > 0 || completedTasks.length > 0 ? (
                  <section aria-label="Planned" className="flex flex-col gap-1.5">
                    <div className="flex items-center gap-2 px-1 text-micro font-semibold text-ink-muted">
                      <span aria-hidden="true" className="size-2 rounded-full bg-sky" />
                      <h3>Planned</h3>
                      <span className="font-mono font-normal tabular-nums text-ink-subtle">
                        {plannedTasks.length}
                      </span>
                      {completedTasks.length > 0 ? (
                        <span className="ml-auto font-mono font-normal tabular-nums text-ink-subtle">
                          {completedTasks.length}/{matchingTasks.length} done
                        </span>
                      ) : null}
                    </div>
                    <ul className="flex flex-col gap-0.5 rounded-md bg-well p-1.5">
                      {plannedTasks.map((task) => (
                        <TaskRow
                          key={task.line}
                          task={task}
                          busy={plan.write.isPending}
                          paused={paused}
                          onToggle={() => plan.toggle(task)}
                          onDelegate={() => {
                            setSentNotice(false);
                            setDelegating(task);
                          }}
                        />
                      ))}
                      {completedTasks.map((task) => (
                        <TaskRow
                          key={task.line}
                          task={task}
                          busy={plan.write.isPending}
                          paused={paused}
                          onToggle={() => plan.toggle(task)}
                          onDelegate={() => {
                            setSentNotice(false);
                            setDelegating(task);
                          }}
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {doneTickets.length > 0 ? (
                  <section aria-label="Done">
                    <details open={!hasActiveWork && doneTickets.length <= 4} className="group/section">
                      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-sm px-1 py-1.5 text-micro font-semibold text-ink-muted hover:bg-wash [&::-webkit-details-marker]:hidden">
                        <span aria-hidden="true" className="size-2 rounded-full bg-ink-subtle" />
                        <span>Done</span>
                        <span className="font-mono font-normal tabular-nums text-ink-subtle">
                          {doneTickets.length}
                        </span>
                        <ChevronDownIcon className="ml-auto size-3.5 -rotate-90 transition-transform group-open/section:rotate-0" />
                      </summary>
                      <ul className="mt-1 flex flex-col gap-1 rounded-md bg-well p-1.5">
                        {doneTickets.map((ticket) => (
                          <CompactTicketRow
                            key={ticket.jobId}
                            ticket={ticket}
                            spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                            owner={owner}
                            now={now}
                            onInspect={() => openInspect(ticket)}
                          />
                        ))}
                      </ul>
                    </details>
                  </section>
                ) : null}

                {showStopped && stopped.length > 0 ? (
                  <section aria-label="Stopped" className="flex flex-col gap-1.5">
                    <SectionHeading dot="bg-error" title="Stopped" count={stopped.length} />
                    <ul className="flex flex-col gap-1 rounded-md bg-well p-1.5">
                      {stopped.map((ticket) => (
                        <CompactTicketRow
                          key={ticket.jobId}
                          ticket={ticket}
                          spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                          owner={owner}
                          now={now}
                          onInspect={() => openInspect(ticket)}
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {!hasActiveWork &&
                doneTickets.length === 0 &&
                completedTasks.length === 0 &&
                stopped.length === 0 ? (
                  <div className="rounded-md bg-well px-4 py-6 text-center text-ui text-ink-muted">
                    <p>
                      {all && recent.isFetching
                        ? "Loading jobs across spaces…"
                        : term
                          ? "No work matches that filter."
                          : "Add a task above, then delegate it when you are ready and track the job here."}
                    </p>
                    {term ? (
                      <button
                        type="button"
                        onClick={() => {
                          setFilter("");
                          setSearchOpen(false);
                        }}
                        className="mt-2.5 rounded-sm bg-sheet px-3 py-1.5 text-micro font-medium text-ink hover:bg-wash"
                      >
                        Clear filter
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}

            {/* Shared footer actions for Stopped jobs and All-spaces pagination */}
            {stopped.length > 0 || all ? (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {stopped.length > 0 ? (
                  <Button size="sm" variant="ghost" onClick={() => setShowStopped((v) => !v)}>
                    {showStopped ? "Hide stopped" : `Show stopped (${stopped.length})`}
                  </Button>
                ) : null}
                {all ? (
                  <>
                    <Button
                      size="sm"
                      variant="neutral"
                      onClick={() => void recent.refetch()}
                      disabled={recent.isFetching}
                    >
                      Refresh
                    </Button>
                    {recent.hasNextPage ? (
                      <Button
                        size="sm"
                        variant="neutral"
                        disabled={recent.isFetching}
                        onClick={() => void recent.fetchNextPage()}
                      >
                        Load more jobs
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function SectionHeading({ dot, title, count }: { dot: string; title: string; count: number }) {
  return (
    <h3 className="flex items-center gap-2 px-1 text-micro font-semibold text-ink-muted">
      <span aria-hidden="true" className={`size-2 rounded-full ${dot}`} />
      {title}
      <span className="font-mono font-normal tabular-nums text-ink-subtle">{count}</span>
    </h3>
  );
}

function PlannedTaskCard({
  task,
  busy,
  paused,
  onToggle,
  onDelegate,
}: {
  task: PlanTask;
  busy: boolean;
  paused: boolean;
  onToggle: () => void;
  onDelegate: () => void;
}) {
  return (
    <div className="group flex flex-col gap-2 rounded-sm bg-sheet p-3 transition-colors duration-[140ms] hover:bg-wash">
      <div className="flex items-start gap-2.5">
        <CheckBox
          label={task.text}
          checked={task.done}
          disabled={busy}
          onCheckedChange={() => !busy && onToggle()}
          className="mt-0.5"
        />
        <span
          className={`min-w-0 flex-1 text-ui [overflow-wrap:anywhere] ${
            task.done ? "text-ink-subtle line-through" : "text-ink"
          }`}
        >
          {task.text}
        </span>
      </div>
      {!task.done ? (
        <div className="flex items-center justify-end gap-1">
          <Button size="sm" variant="ghost" disabled={paused} onClick={onDelegate}>
            Delegate
            <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function BoardTicketCard({
  ticket,
  lane,
  spaceEmoji: spaceIcon,
  now,
  onInspect,
}: {
  ticket: WorkTicket;
  lane: string;
  spaceEmoji?: string | null | undefined;
  now: number;
  onInspect: () => void;
}) {
  const { emoji, label } = splitTitleEmoji(ticket.title ?? "");
  const waiting = lane === "Needs attention";
  return (
    <div className="group relative flex flex-col gap-1.5 rounded-sm bg-sheet p-3 transition-colors duration-[140ms] hover:bg-wash">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-micro text-ink-subtle">
          {formatSpaceTitle(ticket.spaceName ?? ticket.spaceId, spaceIcon)}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {ticket.updatedAt ? (
            <time className="font-mono text-micro text-ink-subtle" dateTime={ticket.updatedAt}>
              {formatLastActive(ticket.updatedAt, now)}
            </time>
          ) : null}
          <Link
            to={`/spaces/${ticket.spaceId}/jobs/${ticket.jobId}`}
            aria-label={`Open ${label || "job"} in space`}
            title="Open in space"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-xs text-ink-subtle opacity-0 hover:bg-well hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
          >
            <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3.5" />
          </Link>
        </div>
      </div>
      <button type="button" onClick={onInspect} className="flex flex-col gap-1.5 text-left">
        <span className="flex items-start gap-1.5">
          {emoji ? <JobLeadingEmoji emoji={emoji} /> : null}
          <span className="min-w-0 flex-1 text-ui font-medium text-ink [overflow-wrap:anywhere]">
            {label || "Untitled job"}
          </span>
        </span>
        <span
          className={`text-micro ${
            waiting ? "text-warning-ink" : lane === "In progress" ? "text-accent-deep" : "text-ink-subtle"
          }`}
        >
          {ticket.background && ticket.status === "idle"
            ? "Working in background"
            : STATUS[ticket.status].word}
        </span>
        {ticket.note ? (
          <p className="line-clamp-2 text-micro text-ink-muted [overflow-wrap:anywhere]">{ticket.note}</p>
        ) : null}
      </button>
    </div>
  );
}

function CompactTicketRow({
  ticket,
  spaceEmoji: spaceIcon,
  owner,
  now,
  onInspect,
}: {
  ticket: WorkTicket;
  spaceEmoji?: string | null | undefined;
  owner?: JobOwner | undefined;
  now: number;
  onInspect: () => void;
}) {
  const { rowRef, hoverAnchor, startHover, clearHover } = useJobHover<HTMLButtonElement>();
  const { emoji, label } = splitTitleEmoji(ticket.title ?? "");
  const space = formatSpaceTitle(ticket.spaceName ?? "A space", spaceIcon);
  const waiting = ticket.waitingCount > 0 ? "an answer" : undefined;
  const background = ticket.background ? BACKGROUND_WORD : undefined;
  const status = background ?? statusLook({ status: ticket.status }, waiting).word;
  const group = workGroup(ticket);
  const done = group === "Done";
  const quiet = done || group === "Stopped";
  const tone =
    ticket.status === "failed"
      ? "text-error-ink"
      : group === "Needs attention"
        ? "text-warning-ink"
        : quiet
          ? "text-ink-subtle"
          : "text-accent-deep";

  return (
    <li className="group flex items-center gap-1 rounded-sm bg-sheet transition-colors duration-[140ms] hover:bg-wash">
      <button
        type="button"
        ref={rowRef}
        onMouseEnter={ticket.source ? startHover : undefined}
        onMouseLeave={ticket.source ? clearHover : undefined}
        onClick={onInspect}
        className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-left"
      >
        <span className={quiet ? "shrink-0 opacity-60" : "shrink-0"}>
          <JobLeadingEmoji emoji={emoji} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={`min-w-0 flex-1 truncate text-ui ${quiet ? "text-ink-muted" : "font-medium text-ink"}`}
              title={ticket.title ?? undefined}
            >
              {label || "Untitled job"}
            </span>
            {done ? (
              <CheckCircleIcon aria-hidden="true" className="size-4 shrink-0 text-ink-subtle" />
            ) : (
              <span
                aria-hidden="true"
                className={`size-2 shrink-0 rounded-full ${jobDotClass({ status: ticket.status, archivedAt: null }, null, background)}`}
              />
            )}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-micro text-ink-muted">
            <span className="max-w-[44%] truncate" title={space}>
              {space}
            </span>
            <span className={tone}>{status}</span>
            {ticket.source ? <JobEngineLine job={ticket.source} owner={owner} /> : null}
            {ticket.updatedAt ? (
              <time className="ml-auto shrink-0 font-mono text-ink-subtle" dateTime={ticket.updatedAt}>
                {formatLastActive(ticket.updatedAt, now)}
              </time>
            ) : null}
          </span>
          {ticket.note ? (
            <span
              className={
                ticket.waitingCount > 0
                  ? "line-clamp-2 text-micro text-warning-ink [overflow-wrap:anywhere]"
                  : `truncate text-micro ${quiet ? "text-ink-subtle" : "text-ink-muted"}`
              }
            >
              {ticket.waitingCount > 1 ? `${ticket.waitingCount} requests. ` : ""}
              {ticket.note}
            </span>
          ) : null}
        </span>
      </button>
      <Link
        to={`/spaces/${ticket.spaceId}/jobs/${ticket.jobId}`}
        aria-label={`Open ${label || "job"} in space`}
        title="Open in space"
        className="mr-2 inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-ink-subtle opacity-0 hover:bg-well hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
      >
        <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4" />
      </Link>
      {hoverAnchor && ticket.source ? (
        <JobHoverStats job={ticket.source} spaceName={space} anchor={hoverAnchor} waiting={waiting} />
      ) : null}
    </li>
  );
}
