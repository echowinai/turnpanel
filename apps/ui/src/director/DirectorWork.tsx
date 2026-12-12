import { XMarkIcon } from "@heroicons/react/24/outline";
import type { DirectorWorkItem } from "@turnpanel/api";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { relativeTime } from "../design/format";
import { Loaded } from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { statusLook } from "../jobs/status";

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
  return (
    <aside
      aria-label="Director's work"
      className="flex h-full min-h-0 w-full flex-col border-l border-line bg-sheet"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2">
        <h2 className="font-display text-body font-semibold">Work</h2>
        {work.data ? <span className="text-micro text-ink-subtle">{work.data.items.length} open</span> : null}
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
      <div className="min-h-0 flex-1 overflow-y-auto">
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
          {(d) => (
            <ul className="flex flex-col">
              {d.items.map((item) => (
                <WorkRow key={item.jobId} item={item} />
              ))}
            </ul>
          )}
        </Loaded>
      </div>
    </aside>
  );
}

function WorkRow({ item }: { item: DirectorWorkItem }) {
  const look = statusLook({ status: item.status }, item.waiting.length ? "an answer" : undefined);
  const to = `/spaces/${item.spaceId}/jobs/${item.jobId}`;
  const first = item.waiting[0];
  return (
    <li className="border-b border-line last:border-b-0">
      <Link to={to} className="flex flex-col gap-1 px-4 py-3 hover:bg-wash focus-visible:bg-wash">
        <span className="flex min-w-0 items-center gap-2">
          <StatusDot look={item.waiting.length ? "attention" : look.dot} small />
          <span
            className="min-w-0 flex-1 truncate text-ui font-medium text-ink"
            title={item.title ?? undefined}
          >
            {item.title ?? "Untitled job"}
          </span>
        </span>
        <span className="truncate text-micro text-ink-subtle">
          {[item.spaceName ?? "A space", look.word, relativeTime(item.updatedAt)].join(" · ")}
        </span>
        {first ? (
          <span className="line-clamp-2 text-micro text-warning-ink">
            {item.waiting.length > 1 ? `${item.waiting.length} requests. ` : ""}
            {first.text}
          </span>
        ) : item.lastMessage ? (
          <span className="line-clamp-2 text-micro text-ink-muted">{item.lastMessage}</span>
        ) : null}
      </Link>
    </li>
  );
}
