import { createHash, randomBytes } from "node:crypto";
import { ApiError, type AuditRecordInput, type workspaceTools } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { Context, Hono } from "hono";
import type { AddonClient } from "../addon/client.js";
import type { AppEnv } from "../http/app.js";
import { open, seal } from "../secrets/cipher.js";
import { titleBarColour } from "../workspace-settings/appearance.js";
import { logoUrl } from "../workspace-settings/logo.js";
import { FailureTracker, WindowLimiter } from "./lockout.js";
import {
  acceptInvitation,
  type IdentityContext,
  landingAfterJoin,
  organizationName,
  pendingInvitationFor,
  previewInvitation,
} from "./people.js";
import { allowsMethod, listedMethods, methodOff } from "./sign-in-methods.js";
import { startSession } from "./start-session.js";
import {
  linkProblem,
  linkTurnpanel,
  personLinkedTo,
  sameEmail,
  type TurnpanelAccount,
} from "./turnpanel-link.js";

/**
 * Sign in with TurnPanel (identity.md section 3.1): the three routes, the cookie that ties a callback to the
 * start that made it, and the rules for when it is on. TurnPanel's service proves who the person is; this module
 * decides which person that is here, and only a linked account ever signs anyone in.
 */

export const COOKIE = "tp_turnpanel_signin";
/** The desktop app's handoff (identity.md section 3.1): which request its window is waiting for, and the secret. */
export const HANDOFF_COOKIE = "tp_turnpanel_handoff";
const COOKIE_PATH = "/api/sign-in/turnpanel";
const COOKIE_SECONDS = 10 * 60;
const AAD = "turnpanel-signin-cookie";
export interface TurnpanelSignInDeps {
  ctx: IdentityContext;
  addon: AddonClient;
  /** The account connection: whether it exists and its token (the token never leaves core). */
  account: {
    info: {
      connected: boolean;
      plan: string | null;
    };
    deviceToken(): Promise<string | undefined>;
  };
  config: () => ServerConfig;
  /** The addresses this workspace is reached at: the front door, the tunnel's name, this machine's own addresses. */
  trustedOrigins: () => readonly string[];
  /** Derived from the node key; seals the cookie. */
  key: Buffer;
  workspaceName: () => string;
  /** Forgot password is offered (password-reset.ts): passwords are used and mail can go out. */
  passwordReset?: () => boolean;
  /** Tests inject these; production leaves them out. */
  failures?: FailureTracker;
  limiter?: WindowLimiter;
  now?: () => Date;
}
type Purpose = "signin" | "link" | "accept_invite";
const PURPOSES: readonly string[] = ["signin", "link", "accept_invite"];
interface Pending {
  /** The add-on's request id. */
  r: string;
  /** The PKCE verifier. */
  v: string;
  p: Purpose;
  /** Where to go afterwards. */
  n: string;
  /** For `link`, the person who started it. */
  u?: string;
  /** For `accept_invite`, the invitation's token (the link's credential, kept only in this sealed cookie). */
  i?: string;
  /** Expiry, in epoch milliseconds. */
  e: number;
}

/** The error codes the sign-in page and the profile show in words (apps/ui, SignIn and the TurnPanel account card). */
export type SignInErrorCode =
  | "not_linked"
  | "denied"
  | "expired"
  | "failed"
  | "unreachable"
  | "unavailable"
  | "locked"
  | "already_linked"
  | "session_changed"
  | "email_mismatch"
  | "invitation_unusable";

/** What redeeming a code came to: the account, or why not, with what the audit records. */
type Refusal = {
  ok: false;
  code: SignInErrorCode;
  reason: string;
  outcome: "failure" | "denied";
  email?: string;
};
type Redeemed =
  | {
      ok: true;
      account: TurnpanelAccount;
    }
  | Refusal;

/** A sign-in the desktop app started for the system browser to finish; kept in memory, like the lockout. */
interface Handoff {
  pending: Pending;
  /** The hash of the secret in the app window's handoff cookie. */
  secret: string;
  /** Set when the browser has come back. */
  result?: Redeemed;
}
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Only a path on this site: starts with one slash, no scheme-relative or backslash tricks, no control characters. */
export function sameSitePath(next: string | undefined | null): next is string {
  return (
    typeof next === "string" &&
    /^\/(?![/\\])/.test(next) &&
    ![...next].some((ch) => ch === "\\" || ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  );
}
const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
export function mountTurnpanelSignIn(app: Hono<AppEnv>, d: TurnpanelSignInDeps): void {
  const failures = d.failures ?? new FailureTracker();
  const limiter = d.limiter ?? new WindowLimiter(10, 60_000);
  const nowMs = () => (d.now ? d.now() : new Date()).getTime();
  const handoffs = new Map<string, Handoff>();
  const liveHandoff = (requestId: string | undefined): Handoff | undefined => {
    for (const [id, h] of handoffs) if (h.pending.e <= nowMs()) handoffs.delete(id);
    return requestId ? handoffs.get(requestId) : undefined;
  };
  const unavailable = (): string | undefined => turnpanelUnavailable(d);
  const audit = (e: AuditRecordInput) => d.ctx.audit.record(e);
  const actorOf = (c: Context<AppEnv>, personId?: string): AuditRecordInput["actor"] => {
    const o = c.get("origin");
    return {
      type: "person",
      id: personId ?? "unknown",
      via: "session",
      ip: o.ip,
      userAgent: o.userAgent,
    };
  };

  /** The origin the browser used, from the Host header, which counts only if it is one of the workspace's own. */
  const browserOrigin = (c: Context<AppEnv>): string => {
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    const forwarded = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
    const scheme =
      c.env.listener === "proxy"
        ? forwarded === "http"
          ? "http"
          : "https"
        : new URL(c.req.url).protocol.replace(":", "");
    let origin: string | undefined;
    try {
      origin = host ? new URL(`${scheme}://${host}`).origin : undefined;
    } catch {
      origin = undefined;
    }
    const trusted = d.trustedOrigins().flatMap((o) => {
      try {
        return [new URL(o).origin];
      } catch {
        return [];
      }
    });
    if (!origin || !trusted.includes(origin)) {
      throw new ApiError(
        "forbidden",
        "This address isn't one of this organization's own, so TurnPanel's service can't send you back to it. Open the organization at its usual address and try again.",
      );
    }
    return origin;
  };
  const seal64 = (p: Pending): string => {
    const sealed = seal(JSON.stringify(p), d.key, AAD);
    return `${sealed.nonce.toString("base64url")}.${sealed.ciphertext.toString("base64url")}`;
  };
  const unseal = (value: string | undefined): Pending | undefined => {
    const [nonce, body] = (value ?? "").split(".");
    if (!nonce || !body) return undefined;
    try {
      const p = JSON.parse(
        open(Buffer.from(body, "base64url"), Buffer.from(nonce, "base64url"), d.key, AAD),
      ) as Pending;
      return typeof p.r === "string" && typeof p.v === "string" && p.e > nowMs() ? p : undefined;
    } catch {
      return undefined;
    }
  };
  const cookieOf = (header: string | undefined, name = COOKIE): string | undefined => {
    for (const part of (header ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return undefined;
  };
  const cookieHeader = (value: string, secure: boolean, maxAge: number, name = COOKIE): string =>
    `${name}=${value}; Path=${COOKIE_PATH}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  const methods = (c: Context<AppEnv>): workspaceTools.SignInMethods => {
    const v = d.config().values;
    return {
      //
      personal: v.variant === "personal",
      organization: organizationName(d.ctx),
      logoUrl: logoUrl(d.ctx.db),
      titleBarColour: titleBarColour(d.ctx.db),
      turnpanel: allowsMethod(v, "turnpanel") && unavailable() === undefined,
      here: c.get("origin").origin === "local",
      password: v.variant !== "personal" && allowsMethod(v, "password"),
      passkey: v.variant !== "personal" && allowsMethod(v, "passkey"),
      passwordReset: d.passwordReset?.() ?? false,
      methods: listedMethods(v),
    };
  };
  app.get("/api/sign-in/methods", (c) => {
    if (c.get("origin").origin === "internal")
      throw new ApiError("not_found", "Sign-in isn't available here.");
    return c.json(methods(c));
  });
  app.get("/api/sign-in/turnpanel/start", async (c) => {
    const o = c.get("origin");
    if (o.origin === "internal")
      throw new ApiError("not_found", "Sign-in isn't available from inside a space.");
    const purposeParam = c.req.query("purpose") ?? "signin";
    if (!PURPOSES.includes(purposeParam))
      throw new ApiError("invalid_input", "The purpose is signin, link or accept_invite.");
    const purpose = purposeParam as Purpose;
    // TurnPanel's own site says when it sent the browser, so it can leave out its consent card for a Cloud
    // computer's members (cloud.md section 5.2). Core only passes it on; it decides nothing here.
    const from = c.req.query("from");
    if (from !== undefined && from !== "turnpanel")
      throw new ApiError("invalid_input", "`from` is turnpanel, or left out.");
    // Switch account (the invitation page, after an email that didn't match): TurnPanel's site asks which account.
    const switchAccount = c.req.query("switch") === "1";
    // The desktop app opens TurnPanel's site in the system browser, which can't hand a session to the app's window.
    // Only this computer's own server does it: the browser comes back to a loopback address, so the code never
    // reaches anyone else's workspace and a link started here can't sign in someone on another computer.
    const handoff = c.req.query("handoff") === "1";
    const key = o.ip ?? "unknown";
    // Too many starts, or too many refused codes, from one address.
    const wait = failures.waitSeconds(key);
    if (wait > 0 || !limiter.allow(key)) {
      audit({
        actor: actorOf(c),
        action: "turnpanel_signin.refused",
        outcome: "denied",
        reason: "rate_limited",
        target: {
          type: "person",
        },
        details: {
          phase: "start",
        },
      });
      throw new ApiError("rate_limited", "Too many sign-in attempts. Wait a minute and try again.", {
        retryAfter: wait > 0 ? wait : 60,
      });
    }
    const off = unavailable();
    if (off) throw new ApiError("unavailable", off);
    // Signing in and joining are ways in, which `sign_in_methods` may leave out; linking only names the account.
    if (purpose === "accept_invite" && d.config().values.variant === "personal")
      throw new ApiError("forbidden", "TurnPanel Personal is for one person, so it has no invitations.");
    if (purpose !== "link" && !allowsMethod(d.config().values, "turnpanel"))
      throw new ApiError("forbidden", methodOff(d.config().values, "turnpanel"));
    // The invitation must be usable now, refused in the words accepting it would use; its email goes to TurnPanel's
    // site so a person without an account makes one with that address.
    const inviteToken = c.req.query("invite");
    if (purpose === "accept_invite" && !inviteToken)
      throw new ApiError("invalid_input", "Give the invitation's token as `invite`.");
    const invitation =
      purpose === "accept_invite" ? previewInvitation(d.ctx, inviteToken as string) : undefined;
    const principal = c.get("principal");
    const personId = principal?.caller === "session" ? principal.personId : undefined;
    if (purpose === "link" && !personId)
      throw new ApiError(
        "unauthenticated",
        "Sign in first, then link your TurnPanel account from your profile.",
      );
    const requestedNext = c.req.query("next");
    if (requestedNext !== undefined && !sameSitePath(requestedNext))
      throw new ApiError("invalid_input", "`next` must be a path on this site, such as /people.");
    const next = requestedNext ?? (purpose === "link" ? `/people/${personId}` : "/");
    const origin = browserOrigin(c);
    if (handoff && (o.origin !== "local" || !LOOPBACK_HOSTS.has(new URL(origin).hostname)))
      throw new ApiError(
        "invalid_input",
        "Finishing in the browser works only with this computer's own TurnPanel.",
      );
    const secure = origin.startsWith("https:");
    const verifier = randomBytes(32).toString("base64url");
    const token = await d.account.deviceToken();
    if (!token)
      throw new ApiError("unavailable", "This organization isn't connected to a TurnPanel account.");
    let started: {
      requestId: string;
      authorizeUrl: string;
    };
    try {
      started = await d.addon.signInStart(token, {
        returnTo: `${origin}/api/sign-in/turnpanel/callback`,
        codeChallenge: sha256(verifier),
        purpose,
        workspaceName: d.workspaceName(),
        ...(from
          ? {
              from,
            }
          : {}),
        ...(invitation
          ? {
              loginHint: invitation.email,
            }
          : {}),
        ...(switchAccount
          ? {
              switchAccount: true,
            }
          : {}),
      });
      const url = new URL(started.authorizeUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("not a web address");
    } catch {
      audit({
        actor: actorOf(c, personId),
        action: "turnpanel_signin.refused",
        outcome: "failure",
        reason: "unreachable",
        target: {
          type: "person",
          ...(personId
            ? {
                id: personId,
              }
            : {}),
        },
        details: {
          phase: "start",
          purpose,
        },
      });
      if (handoff)
        throw new ApiError(
          "unavailable",
          "TurnPanel's service can't be reached right now. Try again in a moment.",
        );
      return c.redirect(
        failUrl(
          {
            p: purpose,
            ...(personId
              ? {
                  u: personId,
                }
              : {}),
            ...(inviteToken
              ? {
                  i: inviteToken,
                }
              : {}),
          },
          "unreachable",
        ),
        302,
      );
    }

    // Written before the browser is sent away (identity.md section 3.1).
    audit({
      actor: actorOf(c, personId),
      action: "turnpanel_signin.started",
      outcome: "success",
      target: {
        type: "person",
        ...(personId
          ? {
              id: personId,
            }
          : {}),
      },
      details: {
        purpose,
        host: new URL(origin).host,
        ...(handoff
          ? {
              browser: "system",
            }
          : {}),
        ...(from
          ? {
              from,
            }
          : {}),
      },
    });
    const pending: Pending = {
      r: started.requestId,
      v: verifier,
      p: purpose,
      n: next,
      ...(purpose === "link"
        ? {
            u: personId,
          }
        : {}),
      ...(purpose === "accept_invite"
        ? {
            i: inviteToken,
          }
        : {}),
      e: nowMs() + COOKIE_SECONDS * 1000,
    };
    if (handoff) {
      const secret = randomBytes(32).toString("base64url");
      liveHandoff(undefined);
      handoffs.set(started.requestId, {
        pending,
        secret: sha256(secret),
      });
      const headers = new Headers({
        "cache-control": "no-store",
        "content-type": "application/json",
      });
      headers.append(
        "set-cookie",
        cookieHeader(`${started.requestId}.${secret}`, secure, COOKIE_SECONDS, HANDOFF_COOKIE),
      );
      return new Response(
        JSON.stringify({
          url: started.authorizeUrl,
        }),
        {
          status: 200,
          headers,
        },
      );
    }
    const headers = new Headers({
      location: started.authorizeUrl,
      "cache-control": "no-store",
    });
    headers.append("set-cookie", cookieHeader(seal64(pending), secure, COOKIE_SECONDS));
    return new Response(null, {
      status: 302,
      headers,
    });
  });

  /** Redeems the code the browser brought back for the account it proves, after the checks every callback makes. */
  async function redeem(c: Context<AppEnv>, pending: Pending, requestId: string): Promise<Redeemed> {
    const key = c.get("origin").ip ?? "unknown";
    const no = (
      code: SignInErrorCode,
      reason: string,
      outcome: "failure" | "denied" = "failure",
    ): Refusal => ({
      ok: false,
      code,
      reason,
      outcome,
    });
    if (failures.waitSeconds(key) > 0) return no("locked", "locked", "denied");
    if (unavailable()) return no("unavailable", "unavailable", "denied");
    if (c.req.query("error")) return no("denied", "denied_by_person", "denied");
    const code = c.req.query("code");
    if (!code) return no("failed", "no_code");
    try {
      const token = await d.account.deviceToken();
      if (!token) return no("unavailable", "not_connected", "denied");
      const account = await d.addon.signInRedeem(token, {
        requestId,
        code,
        codeVerifier: pending.v,
      });
      if (typeof account.userId !== "string" || !account.userId) throw new Error("no account id");
      return {
        ok: true,
        account,
      };
    } catch (err) {
      // A code TurnPanel's service refuses counts against this address; the service being away does not.
      if (err instanceof ApiError && err.code === "forbidden") {
        failures.failed(key);
        return no("failed", "redeem_forbidden");
      }
      return no("unreachable", "redeem_unreachable");
    }
  }

  /**
   * What a proven account does here, decided against the request `c` (the browser that came back, or for a
   * handoff the app window claiming it): a link for the person who started it, or a session for the linked person.
   */
  async function complete(
    c: Context<AppEnv>,
    pending: Pending,
    account: TurnpanelAccount,
  ): Promise<
    | Refusal
    | {
        ok: true;
        next: string;
        cookies: string[];
      }
  > {
    const o = c.get("origin");
    const key = o.ip ?? "unknown";
    const no = (code: SignInErrorCode, reason: string, email?: string): Refusal => ({
      ok: false,
      code,
      reason,
      outcome: "failure",
      ...(email
        ? {
            email,
          }
        : {}),
    });
    if (pending.p === "link") {
      const principal = c.get("principal");
      const personId = principal?.caller === "session" ? principal.personId : undefined;
      if (!personId || personId !== pending.u) return no("session_changed", "session_changed");
      if (linkProblem(d.ctx, personId, account)) return no("already_linked", "linked_elsewhere");
      linkTurnpanel(d.ctx, {
        personId,
        account,
        actor: actorOf(c, personId),
        how: "profile",
      });
      failures.succeeded(key);
      return {
        ok: true,
        next: pending.n,
        cookies: [],
      };
    }
    if (pending.p === "accept_invite") {
      if (d.config().values.variant === "personal") return no("not_linked", "personal_no_invitations");
      // The account must be the invited email (identity.md section 6), so a forwarded link lets nobody else in.
      let invitedEmail: string;
      try {
        invitedEmail = previewInvitation(d.ctx, pending.i ?? "").email;
      } catch {
        return no("invitation_unusable", "invitation_unusable", account.email);
      }
      if (!sameEmail(account.email, invitedEmail))
        return no("email_mismatch", "email_mismatch", account.email);
      if (personLinkedTo(d.ctx, account.userId))
        return no("already_linked", "linked_elsewhere", account.email);
      let personId: string;
      let spaceId: string | undefined;
      try {
        ({ personId, spaceId } = await acceptInvitation(d.ctx, {
          token: pending.i ?? "",
          name: account.name || account.email,
          turnpanel: account,
        }));
      } catch (err) {
        if (err instanceof ApiError && err.message.includes("TurnPanel account"))
          return no("already_linked", "linked_elsewhere", account.email);
        return no("invitation_unusable", "invitation_unusable", account.email);
      }
      let cookies: string[];
      try {
        cookies = await startSession(d.ctx.auth, c, personId);
      } catch {
        return no("failed", "session_refused");
      }
      failures.succeeded(key);
      return {
        ok: true,
        // Straight into the invited space (identity.md section 6), unless the page asked for somewhere else.
        next: landingAfterJoin(spaceId, pending.n),
        cookies,
      };
    }
    let personId = personLinkedTo(d.ctx, account.userId);
    let joinedSpace: string | undefined;
    if (!personId) {
      // Invited, but came to Sign in rather than the invitation's link: the account's email is the invited one, which
      // is all accepting from the link checks (pendingInvitationFor).
      const invitationId =
        d.config().values.variant === "personal" ? undefined : pendingInvitationFor(d.ctx, account.email);
      if (!invitationId) return no("not_linked", "turnpanel_not_linked", account.email);
      try {
        ({ personId, spaceId: joinedSpace } = await acceptInvitation(d.ctx, {
          invitationId,
          name: account.name || account.email,
          turnpanel: account,
        }));
      } catch (err) {
        if (err instanceof ApiError && err.message.includes("TurnPanel account"))
          return no("already_linked", "linked_elsewhere", account.email);
        return no("invitation_unusable", "invitation_unusable", account.email);
      }
    }
    let cookies: string[];
    try {
      cookies = await startSession(d.ctx.auth, c, personId);
    } catch {
      return no("failed", "session_refused");
    }
    failures.succeeded(key);
    return {
      ok: true,
      next: landingAfterJoin(joinedSpace, pending.n),
      cookies,
    };
  }
  const auditRefusal = (c: Context<AppEnv>, p: Pending | undefined, r: Refusal) =>
    audit({
      actor: actorOf(c, p?.u),
      action: p && r.code !== "not_linked" ? "turnpanel_signin.refused" : "session.sign_in_failed",
      outcome: r.outcome,
      reason: r.reason,
      target: {
        type: "person",
        ...(p?.u
          ? {
              id: p.u,
            }
          : {}),
        ...(r.email
          ? {
              name: r.email,
            }
          : {}),
      },
      details: {
        phase: "callback",
        purpose: p?.p ?? "signin",
      },
    });

  /** The page the system browser lands on when the desktop app started the sign-in. */
  const handoffPage = (c: Context<AppEnv>, ok: boolean): Response =>
    c.html(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>TurnPanel</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f6f8;color:#1d1d24}@media(prefers-color-scheme:dark){body{background:#17171c;color:#ececf1}}main{max-width:26rem;padding:24px;text-align:center}h1{font-size:20px;margin:0 0 8px}</style></head><body><main><h1>${ok ? "Back to TurnPanel" : "That didn't finish"}</h1><p>${ok ? "You can close this tab. The TurnPanel app is finishing your sign-in." : "Go back to the TurnPanel app, which says why, and try again from there."}</p></main></body></html>`,
      ok ? 200 : 400,
      {
        "cache-control": "no-store",
      },
    );

  // The app window asks here until the browser has come back, then gets its session (or the reason there is none).
  app.get("/api/sign-in/turnpanel/handoff", async (c) => {
    if (c.get("origin").origin !== "local")
      throw new ApiError("not_found", "Only the TurnPanel app on this computer finishes a sign-in here.");
    const [requestId, secret] = (cookieOf(c.req.header("cookie"), HANDOFF_COOKIE) ?? "").split(".");
    const h = liveHandoff(requestId);
    const secure = c.req.url.startsWith("https:");
    const answer = (body: Record<string, unknown>, cookies: string[] = []): Response => {
      const headers = new Headers({
        "cache-control": "no-store",
        "content-type": "application/json",
      });
      for (const cookie of cookies) headers.append("set-cookie", cookie);
      if (body.state !== "waiting") headers.append("set-cookie", cookieHeader("", secure, 0, HANDOFF_COOKIE));
      return new Response(JSON.stringify(body), {
        status: 200,
        headers,
      });
    };
    if (!h || !requestId || !secret || sha256(secret) !== h.secret)
      return answer({
        state: "failed",
        code: "expired",
      });
    if (!h.result)
      return answer({
        state: "waiting",
      });
    handoffs.delete(requestId);
    if (!h.result.ok)
      return answer({
        state: "failed",
        code: h.result.code,
      });
    const done = await complete(c, h.pending, h.result.account);
    if (!done.ok) {
      auditRefusal(c, h.pending, done);
      return answer({
        state: "failed",
        code: done.code,
      });
    }
    return answer(
      {
        state: "done",
        next: done.next,
      },
      done.cookies,
    );
  });

  /** Where a failed sign-in goes back to, with a code the page turns into words: the page it started from. */
  function failUrl(p: Pick<Pending, "p" | "u" | "i"> | undefined, code: SignInErrorCode) {
    const page =
      p?.p === "link" && p.u
        ? `/people/${p.u}`
        : p?.p === "accept_invite" && p.i
          ? `/invite/${encodeURIComponent(p.i)}`
          : "/sign-in";
    return `${page}?turnpanel_error=${code}`;
  }
  app.get("/api/sign-in/turnpanel/callback", async (c) => {
    const o = c.get("origin");
    if (o.origin === "internal")
      throw new ApiError("not_found", "Sign-in isn't available from inside a space.");
    const secure = (() => {
      try {
        return browserOrigin(c).startsWith("https:");
      } catch {
        return c.req.url.startsWith("https:");
      }
    })();
    const pending = unseal(cookieOf(c.req.header("cookie")));
    const finish = (location: string, extra: Headers = new Headers()): Response => {
      const headers = new Headers(extra);
      headers.set("location", location);
      headers.set("cache-control", "no-store");
      headers.append("set-cookie", cookieHeader("", secure, 0));
      return new Response(null, {
        status: 302,
        headers,
      });
    };
    const refuse = (
      code: SignInErrorCode,
      reason: string,
      p: Pending | undefined,
      outcome: "failure" | "denied" = "failure",
      email?: string,
    ): Response => {
      audit({
        actor: actorOf(c, p?.u),
        action: p && code !== "not_linked" ? "turnpanel_signin.refused" : "session.sign_in_failed",
        outcome,
        reason,
        target: {
          type: "person",
          ...(p?.u
            ? {
                id: p.u,
              }
            : {}),
          ...(email
            ? {
                name: email,
              }
            : {}),
        },
        details: {
          phase: "callback",
          purpose: p?.p ?? "signin",
        },
      });
      return finish(failUrl(p, code));
    };
    const requestId = c.req.query("request");
    // The desktop app's sign-in comes back to the system browser, which has no cookie: the app window claims it.
    const handoff =
      o.origin === "local" && (!pending || pending.r !== requestId) ? liveHandoff(requestId) : undefined;
    if (handoff && requestId && !handoff.result) {
      const redeemed = await redeem(c, handoff.pending, requestId);
      if (!redeemed.ok) auditRefusal(c, handoff.pending, redeemed);
      handoff.result = redeemed;
      return handoffPage(c, redeemed.ok);
    }
    if (!pending || !requestId || pending.r !== requestId)
      return refuse("expired", pending ? "request_mismatch" : "no_cookie", pending);
    const redeemed = await redeem(c, pending, requestId);
    if (!redeemed.ok) return refuse(redeemed.code, redeemed.reason, pending, redeemed.outcome);
    const done = await complete(c, pending, redeemed.account);
    if (!done.ok) return refuse(done.code, done.reason, pending, done.outcome, done.email);
    const out = new Headers();
    for (const cookie of done.cookies) out.append("set-cookie", cookie);
    return finish(done.next, out);
  });
}

// Any plan but none and the free one (the account readout's `plan`, addon.md section 4).
const _paid = (plan: string | null) => plan !== null && plan !== "free";

/**
 * Why Sign in with TurnPanel is off right now, or undefined when it is on (identity.md section 3.1). Health asks
 * too: with only `turnpanel` in `sign_in_methods`, this being set means nobody can sign in.
 */
export function turnpanelUnavailable(
  d: Pick<TurnpanelSignInDeps, "addon" | "config"> & {
    account: Pick<TurnpanelSignInDeps["account"], "info">;
  },
): string | undefined {
  const v = d.config().values;
  if (v.airGap === true) return "Sign in with TurnPanel is off in air-gapped mode.";
  if (d.addon.presence() !== "present" || !d.addon.has("signin"))
    return "Sign in with TurnPanel needs the TurnPanel add-on.";
  if (v.signInWithTurnpanel === false)
    return "An admin turned off Sign in with TurnPanel for this organization.";
  if (!d.account.info.connected) return "This organization isn't connected to a TurnPanel account.";
  //
  // (editions.md section 0).

  return undefined;
}
