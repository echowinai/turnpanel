import { ChevronDownIcon } from "@heroicons/react/24/outline";
import type { DirectorWorkItem, Space } from "@turnpanel/api";
import { useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { type DotLook, StatusDot } from "../design/status-dot";
import { BACKGROUND_WORD, STATUS } from "../jobs/status";
import { formatSpaceTitle, spaceEmoji } from "./topology-data";
import { isActiveWork, requestKindLabel } from "./work-group";

/** How long a job that just ended stays, saying how it ended, before it leaves the chat. */
export const ENDED_MS = 8000;
/** Up to this many jobs show at once; with more, one of these lines becomes the "more" button. */
const LINES = 3;

interface Tracked {
  items: readonly DirectorWorkItem[] | undefined;
  active: ReadonlySet<string>;
  /** Jobs seen working here that have since ended, and when each leaves. */
  ended: ReadonlyMap<string, number>;
}

/** What was working in `prev` and is listed as over in `items` has just ended. A job no longer listed just leaves. */
function track(prev: Tracked, items: Tracked["items"]): Tracked {
  const active = new Set<string>();
  const ended = new Map<string, number>();
  for (const item of items ?? []) {
    if (isActiveWork(item)) active.add(item.jobId);
    else if (prev.active.has(item.jobId)) ended.set(item.jobId, Date.now() + ENDED_MS);
    else {
      const until = prev.ended.get(item.jobId);
      if (until !== undefined) ended.set(item.jobId, until);
    }
  }
  return { items, active, ended };
}

/** The jobs to show: every active one, and for a moment each that ended while the chat was open. */
function useShownJobs(items: readonly DirectorWorkItem[] | undefined) {
  const [tracked, setTracked] = useState<Tracked>(() =>
    track({ items: undefined, active: new Set(), ended: new Map() }, items),
  );
  // Followed while rendering, so a job that ends keeps its row (and a person's focus on it).
  let now = tracked;
  if (tracked.items !== items) {
    now = track(tracked, items);
    setTracked(now);
  }
  const { ended } = now;
  useEffect(() => {
    if (ended.size === 0) return;
    const timer = setTimeout(
      () =>
        setTracked((t) => ({
          ...t,
          ended: new Map([...t.ended].filter(([, until]) => until > Date.now())),
        })),
      Math.max(0, Math.min(...ended.values()) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [ended]);
  // Waiting first, then the newest. Not by latest activity, which would reorder rows under a person's pointer.
  return (items ?? [])
    .filter((i) => now.active.has(i.jobId) || ended.has(i.jobId))
    .sort(
      (a, b) =>
        Number(b.status === "waiting") - Number(a.status === "waiting") ||
        b.createdAt.localeCompare(a.createdAt) ||
        a.jobId.localeCompare(b.jobId),
    );
}

function look(item: DirectorWorkItem): { word: string; dot: DotLook; ink: string } {
  // Director may be the one to answer, so this names what is asked and never says "Needs you".
  if (item.status === "waiting")
    return {
      word: item.waiting.length
        ? `Waiting: ${requestKindLabel(item.waiting[0]?.kind, item.waiting.length).toLowerCase()}`
        : "Waiting",
      dot: "attention",
      ink: "text-warning-ink",
    };
  if (item.status === "idle" && item.background)
    return { word: BACKGROUND_WORD, dot: "running", ink: "text-ink-muted" };
  const { word, dot } = STATUS[item.status];
  return {
    word,
    dot: item.status === "idle" || item.status === "completed" ? "ok" : dot,
    ink: dot === "failed" ? "text-error-ink" : "text-ink-muted",
  };
}

const titleOf = (item: DirectorWorkItem) => item.title?.trim() || "Untitled job";

/**
 * The jobs Director started that are at work now, pinned at the top of its chat (director.md section 11). It reads
 * `director.work`, which lists only this person's own Director's jobs, and shows a title, space and state: never
 * what a job said or asks.
 */
export function DirectorActiveJobs({
  items,
  spaces,
  name,
}: {
  /** `director.work`'s items as the query holds them (the same array until they change); undefined until read. */
  items: readonly DirectorWorkItem[] | undefined;
  spaces: readonly Space[];
  name: string;
}) {
  const shown = useShownJobs(items);
  const [open, setOpen] = useState(false);
  const listId = useId();

  const active = shown.filter(isActiveWork);
  const waiting = active.filter((i) => i.status === "waiting").length;
  const folds = shown.length > LINES;
  const rows = folds && !open ? shown.slice(0, LINES - 1) : shown;
  const hidden = shown.slice(LINES - 1);
  const hiddenWaiting = hidden.filter((i) => i.status === "waiting").length;

  // Spoken when a job starts, waits or ends, not each time one of them does something.
  const spoken = [
    ...shown.filter((i) => !isActiveWork(i)).map((i) => `${titleOf(i)}: ${look(i).word}.`),
    active.length
      ? `${active.length} ${active.length === 1 ? "job" : "jobs"} in progress${waiting ? `, ${waiting} waiting` : ""}.`
      : "",
  ]
    .join(" ")
    .trim();

  return (
    <>
      <p role="status" className="sr-only">
        {spoken}
      </p>
      {shown.length ? (
        <section aria-label={`Jobs ${name} is working on`} className="mt-2 rounded-md bg-well p-1">
          <ul id={listId} className="max-h-[min(34dvh,20rem)] overflow-y-auto overscroll-contain">
            {rows.map((item) => {
              const title = titleOf(item);
              const space = formatSpaceTitle(
                item.spaceName ?? "A space",
                spaceEmoji(spaces.find((s) => s.id === item.spaceId)),
              );
              const { word, dot, ink } = look(item);
              return (
                <li key={item.jobId}>
                  <Link
                    to={`/spaces/${item.spaceId}/jobs/${item.jobId}`}
                    aria-label={`${title}, ${space}, ${word}`}
                    className="flex min-h-9 min-w-0 items-center gap-3 rounded-sm px-3 py-1 text-ui transition-colors duration-[140ms] hover:bg-wash focus-visible:-outline-offset-2 coarse:min-h-11"
                  >
                    <StatusDot look={dot} small />
                    {/* One line; the space goes under the title where the chat is narrow. */}
                    <span className="flex min-w-0 flex-1 items-baseline gap-2 @max-[40rem]/director-chat:flex-col @max-[40rem]/director-chat:gap-0">
                      <span className="max-w-full min-w-0 truncate font-medium text-ink" title={title}>
                        {title}
                      </span>
                      <span
                        className="max-w-[40%] shrink-0 truncate text-micro text-ink-muted @max-[40rem]/director-chat:max-w-full"
                        title={space}
                      >
                        {space}
                      </span>
                    </span>
                    <span className={`shrink-0 text-micro ${ink}`}>{word}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
          {folds ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={listId}
              onClick={() => setOpen((v) => !v)}
              className="flex min-h-9 w-full items-center gap-3 rounded-sm px-3 text-left text-micro font-medium text-ink-muted transition-colors duration-[140ms] hover:bg-wash hover:text-ink focus-visible:-outline-offset-2 coarse:min-h-11"
            >
              <ChevronDownIcon
                aria-hidden="true"
                className={`size-2.5 shrink-0 stroke-[3] ${open ? "rotate-180" : ""}`}
              />
              {open
                ? "Show fewer jobs"
                : `${hidden.length} more jobs${hiddenWaiting ? `, ${hiddenWaiting} waiting` : ""}`}
            </button>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
