import {
  ArrowTopRightOnSquareIcon,
  ArrowUpRightIcon,
  BoltIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  DocumentTextIcon,
  ExclamationTriangleIcon,
  HandRaisedIcon,
  MagnifyingGlassIcon,
  PauseCircleIcon,
  PencilSquareIcon,
  QuestionMarkCircleIcon,
  ShieldExclamationIcon,
  SparklesIcon,
  Square3Stack3DIcon,
  StopCircleIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { DirectorWorkItem, OutcomeSummary, Space } from "@turnpanel/api";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useTool, useToolPages } from "../api/hooks";
import { Button, field, IconButton } from "../design/button";
import { CheckBox, RadioGroup } from "../design/controls";
import { Outcome } from "../design/kit";
import { splitTitleEmoji } from "../design/title-emoji";
import { useVisibleNow } from "../design/visibility";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { STATUS } from "../jobs/status";
import { formatLastActive } from "../sidebar/hover-stats";
import { DirectorOutcomesStrip } from "./DirectorOutcomesStrip";
import {
  DelegatePrompt,
  type Plan,
  PlanMarkdownEditor,
  type PlanTask,
  QuickTask,
  ResponsibilitiesView,
  TaskRow,
} from "./DirectorPlan";
import { compactJobPreview, formatSpaceTitle, spaceEmoji } from "./topology-data";
import type { InspectTarget } from "./useDirectorData";
import { workGroup } from "./work-group";

interface DirectorWorkViewProps {
  activityRef?: (element: HTMLDivElement | null) => void;
  items: DirectorWorkItem[];
  outcomes?: readonly OutcomeSummary[] | undefined;
  outcomesLoading?: boolean | undefined;
  loading?: boolean | undefined;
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
type WaitingKind = "worker_need" | "approval" | "question" | "elicitation";

interface WorkTicket {
  jobId: string;
  spaceId: string;
  spaceName: string | null;
  title: string | null;
  status: DirectorWorkItem["status"];
  harness: string;
  model: string | null;
  background: boolean;
  delegated: boolean;
  updatedAt?: string | undefined;
  note?: string | undefined;
  waitingCount: number;
  waitingKind?: WaitingKind | undefined;
}

const BOARD_MIN_WIDTH = 640;

const LANES = [
  { key: "Needs attention", dot: "bg-warning" },
  { key: "In progress", dot: "bg-accent" },
  { key: "Planned", dot: "bg-sky" },
  { key: "Done", dot: "bg-ink-subtle" },
] as const;

function requestKindLabel(kind: WaitingKind | undefined, count: number): string {
  if (count > 1) return `${count} requests`;
  if (kind === "approval") return "Approval";
  if (kind === "question") return "Question";
  if (kind === "worker_need") return "Prerequisite";
  if (kind === "elicitation") return "Input";
  return "Waiting";
}

function shortModelLabel(model: string | null, harness: string): string {
  if (model) {
    return model
      .replace(/^claude-/i, "")
      .replace(/^gpt-/i, "GPT-")
      .replace(/-(\d)/g, " $1");
  }
  if (harness === "claude-code") return "Claude Code";
  if (harness === "codex") return "Codex";
  if (harness === "opencode") return "OpenCode";
  if (harness === "pi") return "Pi";
  return harness;
}

/**
 * Unified Work and Board view for Director's Operations panel:
 * - Zero nested dark boxes (flat `bg-well` cards on `bg-sheet`, matching Systems)
 * - Semantic status icons, Harness logos, Space identity tags, and humanized 1-line previews
 * - Stable geometry (`scrollbar-gutter: stable`, fixed-height summary/capture bars, skeleton parity,
 *   and non-wrapping metadata rows to eliminate flicker and layout shift)
 */
export function DirectorWorkView({
  activityRef,
  items,
  outcomes = [],
  outcomesLoading = false,
  loading = false,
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
          harness: j.harness ?? "",
          model: j.model ?? null,
          background: !!j.tasks?.some((t) => t.status === "running") || activeParents.has(j.id),
          delegated: j.origin?.kind === "director",
          updatedAt: j.updatedAt,
          waitingCount: j.status === "waiting" ? 1 : 0,
        }))
    : items.map((i) => ({
        jobId: i.jobId,
        spaceId: i.spaceId,
        spaceName: i.spaceName,
        title: i.title,
        status: i.status,
        harness: i.harness,
        model: i.model,
        background: Boolean(i.background),
        delegated: true,
        updatedAt: i.updatedAt,
        note: compactJobPreview(i.waiting[0]?.text ?? i.lastMessage),
        waitingCount: i.waiting.length,
        waitingKind: i.waiting[0]?.kind,
      }));

  const now = useVisibleNow(true, 30_000);

  useEffect(() => {
    if (!sentNotice) return;
    const t = window.setTimeout(() => setSentNotice(false), 6000);
    return () => window.clearTimeout(t);
  }, [sentNotice]);

  const term = filter.trim().toLowerCase();
  const match = (text: string) => !term || text.toLowerCase().includes(term);

  const filteredTickets = tickets.filter((t) =>
    match(`${t.title ?? ""} ${t.spaceName ?? ""} ${t.note ?? ""} ${t.status} ${t.harness} ${t.model ?? ""}`),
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
  const totalCount =
    needsAttention.length +
    inProgress.length +
    plannedTasks.length +
    doneTickets.length +
    completedTasks.length;

  const initialLoading = (all ? recent.isPending : loading) && tickets.length === 0 && plan.loading;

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
      className="@container min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain bg-sheet [scrollbar-gutter:stable]"
    >
      <div
        className={`mx-auto flex w-full flex-col gap-3 px-4 pt-3.5 pb-20 ${
          boardLayout ? "max-w-[1440px] sm:px-6" : ""
        }`}
      >
        {/* Fixed-slot toolbar: scope on the left, search / rules / Markdown controls on the right */}
        <div className="flex min-h-8 flex-wrap items-center gap-2">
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

            <IconButton
              label="Edit Markdown"
              disabled={!plan.version || Boolean(plan.draft)}
              onClick={() => {
                if (!plan.version) return;
                plan.write.reset();
                plan.setDraft(plan.version);
              }}
              className="!size-8 coarse:!size-10"
            >
              <PencilSquareIcon aria-hidden="true" className="size-4" />
            </IconButton>
          </div>
        </div>

        {/* Collapsible search input */}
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
              placeholder="Filter tickets, spaces, models or requests…"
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

        <div ref={activityRef} className="min-w-0 empty:hidden" />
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
            {/* Outcomes sit at the top of the Work tab once created through Director chat */}
            <DirectorOutcomesStrip
              outcomes={outcomes}
              loading={outcomesLoading}
              wide={boardLayout}
              onInspect={onInspect}
            />

            {/* Fixed-height workload pulse & proportion strip (zero layout shift as counts change) */}
            <WorkloadPulseBar
              waiting={needsAttention.length}
              active={inProgress.length}
              planned={plannedTasks.length}
              done={doneTickets.length + completedTasks.length}
              total={totalCount}
            />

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

            {initialLoading ? (
              <div className="flex flex-col gap-2">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="flex items-start gap-3 rounded-md bg-well p-3">
                    <span className="skeleton size-8 shrink-0 rounded-sm" />
                    <div className="flex min-w-0 flex-1 flex-col gap-2 py-0.5">
                      <span className="skeleton h-3.5 w-3/4" />
                      <span className="skeleton h-3 w-1/2" />
                    </div>
                  </div>
                ))}
              </div>
            ) : boardLayout ? (
              /* EXPANDED KANBAN BOARD: clean open columns with flat `bg-well` cards (zero nested dark boxes) */
              <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 pb-1 @[640px]:grid-cols-2 @[1080px]:grid-cols-4">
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
                      className="flex min-h-56 min-w-0 flex-col gap-2"
                    >
                      <div className="flex items-center gap-2 border-b border-line/60 px-0.5 pb-2">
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
                              <WorkTicketCard
                                key={ticket.jobId}
                                ticket={ticket}
                                showOriginBadge={all}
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
                          <p className="rounded-md bg-well/45 py-6 text-center text-micro text-ink-subtle">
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
              /* DOCKED SIDEBAR: flat `bg-well` cards directly on `bg-sheet` (zero box-in-box nesting) */
              <div className="flex flex-col gap-4">
                {needsAttention.length > 0 ? (
                  <section aria-label="Needs attention" className="flex flex-col gap-2">
                    <SectionHeading dot="bg-warning" title="Needs attention" count={needsAttention.length} />
                    <ul className="flex flex-col gap-2">
                      {needsAttention.map((ticket) => (
                        <li key={ticket.jobId}>
                          <WorkTicketCard
                            ticket={ticket}
                            showOriginBadge={all}
                            spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                            now={now}
                            onInspect={() => openInspect(ticket)}
                          />
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                {inProgress.length > 0 ? (
                  <section aria-label="In progress" className="flex flex-col gap-2">
                    <SectionHeading dot="bg-accent" title="In progress" count={inProgress.length} />
                    <ul className="flex flex-col gap-2">
                      {inProgress.map((ticket) => (
                        <li key={ticket.jobId}>
                          <WorkTicketCard
                            ticket={ticket}
                            showOriginBadge={all}
                            spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                            now={now}
                            onInspect={() => openInspect(ticket)}
                          />
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                {plannedTasks.length > 0 || completedTasks.length > 0 ? (
                  <section aria-label="Planned" className="flex flex-col gap-2">
                    <div className="flex items-center gap-2 px-0.5 text-micro font-semibold text-ink-muted">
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
                      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-sm px-0.5 py-1.5 text-micro font-semibold text-ink-muted hover:bg-wash [&::-webkit-details-marker]:hidden">
                        <span aria-hidden="true" className="size-2 rounded-full bg-ink-subtle" />
                        <span>Done</span>
                        <span className="font-mono font-normal tabular-nums text-ink-subtle">
                          {doneTickets.length}
                        </span>
                        <ChevronDownIcon className="ml-auto size-3.5 -rotate-90 transition-transform group-open/section:rotate-0" />
                      </summary>
                      <ul className="mt-2 flex flex-col gap-2">
                        {doneTickets.map((ticket) => (
                          <li key={ticket.jobId}>
                            <WorkTicketCard
                              ticket={ticket}
                              showOriginBadge={all}
                              spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                              now={now}
                              onInspect={() => openInspect(ticket)}
                            />
                          </li>
                        ))}
                      </ul>
                    </details>
                  </section>
                ) : null}

                {showStopped && stopped.length > 0 ? (
                  <section aria-label="Stopped" className="flex flex-col gap-2">
                    <SectionHeading dot="bg-error" title="Stopped" count={stopped.length} />
                    <ul className="flex flex-col gap-2">
                      {stopped.map((ticket) => (
                        <li key={ticket.jobId}>
                          <WorkTicketCard
                            ticket={ticket}
                            showOriginBadge={all}
                            spaceEmoji={spaceEmojiById.get(ticket.spaceId)}
                            now={now}
                            onInspect={() => openInspect(ticket)}
                          />
                        </li>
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

/** Fixed-height workload readout + 4px proportional status bar (zero layout shift). */
function WorkloadPulseBar({
  waiting,
  active,
  planned,
  done,
  total,
}: {
  waiting: number;
  active: number;
  planned: number;
  done: number;
  total: number;
}) {
  const pct = (n: number) => (total > 0 ? `${(n / total) * 100}%` : "0%");
  return (
    <div className="flex flex-col gap-1.5 px-0.5">
      <div className="flex min-h-5 items-center justify-between gap-2 font-mono text-micro tabular-nums">
        <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
          <span
            className={`inline-flex items-center gap-1 ${waiting > 0 ? "font-medium text-warning-ink" : "text-ink-subtle/70"}`}
          >
            <ShieldExclamationIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {waiting} waiting
          </span>
          <span
            className={`inline-flex items-center gap-1 ${active > 0 ? "font-medium text-accent-deep" : "text-ink-subtle/70"}`}
          >
            <BoltIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {active} active
          </span>
          <span className={planned > 0 ? "text-ink-muted" : "text-ink-subtle/70"}>{planned} planned</span>
        </span>
        <span className="shrink-0 text-ink-subtle">{done} done</span>
      </div>
      <div aria-hidden="true" className="flex h-1 w-full overflow-hidden rounded-full bg-well">
        {waiting > 0 ? <span className="h-full bg-warning" style={{ width: pct(waiting) }} /> : null}
        {active > 0 ? <span className="h-full bg-accent" style={{ width: pct(active) }} /> : null}
        {planned > 0 ? <span className="h-full bg-sky/75" style={{ width: pct(planned) }} /> : null}
        {done > 0 ? <span className="h-full bg-ink-subtle/35" style={{ width: pct(done) }} /> : null}
      </div>
    </div>
  );
}

function SectionHeading({ dot, title, count }: { dot: string; title: string; count: number }) {
  return (
    <h3 className="flex items-center gap-2 px-0.5 text-micro font-semibold text-ink-muted">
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
    <div className="group flex flex-col gap-2 rounded-md bg-well p-3 transition-colors duration-[140ms] hover:bg-wash">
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

function TicketStatusGlyph({ ticket, emoji }: { ticket: WorkTicket; emoji: string | null }) {
  const group = workGroup(ticket);
  const isWaiting =
    group === "Needs attention" && ticket.status !== "failed" && ticket.status !== "interrupted";
  const isFailed = ticket.status === "failed" || ticket.status === "interrupted";
  const isPaused = ticket.status === "paused_usage_limit";
  const isBackground = ticket.background && group === "In progress";
  const isRunning = group === "In progress" && !isBackground;
  const isDone = group === "Done";

  const tileTone = isFailed
    ? "bg-error/14 text-error-ink"
    : isWaiting || isPaused
      ? "bg-warning/16 text-warning-ink"
      : isBackground
        ? "bg-indigo/16 text-indigo"
        : isRunning
          ? "bg-accent/14 text-accent-deep"
          : "bg-sheet/70 text-ink-subtle";

  const cornerDot = isFailed
    ? "bg-error"
    : isWaiting || isPaused
      ? "bg-warning"
      : isRunning || isBackground
        ? "bg-accent live-dot"
        : null;

  if (emoji) {
    return (
      <span
        aria-hidden="true"
        className={`relative inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-body leading-none ${tileTone}`}
      >
        <span>{emoji}</span>
        {cornerDot ? (
          <span
            className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-well ${cornerDot}`}
          />
        ) : null}
      </span>
    );
  }

  const Icon = isFailed
    ? ExclamationTriangleIcon
    : isPaused
      ? PauseCircleIcon
      : isWaiting
        ? ticket.waitingKind === "question"
          ? QuestionMarkCircleIcon
          : ticket.waitingKind === "elicitation"
            ? HandRaisedIcon
            : ShieldExclamationIcon
        : isBackground
          ? Square3Stack3DIcon
          : isRunning
            ? BoltIcon
            : isDone
              ? CheckCircleIcon
              : StopCircleIcon;

  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex size-8 shrink-0 items-center justify-center rounded-sm ${tileTone}`}
    >
      <Icon className="size-4.5" />
      {isRunning || isBackground ? (
        <span className="live-dot absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-accent ring-2 ring-well" />
      ) : null}
    </span>
  );
}

/**
 * Clean, flat Prism Substrate ticket card used in both docked sidebar and expanded Kanban board:
 * - Zero nested dark boxes (sits directly on `bg-well`)
 * - Semantic status glyph tile (no generic grey speech bubble)
 * - Strictly single-line title + single-line non-wrapping metadata (no orphan timestamps or vertical jitter)
 * - Clean single-line request / message preview with humanized tool names
 */
function WorkTicketCard({
  ticket,
  showOriginBadge,
  spaceEmoji: spaceIcon,
  now,
  onInspect,
}: {
  ticket: WorkTicket;
  showOriginBadge: boolean;
  spaceEmoji?: string | null | undefined;
  now: number;
  onInspect: () => void;
}) {
  const { emoji, label } = splitTitleEmoji(ticket.title ?? "");
  const spaceLabel = formatSpaceTitle(ticket.spaceName ?? "A space", spaceIcon);
  const group = workGroup(ticket);
  const isWaiting =
    group === "Needs attention" && ticket.status !== "failed" && ticket.status !== "interrupted";
  const isFailed = ticket.status === "failed" || ticket.status === "interrupted";
  const isQuiet = group === "Done" || group === "Stopped";
  const modelText = shortModelLabel(ticket.model, ticket.harness);

  const statusTag = isFailed
    ? STATUS[ticket.status].word
    : ticket.background && group === "In progress"
      ? "Background"
      : group === "In progress"
        ? STATUS[ticket.status].word
        : ticket.status === "paused_usage_limit"
          ? "Paused"
          : null;

  return (
    <div className="group/ticket relative rounded-md bg-well transition-colors duration-[140ms] hover:bg-wash">
      <button type="button" onClick={onInspect} className="flex w-full min-w-0 flex-col gap-2 p-3 text-left">
        {/* Top row: semantic status icon + title + fixed-slot right timestamp */}
        <span className="flex w-full min-w-0 items-start gap-2.5">
          <TicketStatusGlyph ticket={ticket} emoji={emoji || null} />
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 items-center gap-2">
              <span
                className={`min-w-0 flex-1 truncate text-ui leading-snug ${
                  isQuiet ? "text-ink-muted" : "font-medium text-ink"
                }`}
                title={ticket.title ?? undefined}
              >
                {label || "Untitled job"}
              </span>
              {ticket.updatedAt ? (
                <time
                  dateTime={ticket.updatedAt}
                  className="shrink-0 font-mono text-micro tabular-nums text-ink-subtle transition-opacity duration-[140ms] group-hover/ticket:opacity-0 [@media(hover:none)]:mr-7 [@media(hover:none)]:group-hover/ticket:opacity-100"
                >
                  {formatLastActive(ticket.updatedAt, now)}
                </time>
              ) : null}
            </span>

            {/* Single-line non-wrapping metadata: Space · HarnessLogo + Model · optional status */}
            <span className="flex h-4.5 min-w-0 items-center gap-2 overflow-hidden text-micro text-ink-muted">
              <span className="min-w-0 max-w-[42%] shrink truncate" title={spaceLabel}>
                {spaceLabel}
              </span>
              {ticket.harness || ticket.model ? (
                <>
                  <span aria-hidden="true" className="shrink-0 text-ink-subtle/60">
                    ·
                  </span>
                  <span className="inline-flex min-w-0 shrink items-center gap-1.5 text-ink-subtle">
                    {ticket.harness ? (
                      <HarnessLogo id={ticket.harness} label={ticket.harness} className="size-3.5 shrink-0" />
                    ) : null}
                    <span className="truncate font-mono">{modelText}</span>
                  </span>
                </>
              ) : null}
              {showOriginBadge && ticket.delegated ? (
                <span
                  title="Started by Director"
                  className="inline-flex shrink-0 items-center gap-0.5 text-accent-deep"
                >
                  <SparklesIcon aria-hidden="true" className="size-3" />
                </span>
              ) : null}
              {statusTag ? (
                <span
                  className={`ml-auto shrink-0 font-medium ${
                    isFailed ? "text-error-ink" : ticket.background ? "text-indigo" : "text-accent-deep"
                  }`}
                >
                  {statusTag}
                </span>
              ) : null}
            </span>
          </span>
        </span>

        {/* Bottom 1-line strip: waiting request callout OR quiet message preview */}
        {isWaiting ? (
          <span className="flex w-full min-w-0 items-center gap-2 border-t border-line/50 pt-2 text-micro">
            <span className="shrink-0 font-medium text-warning-ink">
              {requestKindLabel(ticket.waitingKind, ticket.waitingCount)}
            </span>
            <span className="min-w-0 flex-1 truncate text-ink-muted">
              {ticket.note || "Needs your response to continue"}
            </span>
          </span>
        ) : ticket.note ? (
          <span
            className={`block w-full truncate border-t border-line/40 pt-1.5 text-micro ${
              isQuiet ? "text-ink-subtle" : "text-ink-muted"
            }`}
          >
            {ticket.note}
          </span>
        ) : null}
      </button>

      {/* Hover-revealed external link overlays the timestamp slot cleanly with zero width loss */}
      <Link
        to={`/spaces/${ticket.spaceId}/jobs/${ticket.jobId}`}
        aria-label={`Open ${label || "job"} in space`}
        title="Open in space"
        className="absolute top-2.5 right-2.5 inline-flex size-7 items-center justify-center rounded-sm bg-well text-ink-subtle opacity-0 transition-opacity duration-[140ms] hover:bg-sheet hover:text-ink focus-visible:opacity-100 group-hover/ticket:opacity-100 [@media(hover:none)]:opacity-100"
      >
        <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3.5" />
      </Link>
    </div>
  );
}
