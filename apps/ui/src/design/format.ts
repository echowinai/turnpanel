/** Human-readable figures. Plain words, units in the figure (design.md: readouts are mono, numbers carry units). */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export const formatMiB = (mib: number): string => formatBytes(mib * 1024 * 1024);

export function formatPercent(fraction: number): string {
  return `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}

/** Cached Intl formatters avoid re-instantiating ICU data on every row/message render. */
let clockFmt: Intl.DateTimeFormat | undefined;
let dayMonthFmt: Intl.DateTimeFormat | undefined;
let dateFmt: Intl.DateTimeFormat | undefined;
let dateTimeFmt: Intl.DateTimeFormat | undefined;
let relativeFmt: Intl.RelativeTimeFormat | undefined;

const getClockFmt = () =>
  (clockFmt ??= new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }));
const getDayMonthFmt = () =>
  (dayMonthFmt ??= new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }));
const getDateFmt = () =>
  (dateFmt ??= new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" }));
const getDateTimeFmt = () =>
  (dateTimeFmt ??= new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }));
const getRelativeFmt = () => (relativeFmt ??= new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }));

/** Exact local date and time for tooltips (cached equivalent of `date.toLocaleString()`). */
export function formatDateTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return getDateTimeFmt().format(date);
}

/** A clock time in the viewer's locale, with the date when it isn't today. */
export function formatWhen(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  const sameDay = new Date(now).toDateString() === date.toDateString();
  const time = getClockFmt().format(date);
  return sameDay ? time : `${getDayMonthFmt().format(date)}, ${time}`;
}

/** A day in the viewer's locale, as dates show elsewhere: "1 Nov 2026". */
export function formatDate(iso: string | Date): string {
  const date = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(date.getTime())) return "an unknown date";
  return getDateFmt().format(date);
}

const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "3 hours ago", "in 2 days", or "just now". */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const diff = new Date(iso).getTime() - now;
  const rtf = getRelativeFmt();
  for (const [unit, ms] of units) {
    if (Math.abs(diff) >= ms) return rtf.format(Math.round(diff / ms), unit);
  }
  return "just now";
}

export function pluralise(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Token counts as `1.2k`; readouts stay short. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
