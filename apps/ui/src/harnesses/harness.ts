import type { ToolOutput } from "../api/tools";

export type HarnessInfo = ToolOutput<"harnesses.list">["items"][number];

/** Where a sign-in counts: a person's sign-in counts in every space, Cursor's is per space. */
export function accountWhere(harness: { accountScope?: "person" | "space" | undefined }): string {
  return harness.accountScope === "space" ? "in this space" : "in every space";
}

/** The caller's own sign-in state for a harness (`logins` holds every member's for an admin). */
export function myLogin(harness: HarnessInfo, personId: string) {
  // Partial rows (older caches, tests) may lack `logins`; no row means no sign-in recorded.
  return harness.logins?.find((l) => l.personId === personId);
}

/** A harness with no login step (pi) is always usable; others need the person to be signed in. */
export function needsSignIn(harness: HarnessInfo, personId: string): boolean {
  if (harness.loginFlow === "none") return false;
  return myLogin(harness, personId)?.state !== "signed_in";
}

/** One line for the Tools page and the picker: what state this person is in for the harness. */
export function loginWords(
  harness: HarnessInfo,
  personId: string,
  /** Leave the account out, for a page that shows it on its own line. */
  opts: { account?: boolean } = {},
): string {
  if (harness.loginFlow === "none") return "No sign-in needed";
  const login = myLogin(harness, personId);
  const label = opts.account === false ? null : login?.accountLabel;
  if (login?.state === "signed_in")
    return `${label ? `Signed in as ${label}` : "Signed in"}, ${accountWhere(harness)}`;
  if (login?.state === "pending") return "Signing in";
  return "Not signed in";
}

/** Who the person is signed in to the harness as (an email), when the harness says. */
export function myAccount(harness: HarnessInfo, personId: string): string | null {
  const login = myLogin(harness, personId);
  return login?.state === "signed_in" ? (login.accountLabel ?? null) : null;
}
