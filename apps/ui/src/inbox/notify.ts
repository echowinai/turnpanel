import { type notificationTools, providerFailureMessage } from "@turnpanel/api";
import { localUsageNotice } from "../jobs/status";

export type Notification = notificationTools.NotificationView;
export type Priority = notificationTools.NotificationPriority;

/** The route a notification opens, kept to in-app paths so a stored link can't send the person elsewhere. */
export const safeRoute = (route: string | undefined): string | null =>
  route?.startsWith("/") && !route.startsWith("//") ? route : null;

/**
 * Where a pop-up for a new notification should take the person, or null for no pop-up: only `needs_you`
 * (it already goes only to people who may answer, notifications.md §4), only with pop-ups on, and not
 * when the person is already looking at that job.
 */
export function popupRoute(
  n: { type: string; link?: { route: string } | null },
  pathname: string,
  popups: boolean,
): string | null {
  if (!popups || n.type !== "needs_you") return null;
  const route = safeRoute(n.link?.route);
  if (!route) return null;
  return route.split("?")[0] === pathname ? null : route;
}

/** Older notifications stored the upstream HTTP failure after an optional job title.
 * Drop the entire untrusted body, including any apparent title, when displaying those rows. */
export function notificationBody(n: Pick<Notification, "title" | "body" | "kind">): string {
  const body = n.body ?? "";
  if (n.kind === "job.failed") {
    const upstream = body.match(/(?:^|: )((?:HTTP(?:\/[\d.]+)?\s+)?[45]\d\d)\s*:/i);
    if (upstream?.[1]) return providerFailureMessage(upstream[1]);
  }
  return n.title === "Paused: usage limit" ? localUsageNotice(body) : body;
}

export const PRIORITY_WORDS: Record<Priority, string> = {
  info: "Info",
  important: "Important",
  urgent: "Urgent",
};

/** Which heading a notification sits under: today, yesterday, a weekday in the last week, then earlier. */
export function dayGroup(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(now) - start(at)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return at.toLocaleDateString(undefined, { weekday: "long" });
  return "Earlier";
}
