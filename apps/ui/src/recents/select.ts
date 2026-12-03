import type { Job, JobStatus } from "@turnpanel/api";

/**
 * Which jobs the right sidebar's Recent card shows, and in what order. v1's `recent-jobs.ts`, on v2's jobs.
 *
 * The card has one job: get a person back to what is live. Every job that needs them, is running, or finished
 * since they last looked is always listed, however many; the rest is filled from the most recently touched
 * jobs up to `limit`, so the card stays a glance and not a history. Jobs an automation started are never
 * listed (nobody is looking for them here) and do not count against the limit. Archived jobs are not listed.
 *
 * A person can pin a job to the top. Pins are this card's own state: pinned rows lead in the order they were
 * pinned, on both faces, and do not count against the limit. A space filter narrows the jobs first, then pins
 * lead within what it keeps (a pin in a filtered-out space is hidden, not unpinned).
 *
 * Opening a job never moves it: viewing a finished job marks it read, which would drop it out of the live head
 * and into the quiet tail, a reorder caused by nothing but the click. So a job read since the card last settled
 * is `seen`: it keeps the slot it held while unread, without the Done mark, until another job finishes a turn.
 */

export const RECENT_LIMIT = 20;
/** The oldest pins drop first once this many are kept, so the stored list stays bounded. */
export const PIN_LIMIT = 50;

export type RecentFace = "live" | "recent";

/** The job fields the selection reads, so tests need not build a whole Job. */
export type RecentJobSource = Pick<Job, "id" | "title" | "spaceId" | "status" | "updatedAt"> & {
  archivedAt?: string | null;
  createdBy?: { type: string };
} & Partial<Pick<Job, "origin" | "parentJobId" | "ancestorAppId" | "ownerId">>;

export type LiveState = "needs-you" | "running" | "unread";

export interface RecentSignals {
  needsYou: ReadonlySet<string>;
  busy: ReadonlySet<string>;
  /** Settled since the person last looked at it. */
  unread: ReadonlySet<string>;
  /** Read since the card last settled: held where it stood while unread. */
  seen?: ReadonlySet<string>;
}

export interface RecentRow<T extends RecentJobSource = RecentJobSource> {
  job: T;
  state: LiveState | null;
  pinned: boolean;
  /** Read since the card last settled; always `state: null`. */
  seen?: boolean;
}

const BUSY: ReadonlySet<JobStatus> = new Set(["running", "starting"]);
const SETTLED: ReadonlySet<JobStatus> = new Set(["idle", "failed", "interrupted"]);

export const isBusy = (status: JobStatus): boolean => BUSY.has(status);
export const isSettled = (status: JobStatus): boolean => SETTLED.has(status);

/** The words a person reads for each live state. */
export const STATE_WORD: Record<LiveState, string> = {
  "needs-you": "Needs you",
  running: "Running",
  unread: "Done",
};

/** A row's accessible name: the title, then the two signals a sighted person reads beside it. */
export const rowName = (parts: {
  title: string;
  state: LiveState | null;
  pinned: boolean;
  word?: string;
}): string =>
  [parts.title, parts.pinned ? "Pinned" : null, parts.state ? (parts.word ?? STATE_WORD[parts.state]) : null]
    .filter((p): p is string => Boolean(p))
    .join(", ");

/** The stored pin list, coerced: non-empty string ids, each once (first position wins), the newest `PIN_LIMIT`. */
export function normalizePins(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(-PIN_LIMIT);
}

/** Pin or unpin. A new pin goes to the end, so pinning never reorders the pins already there. */
export function setPinned(pins: readonly string[], id: string, pinned: boolean): string[] {
  const current = normalizePins(pins);
  if (pinned) return current.includes(id) ? current : normalizePins([...current, id]);
  return current.filter((p) => p !== id);
}

const isListable = (job: RecentJobSource): boolean => !job.archivedAt && job.createdBy?.type !== "automation";

export function liveState(id: string, signals: RecentSignals): LiveState | null {
  if (signals.needsYou.has(id)) return "needs-you";
  if (signals.busy.has(id)) return "running";
  if (signals.unread.has(id)) return "unread";
  return null;
}

/** Derive the three signals from the jobs and what the person has already looked at. */
export function signalsFor<T extends RecentJobSource>(
  jobs: readonly T[],
  lastSeen: (id: string) => string,
  seen?: ReadonlySet<string>,
  /** True for a waiting job someone else answers (jobs.md §4): it is live for this person, not "Needs you". */
  waitsOnOther: (job: T) => boolean = () => false,
): RecentSignals {
  const needsYou = new Set<string>();
  const busy = new Set<string>();
  const unread = new Set<string>();
  for (const job of jobs) {
    if (job.status === "waiting") (waitsOnOther(job) ? busy : needsYou).add(job.id);
    else if (isBusy(job.status)) busy.add(job.id);
    else if (isSettled(job.status) && job.updatedAt > lastSeen(job.id)) unread.add(job.id);
  }
  return { needsYou, busy, unread, seen };
}

const recencyOf = (job: RecentJobSource): number => Date.parse(job.updatedAt) || 0;
const byRecency = (a: RecentJobSource, b: RecentJobSource) => recencyOf(b) - recencyOf(a);

/**
 * Pinned rows first, in pin order, whatever their state. Then live rows (needs you, then running, then unread,
 * each by recency), then the quiet tail by recency until the unpinned rows number `limit`. More than `limit`
 * live rows all show; the cap is for the tail. A seen job keeps the unread rank it held, with no state.
 */
export function selectRecent<T extends RecentJobSource>(
  jobs: readonly T[],
  signals: RecentSignals,
  limit = RECENT_LIMIT,
  pinnedIds: readonly string[] = [],
): RecentRow<T>[] {
  const pinOrder = new Map(normalizePins(pinnedIds).map((id, index) => [id, index]));
  const rank: Record<LiveState, number> = { "needs-you": 0, running: 1, unread: 2 };
  const pinned: RecentRow<T>[] = [];
  const live: RecentRow<T>[] = [];
  const quiet: T[] = [];
  for (const job of jobs) {
    if (!isListable(job)) continue;
    const state = liveState(job.id, signals);
    if (pinOrder.has(job.id)) pinned.push({ job, state, pinned: true });
    else if (state) live.push({ job, state, pinned: false });
    else if (signals.seen?.has(job.id)) live.push({ job, state: null, pinned: false, seen: true });
    else quiet.push(job);
  }
  pinned.sort((a, b) => (pinOrder.get(a.job.id) ?? 0) - (pinOrder.get(b.job.id) ?? 0));
  const rankOf = (row: RecentRow<T>) => (row.state ? rank[row.state] : row.seen ? rank.unread : 99);
  live.sort((a, b) => rankOf(a) - rankOf(b) || byRecency(a.job, b.job));
  quiet.sort(byRecency);
  const room = Math.max(0, limit - live.length);
  return [
    ...pinned,
    ...live,
    ...quiet.slice(0, room).map((job): RecentRow<T> => ({ job, state: null, pinned: false })),
  ];
}

/** Keep only jobs in the union of `spaces`; an empty set keeps every job. Order is left to `selectRecent`. */
export function filterBySpace<T extends RecentJobSource>(
  jobs: readonly T[],
  spaces: ReadonlySet<string>,
): readonly T[] {
  return spaces.size === 0 ? jobs : jobs.filter((j) => spaces.has(j.spaceId));
}

/**
 * Keep only the jobs assigned to `personId`: the job's owner (`ownerId`, who it is handed to on a takeover, jobs.md
 * section 9). A job someone else owns, or one with no owner, is left out. `mine` false keeps every job, and so does
 * a person not known yet. Order is left to `selectRecent`.
 */
export function filterAssignedTo<T extends RecentJobSource>(
  jobs: readonly T[],
  personId: string | undefined,
  mine: boolean,
): readonly T[] {
  if (!mine || !personId) return jobs;
  return jobs.filter((j) => j.ownerId === personId);
}

/**
 * True for app work: a job an app started (`origin.kind === "app"`) and every job under one, at any depth (its
 * sub-agents and sub-jobs). The server marks the descendants (`ancestorAppId`); the parent links among `jobs` are
 * walked as well, so a list that holds the app's job knows its children even before they are marked. A job a
 * person started, or an automation, is not app work, and nor are its children. Never read from the title.
 */
export function isAppWork(job: RecentJobSource, byId: ReadonlyMap<string, RecentJobSource>): boolean {
  let at: RecentJobSource | undefined = job;
  for (let depth = 0; at && depth < 32; depth++) {
    if (at.origin?.kind === "app" || at.ancestorAppId) return true;
    at = at.parentJobId ? byId.get(at.parentJobId) : undefined;
  }
  return false;
}

/** The jobs that are not app work (`isAppWork`); `hideApps` false keeps every job. Order is left to `selectRecent`. */
export function filterOutApps<T extends RecentJobSource>(
  jobs: readonly T[],
  hideApps: boolean,
): readonly T[] {
  if (!hideApps) return jobs;
  const byId = new Map<string, RecentJobSource>(jobs.map((j) => [j.id, j]));
  return jobs.filter((j) => !isAppWork(j, byId));
}

/** How many of `rows` are app work: what hiding app jobs takes off the list the person would otherwise see. */
export function countAppRows<T extends RecentJobSource>(
  rows: readonly RecentRow<T>[],
  jobs: readonly T[],
): number {
  const byId = new Map<string, RecentJobSource>(jobs.map((j) => [j.id, j]));
  return rows.filter((r) => isAppWork(r.job, byId)).length;
}

/** The stored selection that still names a space; a space gone since it was chosen drops out, unrewritten. */
export function activeSpaces(stored: readonly string[], known: ReadonlySet<string>): ReadonlySet<string> {
  return new Set(stored.filter((id) => known.has(id)));
}

/** What the live face shows: pinned rows, every live one, and every seen one (so reading never pulls it away). */
export const liveRows = <T extends RecentJobSource>(rows: readonly RecentRow<T>[]): RecentRow<T>[] =>
  rows.filter((r) => r.pinned || r.state !== null || r.seen === true);

export const rowsFor = <T extends RecentJobSource>(
  rows: readonly RecentRow<T>[],
  face: RecentFace,
): RecentRow<T>[] => (face === "live" ? liveRows(rows) : [...rows]);

/**
 * The open job, when the card should draw it as a temporary row at its top: only while it is not one of the
 * rows shown. Derived every render, never stored.
 */
export function shadowJob<T extends RecentJobSource>(
  rows: readonly RecentRow<T>[],
  current: T | undefined,
): T | null {
  if (!current || current.archivedAt) return null;
  return rows.some((r) => r.job.id === current.id) ? null : current;
}

/** Add every job that just left the unread set to the seen hold. Returns `held` itself when nothing left. */
export function holdSeen(
  held: ReadonlySet<string>,
  previousUnread: ReadonlySet<string>,
  nextUnread: ReadonlySet<string>,
): ReadonlySet<string> {
  let next: Set<string> | null = null;
  for (const id of previousUnread) {
    if (nextUnread.has(id) || held.has(id)) continue;
    next ??= new Set(held);
    next.add(id);
  }
  return next ?? held;
}

/** Each job's status, to tell a completion (a live job that settled) from a read. */
export type StatusStamps = ReadonlyMap<string, JobStatus>;

export const statusStamps = (jobs: readonly RecentJobSource[]): StatusStamps =>
  new Map(jobs.map((j) => [j.id, j.status]));

/** True when a listed job finished a turn since `previous`: the one moment the seen hold lets go. */
export function completionHappened(previous: StatusStamps, jobs: readonly RecentJobSource[]): boolean {
  for (const job of jobs) {
    const before = previous.get(job.id);
    if (before === undefined || !isListable(job)) continue;
    if ((before === "running" || before === "starting" || before === "waiting") && isSettled(job.status))
      return true;
  }
  return false;
}
