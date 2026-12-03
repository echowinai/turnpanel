import { useTool } from "../api/hooks";
import { badgeCount } from "./notify";

/** Unread counts for the inbox badges, kept fresh by the notifications listener (it invalidates them). */
export const useInboxCounts = (enabled = true) =>
  useTool("notifications.counts", {}, { staleTime: 30_000, retry: false, enabled });

/** Accessible words for an inbox's count: "Inbox, 3 unread, 1 urgent". */
export function inboxLabel(name: string, counts: { unread: number; urgent: number } | undefined): string {
  if (!counts || counts.unread === 0) return name;
  return `${name}, ${counts.unread} unread${counts.urgent > 0 ? `, ${counts.urgent} urgent` : ""}`;
}

/**
 * The unread count on an inbox's icon. Urgent ones turn it the attention colour (design.md: a state that needs a
 * person is the loudest thing); otherwise it is a quiet informational tint. The words live in the control's name.
 */
export function InboxBadge({
  counts,
  className = "",
}: {
  counts: { unread: number; urgent: number } | undefined;
  className?: string;
}) {
  if (!counts || counts.unread === 0) return null;
  const urgent = counts.urgent > 0;
  return (
    <span
      aria-hidden="true"
      data-inbox-badge={urgent ? "urgent" : "unread"}
      className={`flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-micro font-semibold leading-none tabular-nums ${
        urgent
          ? "bg-warning text-[oklch(25%_0.04_62)] ring-4 ring-[color-mix(in_oklab,var(--color-warning)_25%,transparent)]"
          : "bg-[color-mix(in_oklab,var(--color-sky)_24%,var(--color-sheet))] text-ink"
      } ${className}`}
    >
      {badgeCount(counts.unread)}
    </span>
  );
}
