import { ApiError } from "@turnpanel/api";

/**
 * TurnPanel Personal has no accounts: on the computer it runs on the app is simply in, and from any other device
 * the only way in is Sign in with TurnPanel (screens.md section 2, decided 2026-10-30). Wherever the app finds
 * nobody signed in it first asks the server for the owner's session; `POST /api/v1/personal/session` answers 200
 * on this computer (setting the cookie) and refuses everywhere else, including TurnPanel Server.
 */

/** What it takes to ask: the API client, or anything shaped like its `postJson` (and `getJson`, to check setup). */
type Poster = {
  postJson: (path: string, body: unknown) => Promise<unknown>;
  getJson?: (path: string) => Promise<unknown>;
};

/** Why `signInHere` didn't open a session on a computer that hasn't been set up: the wizard comes first. */
export const SETUP_FIRST = "setup_needed";

export type PersonalOutcome = { ok: true } | { ok: false; code: string; message: string };

const RELOADED_KEY = "turnpanel.personal.reloaded";
const LOOP_MS = 15_000;

let inFlight: Promise<PersonalOutcome> | null = null;
let refusal: PersonalOutcome | null = null;
let reloading = false;

/** One request however many calls answer unauthenticated at once; a refusal that cannot change is remembered. */
export function openPersonalSession(api: Poster): Promise<PersonalOutcome> {
  if (refusal) return Promise.resolve(refusal);
  inFlight ??= api
    .postJson("/api/v1/personal/session", undefined)
    .then((): PersonalOutcome => ({ ok: true }))
    .catch((err: unknown): PersonalOutcome => {
      const failed: PersonalOutcome = {
        ok: false,
        code: err instanceof ApiError ? err.code : "unavailable",
        message: err instanceof Error ? err.message : "TurnPanel couldn't sign you in on this computer.",
      };
      // A server that is only unreachable may answer next time; a refusal will not change by asking again.
      if (failed.code !== "unavailable") refusal = failed;
      return failed;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** For tests: forget what was asked. */
export function resetPersonalSession(): void {
  inFlight = null;
  refusal = null;
  reloading = false;
}

/**
 * Tries the owner's session and, when it is given, reloads so everything starts with it. Resolves "reloading" when
 * the page is, or why it was refused. A reload that did not help (the session is there but calls still say
 * unauthenticated) is not repeated within a few seconds, so a broken server cannot make the page loop.
 */
export async function signInHere(
  api: Poster,
  opts: { setupFirst?: boolean } = {},
): Promise<"reloading" | PersonalOutcome> {
  if (reloading) return "reloading";
  // A computer not set up yet goes to the setup wizard first: asking for the session makes Personal's one person,
  // and the wizard asks how TurnPanel keeps running (the background service has an organization of its own) before
  // that. The wizard itself asks for the session once it is past that step (setupFirst: false).
  if (opts.setupFirst !== false && api.getJson) {
    const status = (await api.getJson("/api/v1/setup").catch(() => null)) as { needsOwner?: boolean } | null;
    if (status?.needsOwner) return { ok: false, code: SETUP_FIRST, message: "Set TurnPanel up first." };
  }
  const outcome = await openPersonalSession(api);
  if (!outcome.ok) return outcome;
  if (reloading) return "reloading";
  try {
    const last = Number(window.sessionStorage.getItem(RELOADED_KEY) ?? 0);
    if (Date.now() - last < LOOP_MS)
      return {
        ok: false,
        code: "unauthenticated",
        message: "TurnPanel opened your session, but this page can't use it yet. Reload to try again.",
      };
    window.sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
  } catch {
    // Without storage the reload still happens once per page load.
  }
  reloading = true;
  window.location.reload();
  return "reloading";
}
