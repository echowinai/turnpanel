import type { notificationTools } from "@turnpanel/api";

type QuietHours = notificationTools.QuietHours;

function minutesOfDay(clock: string): number {
  const [h, m] = clock.split(":");
  return Number(h) * 60 + Number(m);
}

/** The person's local minute of the day, in their own time zone. */
function localMinutes(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** True for a time zone name Intl accepts. */
export function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * When push and email may go out: `now` outside the window, or the moment the window ends. The
 * window runs from start up to (not including) end and may cross midnight. The end is found by
 * counting minutes on the person's own clock, so a daylight saving change inside the window
 * can move it by an hour, which doesn't matter for "stay quiet until morning".
 */
export function nextAllowedTime(quiet: QuietHours | null | undefined, now: Date): Date {
  if (!quiet || !validTimeZone(quiet.timeZone)) return now;
  const start = minutesOfDay(quiet.start);
  const end = minutesOfDay(quiet.end);
  if (start === end) return now;
  const here = localMinutes(now, quiet.timeZone);
  const inside = start < end ? here >= start && here < end : here >= start || here < end;
  if (!inside) return now;
  const wait = (end - here + 1440) % 1440;
  const startOfMinute = now.getTime() - (now.getTime() % 60_000);
  return new Date(startOfMinute + wait * 60_000);
}
