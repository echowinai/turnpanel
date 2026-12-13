import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  MapIcon,
  QueueListIcon,
  ViewColumnsIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { DirectorWorkItem } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { Outcome } from "../design/kit";
import { splitTitleEmoji } from "../design/title-emoji";
import { useVisibleNow } from "../design/visibility";
import { BACKGROUND_WORD, statusLook } from "../jobs/status";
import { formatLastActive } from "../sidebar/hover-stats";
import {
  JobEngineLine,
  JobHoverStats,
  JobLeadingEmoji,
  type JobOwner,
  jobDotClass,
  useJobHover,
} from "../sidebar/JobRow";
import { DirectorBoard } from "./DirectorBoard";
import { DirectorMap } from "./DirectorMap";
import { PlanPanel, usePlan } from "./DirectorPlan";
import { GROUPS, workGroup } from "./work-group";

/** The jobs Director started and hasn't archived (director.md section 11), kept current by `director:<personId>`. */
export function useDirectorWork(enabled = true) {
  return useTool("director.work", {}, { refetchInterval: 30_000, retry: false, enabled });
}

/** How many of Director's jobs wait on an answer: the Work button's count. */
export const waitingCount = (items: readonly DirectorWorkItem[]) =>
  items.filter((i) => i.waiting.length > 0).length;

/**
 * The Work panel beside Director's chat: every job it is running in other spaces, what each waits on, and what it
 * last said. Each opens the job itself, where its person can read, answer or step in.
 */
export function DirectorWorkPanel({
  onClose,
  visible = true,
  expanded,
  toggleExpand,
  space,
  jobId,
  paused,
}: {
  onClose: () => void;
  visible?: boolean;
  expanded?: boolean;
  toggleExpand?: (() => void) | undefined;
  space: string;
  jobId: string;
  paused: boolean;
}) {
  const tabs = ["Work", "Kanban", "Map"] as const;
  const icons = { Work: QueueListIcon, Kanban: ViewColumnsIcon, Map: MapIcon };
  const [tab, setTab] = useState<(typeof tabs)[number]>("Work");
  const plan = usePlan(space, visible && tab !== "Map");
  const work = useDirectorWork(visible);
  const me = useSession().data;
  const owner = me ? { id: me.id, name: me.name, image: me.image, you: true } : undefined;
  const now = useVisibleNow(true, 30_000);
  const groups = Object.groupBy(work.data?.items ?? [], workGroup);
  const rows = (history: boolean) =>
    GROUPS.map((group) => {
      const items = groups[group];
      if (!items?.length || history !== (group === "Done" || group === "Stopped")) return null;
      return (
        <section key={group} aria-label={group}>
          <details open={!history || items.length <= 3} className="group/section">
            <summary className="flex cursor-pointer list-none items-center gap-2 rounded-sm px-1 py-1.5 text-micro font-semibold text-ink-muted hover:bg-wash [&::-webkit-details-marker]:hidden">
              <span
                className={`size-2 rounded-full ${group === "Needs attention" ? "bg-warning" : group === "In progress" ? "bg-accent" : "bg-ink-subtle"}`}
              />
              {group}
              <span className="font-mono font-normal text-ink-subtle">{items.length}</span>
              <ChevronDownIcon className="ml-auto size-3.5 -rotate-90 group-open/section:rotate-0" />
            </summary>
            <ul>
              {items.map((item) => (
                <WorkRow key={item.jobId} item={item} owner={owner} now={now} />
              ))}
            </ul>
          </details>
        </section>
      );
    });
  if (!visible) return null;
  return (
    <aside
      aria-label="Director's work"
      className="flex h-full min-h-0 w-full flex-col border-l border-line bg-frame"
    >
      <header className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-2">
        <div className="flex min-w-0 items-center rounded-md bg-well p-0.5">
          {tabs.map((t) => {
            const Icon = icons[t];
            return (
              <button
                type="button"
                key={t}
                aria-pressed={tab === t}
                onClick={() => setTab(t)}
                className={`inline-flex items-center gap-1.5 rounded-sm px-2 py-1.5 text-ui font-medium coarse:min-h-11 ${tab === t ? "bg-sheet text-splash-ink shadow-sm" : "text-ink-muted hover:text-ink"}`}
              >
                <Icon className="size-4 shrink-0" aria-hidden="true" />
                {t}
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex shrink-0">
          {toggleExpand && (
            <button
              type="button"
              className="inline-flex size-7 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
              onClick={toggleExpand}
              aria-label={expanded ? "Return to split view" : "Expand work"}
            >
              {expanded ? (
                <ArrowsPointingInIcon className="size-4" />
              ) : (
                <ArrowsPointingOutIcon className="size-4" />
              )}
            </button>
          )}
          <button
            type="button"
            aria-label="Close work"
            title="Close"
            onClick={onClose}
            className="ml-auto inline-flex size-7 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
          >
            <XMarkIcon aria-hidden="true" className="size-4" />
          </button>
        </div>
      </header>
      {work.error && tab !== "Map" && <Outcome error={work.error} />}
      {tab === "Map" ? (
        <DirectorMap />
      ) : tab === "Kanban" ? (
        <DirectorBoard
          plan={plan}
          items={work.data?.items ?? []}
          space={space}
          editPlan={() => setTab("Work")}
        />
      ) : (
        <PlanPanel
          plan={plan}
          jobId={jobId}
          space={space}
          paused={paused}
          live={rows(false)}
          history={
            work.data?.items.length === 0 && !plan.tasks.length ? (
              <p className="px-1 py-2 text-ui text-ink-muted">
                Add an idea above. Delegate it when you’re ready and track the job here.
              </p>
            ) : (
              rows(true)
            )
          }
        />
      )}
    </aside>
  );
}

function WorkRow({ item, owner, now }: { item: DirectorWorkItem; owner?: JobOwner; now: number }) {
  const { rowRef, hoverAnchor, startHover, clearHover } = useJobHover<HTMLAnchorElement>();
  const { emoji, label } = splitTitleEmoji(item.title ?? "");
  const space = item.spaceName ?? "A space";
  const first = item.waiting[0];
  const waiting = first ? "an answer" : undefined;
  const background = item.background ? BACKGROUND_WORD : undefined;
  const status = background ?? statusLook(item, waiting).word;
  const group = workGroup(item);
  const done = group === "Done";
  const quiet = done || group === "Stopped";
  const tone =
    item.status === "failed"
      ? "text-error-ink"
      : group === "Needs attention"
        ? "text-warning-ink"
        : quiet
          ? "text-ink-subtle"
          : "text-accent-deep";
  return (
    <li>
      <Link
        ref={rowRef}
        onMouseEnter={startHover}
        onMouseLeave={clearHover}
        to={`/spaces/${item.spaceId}/jobs/${item.jobId}`}
        className="flex min-w-0 items-start gap-1 rounded-md px-1 py-1.5 hover:bg-wash focus-visible:bg-wash"
      >
        <span className={quiet ? "shrink-0 opacity-60" : "shrink-0"}>
          <JobLeadingEmoji emoji={emoji} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={`min-w-0 flex-1 truncate text-ui ${quiet ? "text-ink-muted" : "font-medium text-ink"}`}
              title={item.title ?? undefined}
            >
              {label || "Untitled job"}
            </span>
            {done ? (
              <CheckCircleIcon aria-hidden="true" className="size-4 shrink-0 text-ink-subtle" />
            ) : (
              <span
                aria-hidden="true"
                className={`mr-1 size-2 shrink-0 rounded-full ${jobDotClass({ status: item.status, archivedAt: null }, null, background)}`}
              />
            )}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-micro text-ink-muted">
            <span className="max-w-[40%] truncate" title={space}>
              {space}
            </span>
            <span className={tone}>{status}</span>
            <JobEngineLine job={item} owner={owner} />
            <time className="ml-auto shrink-0 text-ink-subtle" dateTime={item.updatedAt}>
              {formatLastActive(item.updatedAt, now)}
            </time>
          </span>
          {first ? (
            <span className="line-clamp-2 text-micro text-warning-ink [overflow-wrap:anywhere]">
              {item.waiting.length > 1 ? `${item.waiting.length} requests. ` : ""}
              {first.text}
            </span>
          ) : item.lastMessage ? (
            <span className={`text-micro ${quiet ? "truncate text-ink-subtle" : "truncate text-ink-muted"}`}>
              {item.lastMessage}
            </span>
          ) : null}
        </span>
      </Link>
      {hoverAnchor ? (
        <JobHoverStats
          job={item}
          spaceName={space}
          anchor={hoverAnchor}
          waitingOn={background}
          waiting={waiting}
        />
      ) : null}
    </li>
  );
}
