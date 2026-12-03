/**
 * Schedules (automations.md §3): five-field cron in an IANA time zone, and fixed intervals. Written
 * here rather than pulled in because the daylight-saving rules are part of the contract: a wall-clock
 * time that doesn't exist that day is skipped, and one that happens twice runs once.
 */

export interface CronSpec {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** Whether day-of-month and day-of-week were both restricted: then either may match (Vixie cron). */
  daysEitherMatch: boolean;
}

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function parseField(
  text: string,
  min: number,
  max: number,
  names: string[],
  nameBase: number,
  label: string,
) {
  const out = new Set<number>();
  const value = (raw: string): number => {
    const named = names.indexOf(raw.toUpperCase());
    const n = named >= 0 ? named + nameBase : /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (Number.isNaN(n) || n < min || n > max) {
      throw new Error(`"${raw}" isn't a valid ${label}; use ${min} to ${max}.`);
    }
    return n;
  };
  for (const part of text.split(",")) {
    const [range, step, extra] = part.split("/");
    if (range === undefined || range === "" || extra !== undefined) {
      throw new Error(`The ${label} field "${text}" isn't valid.`);
    }
    let stepN = 1;
    if (step !== undefined) {
      stepN = /^\d+$/.test(step) ? Number(step) : Number.NaN;
      if (!(stepN >= 1)) throw new Error(`"${step}" isn't a valid step in the ${label} field.`);
    }
    let from: number;
    let to: number;
    if (range === "*") {
      from = min;
      to = max;
    } else if (range.includes("-")) {
      const [a, b, more] = range.split("-");
      if (a === undefined || b === undefined || more !== undefined) {
        throw new Error(`The ${label} range "${range}" isn't valid.`);
      }
      from = value(a);
      to = value(b);
      if (from > to) throw new Error(`The ${label} range "${range}" runs backwards.`);
    } else {
      from = value(range);
      to = step !== undefined ? max : from;
    }
    for (let n = from; n <= to; n += stepN) out.add(n);
  }
  return out;
}

export function parseCron(expression: string): CronSpec {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `A schedule has five fields (minute hour day month weekday), but "${expression}" has ${fields.length}.`,
    );
  }
  const [m, h, dom, mon, dow] = fields as [string, string, string, string, string];
  const weekdays = parseField(dow, 0, 7, DAY_NAMES, 0, "weekday");
  // 7 is Sunday too.
  if (weekdays.delete(7)) weekdays.add(0);
  return {
    minutes: parseField(m, 0, 59, [], 0, "minute"),
    hours: parseField(h, 0, 23, [], 0, "hour"),
    days: parseField(dom, 1, 31, [], 0, "day of month"),
    months: parseField(mon, 1, 12, MONTH_NAMES, 1, "month"),
    weekdays,
    daysEitherMatch: dom !== "*" && dow !== "*",
  };
}

// Time zones

const formatters = new Map<string, Intl.DateTimeFormat>();

export function isTimeZone(zone: string): boolean {
  try {
    zoneFormatter(zone);
    return true;
  } catch {
    return false;
  }
}

function zoneFormatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(zone, f);
  }
  return f;
}

/** The zone's offset from UTC at an instant, in milliseconds. */
export function offsetAt(zone: string, instantMs: number): number {
  const parts = zoneFormatter(zone).formatToParts(new Date(instantMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * The instant a wall-clock time happens in a zone: the earlier one when it happens twice (the clocks
 * went back), and undefined when it never happens (the clocks went forward over it).
 */
function wallToInstant(zone: string, wallMs: number): number | undefined {
  const day = 24 * 3600_000;
  const offsets = new Set([offsetAt(zone, wallMs - day), offsetAt(zone, wallMs + day)]);
  let best: number | undefined;
  for (const o of offsets) {
    const instant = wallMs - o;
    if (offsetAt(zone, instant) === o && (best === undefined || instant < best)) best = instant;
  }
  return best;
}

/** The first time after `afterMs` that the schedule fires, or undefined if none in the next 8 years. */
export function nextCronRun(spec: CronSpec, zone: string, afterMs: number): number | undefined {
  const minutes = [...spec.minutes].sort((a, b) => a - b);
  const hours = [...spec.hours].sort((a, b) => a - b);
  // Start a day early: after a clock change, a wall-clock time before `after` can still be later in real time.
  const startWall = afterMs + offsetAt(zone, afterMs) - 24 * 3600_000;
  const startDay = Math.floor(startWall / 86_400_000) * 86_400_000;
  for (let i = 0; i < 366 * 8 + 2; i++) {
    const dayMs = startDay + i * 86_400_000;
    const d = new Date(dayMs);
    if (!spec.months.has(d.getUTCMonth() + 1)) continue;
    const domOk = spec.days.has(d.getUTCDate());
    const dowOk = spec.weekdays.has(d.getUTCDay());
    if (!(spec.daysEitherMatch ? domOk || dowOk : domOk && dowOk)) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const instant = wallToInstant(zone, dayMs + h * 3600_000 + m * 60_000);
        if (instant !== undefined && instant > afterMs) return instant;
      }
    }
  }
  return undefined;
}

// Intervals

const INTERVAL_UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `15m`, `6h`, `1d` as milliseconds; at least a minute. */
export function parseInterval(text: string): number {
  const match = /^(\d+)([mhd])$/.exec(text.trim());
  if (!match) throw new Error(`"${text}" isn't an interval. Write a number and m, h or d, like 15m or 6h.`);
  const ms = Number(match[1]) * (INTERVAL_UNITS[match[2] as string] as number);
  if (ms < 60_000) throw new Error("An interval must be at least 1m.");
  return ms;
}

export type Schedule = { kind: "cron"; spec: CronSpec; zone: string } | { kind: "every"; ms: number };

export function nextRun(schedule: Schedule, afterMs: number): number | undefined {
  return schedule.kind === "every"
    ? afterMs + schedule.ms
    : nextCronRun(schedule.spec, schedule.zone, afterMs);
}

// Plain words (screens.md §2: "Every Monday at 8:00, Chicago time")

const WEEKDAY_WORDS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function twoDigits(n: number): string {
  return String(n).padStart(2, "0");
}

/** n when the set is 0, n, 2n... up to size (all of one cron field from 0, at an even step), else undefined. */
function evenStep(set: ReadonlySet<number>, size: number): number | undefined {
  if (set.size < 2 || !set.has(0)) return undefined;
  const step = size / set.size;
  if (!Number.isInteger(step)) return undefined;
  for (let v = 0; v < size; v += step) if (!set.has(v)) return undefined;
  return step;
}

export function describeSchedule(schedule: Schedule): string {
  if (schedule.kind === "every") {
    const ms = schedule.ms;
    const [n, unit] =
      ms % 86_400_000 === 0
        ? [ms / 86_400_000, "day"]
        : ms % 3_600_000 === 0
          ? [ms / 3_600_000, "hour"]
          : [ms / 60_000, "minute"];
    return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
  }
  const { spec, zone } = schedule;
  const only = <T>(set: ReadonlySet<T>): T | undefined => (set.size === 1 ? [...set][0] : undefined);
  const hour = only(spec.hours);
  const minute = only(spec.minutes);
  const time =
    hour !== undefined && minute !== undefined ? `at ${hour}:${twoDigits(minute)}` : "on a cron schedule";
  const wd = only(spec.weekdays);
  const everyDay = spec.weekdays.size === 7 && spec.days.size === 31 && spec.months.size === 12;
  let when: string;
  // Several times an hour, every hour, every day: "Every 15 minutes" (from the hour), "Every hour at :30".
  const step = evenStep(spec.minutes, 60);
  if (everyDay && spec.hours.size === 24 && step !== undefined) {
    return `${step === 1 ? "Every minute" : `Every ${step} minutes`}, ${zone}`;
  }
  if (everyDay && spec.hours.size === 24 && minute !== undefined)
    when = `Every hour at :${twoDigits(minute)}`;
  else if (everyDay) when = `Every day ${time}`;
  else if (wd !== undefined && spec.days.size === 31) when = `Every ${WEEKDAY_WORDS[wd]} ${time}`;
  else when = `On schedule ${time}`;
  return `${when}, ${zone}`;
}
