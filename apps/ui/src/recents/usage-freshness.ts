import type { harnessTools } from "@turnpanel/api";

/** A snapshot older than this is quietly flagged as out of date (harnesses.md §9, "Snapshots"). */
export const USAGE_OUT_OF_DATE_MS = 15 * 60_000;

/** How old a usage snapshot is, in words that tick along, with the exact time for the tooltip. */
export type UsageAge = { text: string; title: string; outOfDate: boolean };

let shortDayFmt: Intl.DateTimeFormat | undefined;
let fetchedFmt: Intl.DateTimeFormat | undefined;

const getShortDayFmt = () =>
  (shortDayFmt ??= new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }));
const getFetchedFmt = () =>
  (fetchedFmt ??= new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }));

export function usageAge(checkedAt: string | null | undefined, now: number): UsageAge | null {
  const at = checkedAt ? Date.parse(checkedAt) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const age = Math.max(0, now - at);
  const minutes = Math.floor(age / 60_000);
  const hours = Math.floor(minutes / 60);
  const date = new Date(at);
  const text =
    minutes < 1
      ? "Updated just now"
      : minutes < 60
        ? `Updated ${minutes} min ago`
        : hours < 24
          ? `Updated ${hours} h ago`
          : `Updated ${getShortDayFmt().format(date)}`;
  return {
    text,
    title: `Fetched ${getFetchedFmt().format(date)}`,
    outOfDate: age > USAGE_OUT_OF_DATE_MS,
  };
}

/** What the every-account view calls an account: the person's name for it, its email, else its place. */
export function accountUsageName(account: harnessTools.HarnessAccountUsage, index: number): string {
  return account.name?.trim() || account.account?.trim() || `Account ${index + 1}`;
}

/** The full name and email on hover, so a truncated one can still be read. */
export function accountUsageTitle(account: harnessTools.HarnessAccountUsage, index: number): string {
  const name = accountUsageName(account, index);
  const email = account.account?.trim();
  return email && email !== name ? `${name} (${email})` : name;
}

/** Whether an account needs the person to sign in again before its usage (or the account) can be used. */
export function needsSignIn(account: Pick<harnessTools.HarnessAccountUsage, "status">): boolean {
  return account.status === "signed_out" || account.status === "expired";
}
