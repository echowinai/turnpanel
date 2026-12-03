import type { Job } from "@turnpanel/api";
import { appOfJob } from "../api/job-cache";
import { STATUS } from "../jobs/status";

/**
 * The sidebar's job tree (v1's subchat-tree.ts): a job that was forked or started by another job hangs under it,
 * behind a caret. Pure, so the decisions can be tested without React.
 */

export interface JobPartition {
  /** Rows at the top level: ordinary jobs, plus any child whose parent isn't in view, so nothing is unreachable. */
  topLevel: Job[];
  /** Direct children keyed by parent job id, over every job handed in: helpers and the harness's own agents alike. */
  childrenByParent: Map<string, Job[]>;
}

/**
 * A background agent the parent's harness ran by itself (jobs.md section 3, "Built-in sub-agents"): Claude Code's
 * Agent calls, Codex's agent threads. It is listed under its parent like any child, the same as a helper started with
 * `jobs.start`. A harness's other background processes (shell commands, monitors) are `Job.tasks`, never jobs, and the
 * sidebar leaves them out; the job's own view lists them.
 */
export const isHarnessAgent = (job: Pick<Job, "origin">): boolean => job.origin?.kind === "harness_subagent";

export function partitionJobs(jobs: readonly Job[]): JobPartition {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const childrenByParent = new Map<string, Job[]>();
  const topLevel: Job[] = [];
  for (const job of jobs) {
    const parent = job.parentJobId ? byId.get(job.parentJobId) : undefined;
    // An archived child leaves a live parent's tree, so Restore does something visible.
    if (parent && parent.id !== job.id && (!job.archivedAt || parent.archivedAt)) {
      const siblings = childrenByParent.get(parent.id);
      if (siblings) siblings.push(job);
      else childrenByParent.set(parent.id, [job]);
    } else {
      topLevel.push(job);
    }
  }
  return { topLevel, childrenByParent };
}

/** Running or waiting: the work a person would want to see without opening anything. */
export const isLive = (job: Pick<Job, "status">): boolean => STATUS[job.status].rank <= 1;

/** True when any descendant is live. This is the one rule that forces a group open. */
export function hasActiveDescendant(
  id: string,
  childrenByParent: ReadonlyMap<string, readonly Job[]>,
): boolean {
  for (const child of childrenByParent.get(id) ?? []) {
    if (isLive(child) || hasActiveDescendant(child.id, childrenByParent)) return true;
  }
  return false;
}

/** The person's own choice wins when there is one; otherwise a group is open only while something under it is live. */
export const resolveExpanded = (opts: { forced: boolean; manual: boolean | undefined }): boolean =>
  opts.manual ?? opts.forced;

/**
 * Rising-edge latch: when a parent newly becomes forced open, remember it as open so the group stays open after
 * the child finishes. A steady forced parent is left alone, so a collapse made mid-run isn't overwritten. Returns
 * the same object when nothing changed.
 */
export function latchOnActivity(
  map: Readonly<Record<string, boolean>>,
  nowForced: ReadonlySet<string>,
  prevForced: ReadonlySet<string>,
): Record<string, boolean> {
  let next: Record<string, boolean> | undefined;
  for (const id of nowForced) {
    if (prevForced.has(id) || map[id] === true) continue;
    next ??= { ...map };
    next[id] = true;
  }
  return next ?? (map as Record<string, boolean>);
}

/** Drops remembered choices for parents that no longer own children. Returns the same object when nothing changed. */
export function pruneExpanded(
  map: Readonly<Record<string, boolean>>,
  validParents: ReadonlySet<string>,
): Record<string, boolean> {
  let changed = false;
  const next: Record<string, boolean> = {};
  for (const [id, value] of Object.entries(map)) {
    if (validParents.has(id)) next[id] = value;
    else changed = true;
  }
  return changed ? next : (map as Record<string, boolean>);
}

/**
 * Splits top-level jobs into those listed under an installed app (the app started them, or they are under a job it
 * started whose row isn't loaded: `ancestorAppId`) and the rest. A job from an app that isn't installed (or is
 * turned off) falls back into the rest, so nothing is unreachable. Order is kept.
 */
export function groupByApp(
  jobs: readonly Job[],
  installedAppIds: ReadonlySet<string>,
): { rest: Job[]; byApp: Map<string, Job[]> } {
  const rest: Job[] = [];
  const byApp = new Map<string, Job[]>();
  for (const job of jobs) {
    const appId = appOfJob(job);
    if (appId && installedAppIds.has(appId)) {
      const list = byApp.get(appId);
      if (list) list.push(job);
      else byApp.set(appId, [job]);
    } else {
      rest.push(job);
    }
  }
  return { rest, byApp };
}

/** Nesting stops adding indent past this many levels. */
export const INDENT_CAP = 3;
