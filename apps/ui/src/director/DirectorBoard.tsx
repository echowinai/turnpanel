import type { DirectorWorkItem } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { useTool, useToolPages } from "../api/hooks";
import { Button, field } from "../design/button";
import { Outcome } from "../design/kit";
import { STATUS } from "../jobs/status";
import { type Plan, QuickTask } from "./DirectorPlan";
import { workGroup } from "./work-group";

type Card = Pick<DirectorWorkItem, "title" | "jobId" | "spaceId" | "spaceName" | "status" | "background"> & {
  note?: string | undefined;
};
export function DirectorBoard({
  items,
  plan,
  editPlan,
  space,
}: {
  items: DirectorWorkItem[];
  plan: Plan;
  editPlan: () => void;
  space: string;
}) {
  const [all, setAll] = useState(false);
  const [filter, setFilter] = useState("");
  const recent = useToolPages("jobs.recent", { limit: 100 }, { enabled: all });
  const spaces = useTool("spaces.list", {}, { enabled: all });
  const jobs = recent.data?.pages.flatMap((p) => p.items) ?? [];
  const activeParents = new Set(
    jobs
      .filter((j) => j.origin?.kind === "harness_subagent" && ["running", "starting"].includes(j.status))
      .map((j) => j.parentJobId),
  );
  const cards: Card[] = all
    ? jobs
        .filter((j) => j.spaceId !== space)
        .map((j) => ({
          title: j.title,
          jobId: j.id,
          status: j.status,
          spaceId: j.spaceId,
          spaceName: spaces.data?.items.find((s) => s.id === j.spaceId)?.name ?? null,
          background: !!j.tasks?.some((t) => t.status === "running") || activeParents.has(j.id),
        }))
    : items.map((i) => ({ ...i, note: i.waiting[0]?.text ?? i.lastMessage ?? undefined }));
  const match = (text: string) => text.toLowerCase().includes(filter.trim().toLowerCase());
  const groups = Object.groupBy(
    cards.filter((c) => match(`${c.title} ${c.spaceName}`)),
    workGroup,
  );
  const planned = plan.tasks.filter(
    (t) => !t.done && match(t.text) && !cards.some((c) => t.link === `/spaces/${c.spaceId}/jobs/${c.jobId}`),
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 p-2">
        <input
          className={`${field} min-w-24 flex-1`}
          type="search"
          aria-label="Filter cards"
          placeholder="Search work…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Button size="sm" aria-pressed={all} onClick={() => setAll(!all)}>
          {all ? "Show delegated only" : "All jobs"}
        </Button>
        {all && (
          <Button size="sm" onClick={() => void recent.refetch()} disabled={recent.isFetching}>
            Refresh
          </Button>
        )}
        {all && recent.hasNextPage && (
          <Button size="sm" disabled={recent.isFetching} onClick={() => void recent.fetchNextPage()}>
            Load more jobs
          </Button>
        )}
      </div>
      {all && recent.error && <Outcome error={recent.error} />}
      <div className="flex min-h-0 flex-1 snap-x gap-2 overflow-x-auto scroll-px-3 px-3 pb-3">
        {(["Planned", "In progress", "Needs attention", "Done", "Stopped"] as const).map((lane) => {
          const group = lane === "Planned" ? [] : (groups[lane] ?? []);
          const count = lane === "Planned" ? planned.length : group.length;
          return (
            <section
              key={lane}
              aria-label={lane}
              className="flex w-[clamp(10rem,calc((100%_-_1rem)/3),13rem)] shrink-0 grow snap-start flex-col rounded-md bg-well p-2"
            >
              <h3 className="flex items-center gap-2 px-1 pb-2 text-micro font-semibold text-ink-muted">
                <span
                  className={`size-2 rounded-full ${lane === "In progress" ? "bg-splash" : lane === "Needs attention" ? "bg-warning" : lane === "Done" ? "bg-success" : "bg-ink-subtle"}`}
                />
                {lane}
                <span className="ml-auto font-mono">{count}</span>
              </h3>
              <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
                {lane === "Planned" && (
                  <>
                    {plan.error && <Outcome error={plan.error} />}
                    {plan.write.error && <Outcome error={plan.write.error} />}
                    <QuickTask plan={plan} compact />
                    {planned.map((t) => (
                      <button
                        type="button"
                        key={t.line}
                        className="rounded-md border border-line bg-sheet p-2 text-left text-ui [overflow-wrap:anywhere] hover:bg-wash"
                        onClick={editPlan}
                      >
                        {t.text}
                      </button>
                    ))}
                  </>
                )}
                {group.map((c) => (
                  <Link
                    key={c.jobId}
                    className="block rounded-md border border-line bg-sheet p-2 text-ui hover:bg-wash"
                    to={`/spaces/${c.spaceId}/jobs/${c.jobId}`}
                  >
                    <span className="text-micro text-ink-subtle">{c.spaceName ?? c.spaceId}</span>
                    <p className="my-1 font-medium [overflow-wrap:anywhere]">{c.title || "Untitled job"}</p>
                    <span className="text-micro text-ink-muted">
                      {c.background && c.status === "idle" ? "Working in background" : STATUS[c.status].word}
                    </span>
                    {c.note && (
                      <p className="mt-2 line-clamp-2 break-words text-micro text-ink-muted">{c.note}</p>
                    )}
                  </Link>
                ))}
                {!count && lane !== "Planned" && (
                  <p className="py-3 text-center text-micro text-ink-subtle">
                    {all && recent.isFetching ? "Loading…" : "No jobs"}
                  </p>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
