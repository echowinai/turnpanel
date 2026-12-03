import type { harnessTools } from "@turnpanel/api";

/** How the Usage widget names whose usage a harness's numbers are, or null when there is nothing to say. */
export type UsageAccountLabel = {
  /** What shows, truncating: the account's email, or with several the person's own name for it. */
  text: string;
  /** The whole of it on hover. */
  title: string;
  /** Whether the person keeps several accounts, so this one is marked as the one in use. */
  active: boolean;
};

/**
 * With one account, its email as before (harnesses.md §6, "Account email"). With several, the one in use by the
 * name the person gave it, falling back to its email, and marked Active (ticket #70).
 */
export function usageAccountLabel(
  item: Pick<harnessTools.HarnessUsage, "account" | "accounts" | "accountName">,
): UsageAccountLabel | null {
  const email = item.account?.trim() || null;
  const count = item.accounts ?? 0;
  if (count <= 1) return email ? { text: email, title: email, active: false } : null;
  const name = item.accountName?.trim() || null;
  const text = name ?? email;
  if (!text) return null;
  const who = name && email && name !== email ? `${name} (${email})` : text;
  return { text, title: `${who}, the account in use of ${count}`, active: true };
}
