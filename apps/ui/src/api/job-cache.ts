import type { InfiniteData } from "@tanstack/react-query";
import type { Job } from "@turnpanel/api";
import type { ToolInput } from "./tools";

/** One page of `jobs.list`. */
export type JobsPage = { items: Job[]; next?: string | null };
/** A cached `jobs.list`: one page (`useTool`) or every page loaded so far (`useToolPages`). */
export type JobsCache = JobsPage | InfiniteData<JobsPage, string | undefined>;
export type JobsListInput = Partial<ToolInput<"jobs.list">>;

const isPaged = (data: JobsCache): data is InfiniteData<JobsPage, string | undefined> => "pages" in data;

/** Every job a cached list holds, in its order. */
export const jobsInCache = (data: JobsCache | undefined): Job[] =>
  !data ? [] : isPaged(data) ? data.pages.flatMap((p) => p.items) : data.items;

/** Rewrites each page's items, whichever shape the list is cached in. */
export function mapJobsCache(
  data: JobsCache | undefined,
  change: (items: Job[], pageIndex: number) => Job[],
): JobsCache | undefined {
  if (!data) return data;
  if (isPaged(data))
    return { ...data, pages: data.pages.map((p, i) => ({ ...p, items: change(p.items, i) })) };
  return { ...data, items: change(data.items, 0) };
}

/** The app whose work a job is, by its own origin or the app job it is under. */
export const appOfJob = (job: Pick<Job, "origin" | "ancestorAppId">): string | undefined =>
  job.origin?.kind === "app" ? job.origin.appId : job.ancestorAppId;

/**
 * Whether a new job belongs at the top of a list asked for with `input`: the same filters `jobs.list` applies on
 * the server, for a job that has no parent (a sub-job's list is the job page's own).
 */
export function jobFitsList(input: JobsListInput | undefined, job: Job): boolean {
  const i = input ?? {};
  if (i.parentJobId || i.archivedOnly) return false;
  if (i.ids && !i.ids.includes(job.id)) return false;
  if (job.archivedAt && !i.includeArchived) return false;
  if (i.ownerId && job.ownerId !== i.ownerId) return false;
  const app = appOfJob(job);
  if (i.appIds && !(app && i.appIds.includes(app))) return false;
  if (i.excludeAppIds && app && i.excludeAppIds.includes(app)) return false;
  return true;
}
