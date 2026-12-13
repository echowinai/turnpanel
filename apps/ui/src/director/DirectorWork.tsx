import { CheckCircleIcon, XMarkIcon } from "@heroicons/react/24/outline";
import type { DirectorWorkItem } from "@turnpanel/api";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { pluralise } from "../design/format";
import { Loaded } from "../design/kit";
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
export function DirectorWorkPanel({ onClose }: { onClose: () => void }) {
  const work = useDirectorWork();
  const me = useSession().data;
  const owner = me ? { id: me.id, name: me.name, image: me.image, you: true } : undefined;
  const now = useVisibleNow(true, 30_000);
  return (
    <aside
      aria-label="Director's work"
      className="flex h-full min-h-0 w-full flex-col border-l border-line bg-frame"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2">
        <h2 className="font-display text-body font-semibold">Work</h2>
        {work.data ? (
          <span className="text-micro text-ink-subtle">{pluralise(work.data.items.length, "job")}</span>
        ) : null}
        <button
          type="button"
          aria-label="Close work"
          title="Close"
          onClick={onClose}
          className="ml-auto inline-flex size-7 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
        >
          <XMarkIcon aria-hidden="true" className="size-4" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <Loaded
          query={work}
          label="Loading Director's work"
          isEmpty={(d) => d.items.length === 0}
          empty={
            <p className="px-4 py-6 text-ui text-ink-muted">
              Nothing running. Jobs Director starts in your spaces show here until it archives them.
            </p>
          }
        >
          {(d) => {
            const groups = Object.groupBy(d.items, workGroup);
            return GROUPS.map((group) => {
              const items = groups[group];
              if (!items?.length) return null;
              return (
                <section key={group} aria-label={group} className="mt-3">
                  <h3 className="flex items-center gap-2 px-2 pb-1 text-micro font-semibold text-ink-muted">
                    {group}
                    <span className="font-mono font-normal text-ink-subtle">{items.length}</span>
                  </h3>
                  <ul>
                    {items.map((item) => (
                      <WorkRow key={item.jobId} item={item} owner={owner} now={now} />
                    ))}
                  </ul>
                </section>
              );
            });
          }}
        </Loaded>
      </div>
    </aside>
  );
}

const GROUPS = ["Needs attention", "In progress", "Done", "Stopped"] as const;

function workGroup(item: DirectorWorkItem): (typeof GROUPS)[number] {
  switch (item.status) {
    case "waiting":
    case "paused_usage_limit":
    case "failed":
      return "Needs attention";
    case "running":
    case "starting":
    case "queued":
      return "In progress";
    case "idle":
      return item.background ? "In progress" : "Done";
    case "completed":
      return "Done";
    case "interrupted":
    case "superseded":
    case "stopped":
      return "Stopped";
  }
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
        className="flex min-w-0 items-start gap-1 rounded-md px-1.5 py-2 hover:bg-wash focus-visible:bg-wash"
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
          <span className="flex min-w-0 items-center justify-between gap-1.5">
            <JobEngineLine job={item} owner={owner} />
            <time className="shrink-0 font-mono text-micro text-ink-subtle" dateTime={item.updatedAt}>
              {formatLastActive(item.updatedAt, now)}
            </time>
          </span>
          <span className="flex min-w-0 items-center gap-1 text-micro text-ink-muted">
            <span className="truncate" title={space}>
              {space}
            </span>
            <span aria-hidden="true">·</span>
            <span className={`shrink-0 ${tone}`}>{status}</span>
          </span>
          {first ? (
            <span className="line-clamp-2 text-micro text-warning-ink [overflow-wrap:anywhere]">
              {item.waiting.length > 1 ? `${item.waiting.length} requests. ` : ""}
              {first.text}
            </span>
          ) : item.lastMessage ? (
            <span
              className={`text-micro ${quiet ? "truncate text-ink-subtle" : "line-clamp-2 text-ink-muted [overflow-wrap:anywhere]"}`}
            >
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
