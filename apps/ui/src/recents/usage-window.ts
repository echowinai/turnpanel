import { harnessTools } from "@turnpanel/api";

/** What kind of allowance a window is, for its icon: a short session, a week, or anything else. */
export type UsageWindowKind = "session" | "week" | "other";

const WEEK = /week|seven|7\s*-?\s*days?/i;
const LONG = /\bdays?\b|\bdaily\b|\bweeks?\b|\bmonth/i;
const SESSION = /hour|session|five|primary|5\s*h/i;
export function usageWindowKind(
  window: Pick<harnessTools.HarnessUsageWindow, "id" | "label">,
): UsageWindowKind {
  // A label naming days or a month is a long window whatever its id says (Codex's 30-day "primary" bucket).
  if (LONG.test(window.label)) return "week";
  const text = `${window.id} ${window.label}`;
  return WEEK.test(text) ? "week" : SESSION.test(text) ? "session" : "other";
}

/**
 * The burn projection (screens.md: shown only for a fresh reading that projects the limit within ten minutes), in
 * whole minutes, or null.
 */
export function usageProjection(
  item: { stale: boolean; checkedAt: string | null },
  window: harnessTools.HarnessUsageWindow,
  now: number,
): number | null {
  return !item.stale &&
    item.checkedAt &&
    now - Date.parse(item.checkedAt) <= harnessTools.USAGE_BURN_FRESH_MS &&
    (!window.resetsAt || Date.parse(window.resetsAt) > now) &&
    window.minutesToLimit != null &&
    window.minutesToLimit <= 10
    ? Math.ceil(window.minutesToLimit)
    : null;
}

/** How long until a window resets, short enough to sit by its bar: "45m", "4h 12m", "2d 5h". Null once passed. */
export function usageResetsIn(resetsAt: string | null, now: number): string | null {
  const ms = resetsAt ? Date.parse(resetsAt) - now : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return hours % 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : `${Math.floor(hours / 24)}d`;
}
