import { useQuery } from "@tanstack/react-query";
import type { settingsTools } from "@turnpanel/api";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useApi } from "../api/hooks";
import { Button } from "../design/button";
import { buttonLinkClass } from "../design/link-button";
import { inDesktopShell, openExternal } from "../shell/desktop";

/** Sign in with TurnPanel (identity.md section 3.1): the routes the browser is sent to, and the words for what can go wrong. */

const START = "/api/sign-in/turnpanel/start";

/** Which extra ways in this workspace offers right now (identity.md section 3.1). No session is needed to ask. */
export function useSignInMethods() {
  const api = useApi();
  return useQuery({
    queryKey: ["sign-in", "methods"],
    queryFn: ({ signal }) =>
      api.getJson<{
        turnpanel: boolean;
        titleBarColour?: settingsTools.TitleBarColour;
        personal?: boolean;
        here?: boolean;
        password?: boolean;
        passkey?: boolean;
        /** Forgot password is offered: passwords are used and the organization can send email. */
        passwordReset?: boolean;
        /** The organization's `sign_in_methods` (identity.md section 3). */
        methods?: string[];
        organization?: string | null;
        logoUrl?: string | null;
      }>("/api/sign-in/methods", signal),
    retry: false,
  });
}

/** Only Sign in with TurnPanel (`sign_in_methods = ["turnpanel"]`): no password form, no setup on the web. */
export const onlyTurnPanel = (methods: { methods?: string[] | undefined } | undefined): boolean =>
  methods?.methods?.length === 1 && methods.methods[0] === "turnpanel";

/**
 * Whether this is TurnPanel Personal, and whether the person is on the computer it runs on (screens.md section 2).
 * Both are false until the server says so, so an unanswered question shows the ordinary Server behaviour.
 */
export function usePersonalAccess(): { personal: boolean; here: boolean } {
  const methods = useSignInMethods().data;
  const personal = methods?.personal === true;
  return { personal, here: personal && methods?.here === true };
}

/** Where the browser goes to sign in; `next` is a path on this site. */
export const signInStartPath = (next: string): string =>
  `${START}?purpose=signin&next=${encodeURIComponent(next)}`;

/**
 * Where the browser goes to accept an invitation with TurnPanel (identity.md section 6): the account that comes back
 * becomes the new member when its email is the invited one. `switchAccount` asks TurnPanel's site which account.
 */
export const acceptStartPath = (token: string, switchAccount = false): string =>
  `${START}?purpose=accept_invite&invite=${encodeURIComponent(token)}&next=%2F${switchAccount ? "&switch=1" : ""}`;

/** Where the browser goes to link the signed-in person's TurnPanel account, coming back to their profile. */
export const linkStartPath = (personId: string): string =>
  `${START}?purpose=link&next=${encodeURIComponent(`/people/${personId}`)}`;

const COMMON: Record<string, string> = {
  denied: "You cancelled on TurnPanel, so nothing was done.",
  expired: "That took too long, or something changed on the way. Start again.",
  failed: "TurnPanel's service didn't accept that. Start again.",
  unreachable: "TurnPanel's service can't be reached right now. Try again in a moment.",
  unavailable: "Sign in with TurnPanel isn't available on this organization right now.",
  locked: "Too many tries from this address. Wait a little and try again.",
};

const SIGN_IN: Record<string, string> = {
  not_linked:
    "This TurnPanel account isn't linked to anyone in this organization. Sign in another way, then link it from your profile.",
};

const ACCEPT: Record<string, string> = {
  already_linked:
    "That TurnPanel account already belongs to someone in this organization. Sign in with it instead.",
  invitation_unusable:
    "This invitation can't be used any more. It may have been accepted, revoked or expired; ask for a new one.",
};

const LINK: Record<string, string> = {
  already_linked: "That TurnPanel account is already linked to someone else in this organization.",
  session_changed: "You were signed in as someone else when you came back. Sign in again and retry.",
};

/** The sentence for an error code the server put in the address, or undefined for a code it doesn't know. */
export function turnpanelErrorWords(
  code: string | null,
  where: "signin" | "link" | "accept",
): string | undefined {
  if (!code) return undefined;
  return (where === "signin" ? SIGN_IN : where === "link" ? LINK : ACCEPT)[code] ?? COMMON[code];
}

/** "a•••@example.com": which address an invitation is for, without spelling it out to whoever has the link. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "•••";
  return `${[...email.slice(0, at)][0]}•••${email.slice(at)}`;
}

/** The TurnPanel mark, as in the title bar. */
export function TurnPanelMark({ className = "size-5" }: { className?: string }) {
  return (
    <img
      src="/brand/brand-icon-32.png"
      srcSet="/brand/brand-icon-64.png 2x"
      alt=""
      aria-hidden="true"
      className={`rounded-[5px] ${className}`}
    />
  );
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const HANDOFF = "/api/sign-in/turnpanel/handoff";
const POLL_MS = 1500;
const GIVE_UP_MS = 10 * 60 * 1000;

/**
 * In the desktop app, on this computer's own server, TurnPanel's site opens in the system browser, where the person
 * is already signed in, and the window waits for it (identity.md section 3.1). Elsewhere it is an ordinary link.
 */
export const finishesInBrowser = (): boolean =>
  inDesktopShell() && typeof window !== "undefined" && LOOPBACK.has(window.location.hostname);

/**
 * Starts a sign-in or link that the system browser finishes, then asks the server until it has. Done or refused,
 * the window goes where the web flow's redirect would have: `next`, or the page that turns the code into words.
 */
function useBrowserHandoff(startPath: string, failPath: string) {
  const api = useApi();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const cancel = () => {
    clearTimeout(timer.current);
    setWaiting(false);
  };
  const start = async () => {
    setError(null);
    try {
      const { url } = await api.getJson<{ url: string }>(`${startPath}&handoff=1`);
      openExternal(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "That didn't start. Try again.");
      return;
    }
    setWaiting(true);
    const until = Date.now() + GIVE_UP_MS;
    const ask = async () => {
      const answer = await api
        .getJson<{ state: "waiting" | "done" | "failed"; next?: string; code?: string }>(HANDOFF)
        .catch(() => ({ state: "waiting" as const, next: undefined, code: undefined }));
      if (answer.state === "done") window.location.assign(answer.next ?? "/");
      else if (answer.state === "failed")
        window.location.assign(`${failPath}?turnpanel_error=${encodeURIComponent(answer.code ?? "expired")}`);
      else if (Date.now() > until) {
        setWaiting(false);
        setError(turnpanelErrorWords("expired", "signin") ?? null);
      } else timer.current = setTimeout(() => void ask(), POLL_MS);
    };
    timer.current = setTimeout(() => void ask(), POLL_MS);
  };
  return { waiting, error, start: () => void start(), cancel };
}

/** While the system browser has the sign-in: what to do there, and a way to stop waiting. */
function WaitingForBrowser({ onCancel, onAgain }: { onCancel: () => void; onAgain: () => void }) {
  return (
    <div role="status" className="flex flex-col items-center gap-2 text-center">
      <p className="text-ui text-ink-muted">Finish in your browser. This window carries on by itself.</p>
      <span className="flex gap-1">
        <Button size="sm" variant="ghost" onClick={onAgain}>
          Open the browser again
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </span>
    </div>
  );
}

/**
 * A real link, because it leaves the app for TurnPanel's site and comes back with a new session; in the desktop
 * app it opens the system browser instead.
 */
export function SignInWithTurnPanel({
  next,
  words = "Sign in with TurnPanel",
}: {
  next: string;
  words?: string;
}) {
  const label: ReactNode = (
    <>
      <TurnPanelMark />
      {words}
    </>
  );
  if (!finishesInBrowser()) {
    return (
      <a href={signInStartPath(next)} className={`${buttonLinkClass("neutral")} w-full`}>
        {label}
      </a>
    );
  }
  return <BrowserSignIn next={next} label={label} />;
}

function BrowserSignIn({ next, label }: { next: string; label: ReactNode }) {
  const handoff = useBrowserHandoff(signInStartPath(next), "/sign-in");
  if (handoff.waiting) return <WaitingForBrowser onCancel={handoff.cancel} onAgain={handoff.start} />;
  return (
    <>
      <Button variant="neutral" className="w-full" onClick={handoff.start}>
        {label}
      </Button>
      {handoff.error ? (
        <p role="alert" className="text-center text-micro text-error-ink">
          {handoff.error}
        </p>
      ) : null}
    </>
  );
}

/** The profile's Link, which in the desktop app finishes in the system browser too. */
export function LinkTurnPanel({ personId, children }: { personId: string; children: ReactNode }) {
  if (!finishesInBrowser()) {
    return (
      <a href={linkStartPath(personId)} className={buttonLinkClass("tonal", "sm")}>
        {children}
      </a>
    );
  }
  return <BrowserLink personId={personId}>{children}</BrowserLink>;
}

function BrowserLink({ personId, children }: { personId: string; children: ReactNode }) {
  const handoff = useBrowserHandoff(linkStartPath(personId), `/people/${personId}`);
  if (handoff.waiting) return <WaitingForBrowser onCancel={handoff.cancel} onAgain={handoff.start} />;
  return (
    <span className="flex flex-col items-end gap-1">
      <Button size="sm" variant="tonal" onClick={handoff.start}>
        {children}
      </Button>
      {handoff.error ? (
        <span role="alert" className="text-micro text-error-ink">
          {handoff.error}
        </span>
      ) : null}
    </span>
  );
}
