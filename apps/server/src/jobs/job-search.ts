/**
 * Turns what a person typed into an FTS5 MATCH expression. Every word becomes a quoted phrase, so
 * operators and column filters in the input (`OR`, `NEAR`, `col:`, `*`) are plain text, never syntax.
 * The last word also matches as a prefix, so results appear while a person is still typing.
 * Returns undefined when the input has no words.
 */
export function ftsQuery(input: string): string | undefined {
  const words = input.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return undefined;
  const quoted = words.map((w) => `"${w.replaceAll('"', '""')}"`);
  quoted[quoted.length - 1] += "*";
  return quoted.join(" ");
}

/** The position after the last job returned by `jobs.activity`, as an opaque cursor. */
export function activityCursor(job: { updatedAt: string; id: string }): string {
  return `${job.updatedAt}|${job.id}`;
}

export function parseActivityCursor(cursor: string): { at: string; id: string } | undefined {
  const cut = cursor.indexOf("|");
  if (cut <= 0 || cut === cursor.length - 1) return undefined;
  return { at: cursor.slice(0, cut), id: cursor.slice(cut + 1) };
}

/**
 * Where a job sits in `jobs.list`'s activity order: 0 waiting for a person, 1 running or starting, 2 the rest. The
 * same rank the web app's `orderJobs` gives, so the server's pages and the list's order agree.
 */
export const LIVE_RANK_SQL =
  "case status when 'waiting' then 0 when 'running' then 1 when 'starting' then 1 else 2 end";

export function liveRank(status: string): number {
  return status === "waiting" ? 0 : status === "running" || status === "starting" ? 1 : 2;
}

/** The position after the last job of a `jobs.list` page in activity order, as an opaque cursor. */
export function liveActivityCursor(job: { status: string; updatedAt: string; id: string }): string {
  return `${liveRank(job.status)}|${activityCursor(job)}`;
}

export function parseLiveActivityCursor(
  cursor: string,
): { rank: number; at: string; id: string } | undefined {
  const cut = cursor.indexOf("|");
  const rank = Number(cursor.slice(0, cut));
  if (cut <= 0 || !Number.isInteger(rank) || rank < 0 || rank > 2) return undefined;
  const rest = parseActivityCursor(cursor.slice(cut + 1));
  return rest && { rank, ...rest };
}
