import type { Job } from "@turnpanel/api";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTool, useToolPages } from "../api/hooks";
import type { JobsListInput } from "../api/job-cache";
import { usePendingJobArchives } from "./useJobArchive";

/** Rows each `jobs.list` page brings; a scroll to the end of the loaded rows asks for the next. */
export const JOBS_PAGE_SIZE = 50;

/** More of a server list to load: what a list's end reports when it is reached. */
export interface MorePages {
  hasNext: boolean;
  fetching: boolean;
  fetchNext: () => void;
}

/**
 * A space's jobs, a page at a time (`jobs.list` follows `next`), for lists that load more as they are scrolled.
 * `items` is every job loaded so far, in activity order unless `input.order` says otherwise: waiting, then running,
 * then the latest active, the order `orderJobs` shows. Paging in the order shown keeps a job created long ago but
 * busy today on the first page instead of past the newest-created 50 (ticket #221).
 */
export function useJobPages(
  input: Omit<JobsListInput, "cursor" | "limit">,
  options: { space: string; enabled?: boolean },
) {
  const pages = useToolPages(
    "jobs.list",
    { order: "activity", ...input, limit: JOBS_PAGE_SIZE },
    { space: options.space, enabled: options.enabled ?? true },
  );
  const pending = usePendingJobArchives(options.space);
  const { archivedOnly, includeArchived } = input;
  const items = useMemo(
    () =>
      (pages.data?.pages.flatMap((p) => p.items) ?? []).flatMap((job) => {
        const archivedAt = pending.get(job.id);
        if (archivedAt === undefined) return [job];
        if (archivedOnly ? archivedAt === null : archivedAt !== null && !includeArchived) return [];
        return [{ ...job, archivedAt }];
      }),
    [pages.data, pending, archivedOnly, includeArchived],
  );
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = pages;
  const fetchNext = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const more = useMemo<MorePages>(
    () => ({ hasNext: hasNextPage, fetching: isFetchingNextPage, fetchNext }),
    [hasNextPage, isFetchingNextPage, fetchNext],
  );
  return { ...pages, items, more };
}

/** As many pins as one `jobs.list` read brings back. */
const PINS_READ = 200;
const NO_PINNED: Job[] = [];

/**
 * The person's pinned jobs, read by id with the same filters as the list they sit in, so a pin shows whatever page
 * the job would be on (ticket #221). Archived pins are left out, as the list leaves them out.
 */
export function usePinnedJobs(
  pins: readonly string[],
  input: Omit<JobsListInput, "cursor" | "limit" | "ids">,
  options: { space: string; enabled?: boolean },
): Job[] {
  const ids = useMemo(() => [...new Set(pins)].slice(0, PINS_READ).sort(), [pins]);
  const query = useTool(
    "jobs.list",
    { ...input, ids, limit: PINS_READ },
    { space: options.space, enabled: (options.enabled ?? true) && ids.length > 0 },
  );
  const pending = usePendingJobArchives(options.space);
  return useMemo(() => {
    const items = ids.length > 0 ? (query.data?.items ?? NO_PINNED) : NO_PINNED;
    return pending.size ? items.filter((job) => !pending.get(job.id)) : items;
  }, [ids, query.data, pending]);
}

/**
 * A ref for the row at a list's end: while it is on screen (or near it) the next page loads, then the next, until
 * it is pushed out of view or the server has no more. For lists in the page's own scroll, such as All jobs.
 */
export function useLoadAtEnd(more: MorePages): (element: HTMLElement | null) => void {
  const [end, setEnd] = useState<HTMLElement | null>(null);
  const { hasNext, fetching, fetchNext } = more;
  // `fetching` re-arms the observer once a page lands, so a sentinel still in view asks for the one after.
  useEffect(() => {
    if (!end || !hasNext || fetching || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) fetchNext();
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [end, hasNext, fetching, fetchNext]);
  return setEnd;
}
