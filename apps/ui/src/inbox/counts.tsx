import { InboxIcon } from "@heroicons/react/24/solid";
import { useTool } from "../api/hooks";

/** Unread counts for the inbox icons, kept fresh by the notifications listener (it invalidates them). */
export const useInboxCounts = (enabled = true) =>
  useTool("notifications.counts", {}, { staleTime: 30_000, retry: false, enabled });

/** Accessible words for an inbox's count: "Inbox, 3 unread, 1 urgent". */
export function inboxLabel(name: string, counts: { unread: number; urgent: number } | undefined): string {
  if (!counts || counts.unread === 0) return name;
  return `${name}, ${counts.unread} unread${counts.urgent > 0 ? `, ${counts.urgent} urgent` : ""}`;
}

export function UnreadInboxIcon({ className }: { className: string }) {
  return (
    <InboxIcon
      aria-hidden="true"
      className={`${className} text-[light-dark(#cf2339,#ff5366)] drop-shadow-[0_0_4px_rgba(255,48,74,0.62)]`}
    />
  );
}
