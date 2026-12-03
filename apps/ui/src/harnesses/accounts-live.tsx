import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { accountChangedEvent, usageChangedEvent } from "@turnpanel/api";
import { useStreamTopic } from "../api/hooks";
import { TONES } from "../design/kit";
import { StatusDot } from "../design/status-dot";

/**
 * Everything that shows which of the person's accounts is in use, or whose it is: the account lists, the
 * profile's harness accounts, the Tools page, GitHub's account and the Usage widget. Read again after a change.
 */
export function refreshAccountViews(client: QueryClient): void {
  for (const tool of [
    "accounts.list",
    "harnesses.accounts",
    "harnesses.list",
    "harnesses.usage",
    "github.account",
  ])
    void client.invalidateQueries({ queryKey: ["tool", tool] });
}

/**
 * Mounted once in the signed-in shell: when the account in use changes anywhere (a switch in another window,
 * automatic switching when one ran out), `workspace:accounts` says so and the views above follow it at once
 * (harnesses.md §6, "Several accounts"), and so does a newer usage reading (harnesses.md §9).
 */
export function useAccountsLive(): void {
  const client = useQueryClient();
  useStreamTopic("workspace:accounts", undefined, (raw) => {
    if (accountChangedEvent.safeParse(raw).success) refreshAccountViews(client);
    // A newer usage reading is in the server's cache (another tab or device asked, or a job's turn ended): the
    // Usage widget reads it from there, in place, rather than every window asking the provider.
    else if (usageChangedEvent.safeParse(raw).success)
      void client.invalidateQueries({ queryKey: ["tool", "harnesses.usage"] });
  });
}

/** Marks the account in use where several are listed. The word carries it; the dot backs it up. */
export function ActiveBadge() {
  return (
    <span
      className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-full pl-1.5 pr-2 text-micro font-medium ${TONES.success}`}
    >
      <StatusDot look="ok" small />
      Active
    </span>
  );
}
