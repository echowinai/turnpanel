/**
 * Instrument-style duration: milliseconds under a second, tenths under a minute, then "1m 42s". `tenths` keeps
 * the decimal in the sub-minute range (the live stopwatch).
 */
export function formatDuration(ms: number, tenths = false): string {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const total = ms / 1000;
  if (total < 60) return tenths ? `${total.toFixed(1)}s` : `${Math.round(total)}s`;
  const mins = Math.floor(total / 60);
  const secs = Math.round(total % 60);
  return secs === 60 ? `${mins + 1}m 0s` : `${mins}m ${secs}s`;
}

/** Milliseconds between two ISO times, or null when either is missing or unreadable. */
export function between(from: string | undefined, to: string | undefined): number | null {
  if (!from || !to) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) ? ms : null;
}

let msgTodayFmt: Intl.DateTimeFormat | undefined;
let msgSameYearFmt: Intl.DateTimeFormat | undefined;
let msgOtherYearFmt: Intl.DateTimeFormat | undefined;

const getMsgTodayFmt = () =>
  (msgTodayFmt ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }));
const getMsgSameYearFmt = () =>
  (msgSameYearFmt ??= new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }));
const getMsgOtherYearFmt = () =>
  (msgOtherYearFmt ??= new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }));

/**
 * The quiet label under each message. A message from today shows only its time ("3:42 PM"); an older one also
 * its date ("Oct 7, 3:42 PM"), and the year when it isn't this year.
 */
export function formatMessageTimestamp(value: string | undefined, now: Date = new Date()): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const sameYear = date.getFullYear() === now.getFullYear();
  const today = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (today) return getMsgTodayFmt().format(date);
  return sameYear ? getMsgSameYearFmt().format(date) : getMsgOtherYearFmt().format(date);
}
