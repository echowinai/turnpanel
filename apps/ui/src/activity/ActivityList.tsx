import { useQueries } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { useState } from "react";
import { useApi, useToolPages } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button } from "../design/button";
import { EmptyState, ErrorBlock, RowsSkeleton, Switch } from "../design/kit";
import { Time } from "../design/time";

export type ActivityEntry = ToolOutput<"activity.list">["items"][number];

function Entry({ e, spaceName }: { e: ActivityEntry; spaceName?: string }) {
  return (
    <li className="flex min-h-12 items-center gap-3 rounded-sm px-3 py-1.5 hover:bg-wash coarse:min-h-14">
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-ui text-ink">{e.summary}</p>
        {spaceName ? <p className="truncate text-micro text-ink-subtle">{spaceName}</p> : null}
      </div>
      {e.outcome !== "success" ? (
        <span
          className={`shrink-0 text-micro font-medium ${e.outcome === "denied" ? "text-warning-ink" : "text-error-ink"}`}
        >
          {e.outcome === "denied" ? "Not allowed" : "Failed"}
        </span>
      ) : null}
      <Time iso={e.time} className="w-24 shrink-0 text-right" />
    </li>
  );
}

/** "Today", "Yesterday", or the date: the heading a day's entries sit under. */
export function dayLabel(iso: string, now: number = Date.now()): string {
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  const diff = Math.round((day(now) - day(new Date(iso).getTime())) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return new Date(iso).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}

function Days({ label, entries }: { label: string; entries: { e: ActivityEntry; name?: string }[] }) {
  const days: { label: string; items: typeof entries }[] = [];
  for (const item of entries) {
    const l = dayLabel(item.e.time);
    const last = days[days.length - 1];
    if (last?.label === l) last.items.push(item);
    else days.push({ label: l, items: [item] });
  }
  return (
    <section aria-label={label} className="flex flex-col gap-4">
      {days.map((d) => (
        <section key={d.label} className="flex flex-col gap-1">
          <h3 className="px-3 text-ui font-semibold text-ink-subtle">{d.label}</h3>
          <ul className="flex flex-col">
            {d.items.map(({ e, name }) => (
              <Entry key={`${name ?? ""}-${e.id}`} e={e} spaceName={name} />
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}

/** One space's slice of the audit log, in plain words (audit.md §9), newest first, with paging. */
export function SpaceActivity({ spaceId }: { spaceId: string }) {
  const [mine, setMine] = useState(false);
  const pages = useToolPages("activity.list", { personal: mine, limit: 50 }, { space: spaceId });
  const items = pages.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3 text-ui text-ink-muted">
        <Switch label="Only what I did" checked={mine} onCheckedChange={setMine} />
        Only what I did
      </div>
      {pages.isPending ? (
        <RowsSkeleton label="Loading activity" rows={6} />
      ) : pages.isError ? (
        <ErrorBlock error={pages.error} onRetry={() => void pages.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState title={mine ? "You haven't done anything here yet" : "Nothing has happened here yet"} />
      ) : (
        <Days label="Activity" entries={items.map((e) => ({ e }))} />
      )}
      {pages.hasNextPage ? (
        <Button
          variant="neutral"
          className="self-start"
          disabled={pages.isFetchingNextPage}
          onClick={() => void pages.fetchNextPage()}
        >
          {pages.isFetchingNextPage ? "Loading" : "Show more"}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * What the person's Director did for them, in every space (director.md section 13), newest first. Asked through the
 * Director's own space, which the person always has.
 */
export function DirectorActivity({ spaceId, limit = 20 }: { spaceId: string; limit?: number }) {
  const pages = useToolPages("activity.list", { personal: true, via: "director", limit }, { space: spaceId });
  const items = pages.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="flex flex-col gap-4">
      {pages.isPending ? (
        <RowsSkeleton label="Loading what Director did" rows={4} />
      ) : pages.isError ? (
        <ErrorBlock error={pages.error} onRetry={() => void pages.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState title="Director hasn't done anything yet" />
      ) : (
        <Days label="What Director did" entries={items.map((e) => ({ e }))} />
      )}
      {pages.hasNextPage ? (
        <Button
          variant="neutral"
          className="self-start"
          disabled={pages.isFetchingNextPage}
          onClick={() => void pages.fetchNextPage()}
        >
          {pages.isFetchingNextPage ? "Loading" : "Show more"}
        </Button>
      ) : null}
    </div>
  );
}

/** Activity across the spaces the person can see: each space's latest, merged by time. */
export function AllSpacesActivity({ spaces }: { spaces: Space[] }) {
  const api = useApi();
  const results = useQueries({
    queries: spaces.map((s) => ({
      queryKey: ["tool", "activity.list", s.id, "across"],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.callTool("activity.list", { personal: false, limit: 25 }, { space: s.id, signal }),
    })),
  });
  if (results.some((r) => r.isPending)) return <RowsSkeleton label="Loading activity" rows={6} />;
  const merged = results
    .flatMap((r, i) => (r.data?.items ?? []).map((e) => ({ e, name: spaces[i]?.name ?? "" })))
    .sort((a, b) => b.e.time.localeCompare(a.e.time))
    .slice(0, 100);
  const failed = results.filter((r) => r.isError).length;
  return (
    <div className="flex flex-col gap-4">
      {failed > 0 ? (
        <p role="alert" className="text-ui text-warning-ink">
          {failed === 1
            ? "One space's activity couldn't be loaded."
            : `${failed} spaces' activity couldn't be loaded.`}{" "}
          The rest is shown.
        </p>
      ) : null}
      {merged.length === 0 ? (
        <EmptyState title="Nothing has happened yet" />
      ) : (
        <Days label="Activity across spaces" entries={merged} />
      )}
    </div>
  );
}
