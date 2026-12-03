import type { backupTools } from "@turnpanel/api";

type BackupSchedule = backupTools.BackupSchedule;

/**
 * When plans run (backups.md section 5): pure functions of a schedule and a clock, so they are tested without
 * waiting. A daily time is a wall-clock time in the schedule's zone (the node's own when it names none); across a
 * daylight saving change a time that doesn't exist that day runs at the first moment after it.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The schedule's interval, for the health check's "twice the interval" (backups.md section 6, step 5). */
export function intervalMs(s: BackupSchedule): number {
  return s.kind === "daily" ? DAY : s.every * HOUR;
}

/** The offset of `zone` from UTC at `at`, in milliseconds (positive east of Greenwich). */
export function zoneOffsetMs(zone: string | undefined, at: Date): number {
  if (!zone) return -at.getTimezoneOffset() * 60_000;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant whose wall clock in `zone` reads y-m-d h:m (the first after it when that time is skipped). */
function wallClock(zone: string | undefined, y: number, m: number, d: number, h: number, min: number): Date {
  const naive = Date.UTC(y, m, d, h, min);
  let t = naive - zoneOffsetMs(zone, new Date(naive));
  // A second pass settles the offset when the first guess crossed a change.
  t = naive - zoneOffsetMs(zone, new Date(t));
  return new Date(t);
}

/** The calendar date `at` falls on in `zone`. */
function dateIn(zone: string | undefined, at: Date): { y: number; m: number; d: number } {
  const shifted = new Date(at.getTime() + zoneOffsetMs(zone, at));
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth(), d: shifted.getUTCDate() };
}

/**
 * The first time the schedule is due strictly after `after`. Hourly runs are aligned to the start of the hour in
 * UTC (every 6 hours: 00:00, 06:00, 12:00, 18:00), so they don't drift with restarts.
 */
export function nextDue(s: BackupSchedule, after: Date): Date {
  if (s.kind === "hourly") {
    const step = s.every * HOUR;
    return new Date((Math.floor(after.getTime() / step) + 1) * step);
  }
  const [h, min] = s.at.split(":").map(Number) as [number, number];
  const today = dateIn(s.timeZone, after);
  for (let i = 0; i < 3; i++) {
    const day = new Date(Date.UTC(today.y, today.m, today.d + i));
    const t = wallClock(s.timeZone, day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, min);
    if (t.getTime() > after.getTime()) return t;
  }
  return new Date(after.getTime() + DAY);
}

/** The latest time the schedule was due at or before `now`. */
export function lastDue(s: BackupSchedule, now: Date): Date {
  if (s.kind === "hourly") {
    const step = s.every * HOUR;
    return new Date(Math.floor(now.getTime() / step) * step);
  }
  // The next due time after a day ago is at most `now` unless today's time is still ahead.
  const next = nextDue(s, new Date(now.getTime() - DAY - HOUR));
  const following = nextDue(s, next);
  return following.getTime() <= now.getTime() ? following : next;
}

/**
 * Whether a run is due now: the schedule came due since the last run started (or since the plan was made, for a
 * plan that never ran). A machine that was off when it came due runs once at the next start, however many times
 * it was missed (backups.md section 5); `catchUp` says that is what this run is.
 */
export function isDue(
  s: BackupSchedule,
  o: { now: Date; lastRunAt: Date | null; since: Date },
): { due: boolean; catchUp: boolean } {
  const due = lastDue(s, o.now);
  const from = o.lastRunAt ?? o.since;
  if (due.getTime() <= from.getTime()) return { due: false, catchUp: false };
  // More than one interval late: the run that time missed.
  return { due: true, catchUp: o.now.getTime() - due.getTime() > Math.min(intervalMs(s), HOUR) };
}
