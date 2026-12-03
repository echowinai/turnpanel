import { ApiError } from "@turnpanel/api";
import type { Settings } from "@turnpanel/config";
import type { Context, Hono } from "hono";
import type { AppEnv } from "../http/app.js";
import { passwordResetEmail } from "../notifications/email-templates.js";
import type { Smtp } from "../notifications/smtp.js";
import { WindowLimiter } from "./lockout.js";
import { checkPasswordLink, createPasswordLink, usePasswordLink } from "./password-link.js";
import { type IdentityContext, revokeSessions } from "./people.js";
import { allowsMethod } from "./sign-in-methods.js";
import { startSession } from "./start-session.js";

/**
 * Forgot password (identity.md section 6, "Password reset"): a person asks for a link by email and sets a new password
 * from it. Offered only where mail can go out and passwords are used; otherwise every route here is `not_found`, the
 * same as a route that doesn't exist.
 *
 * The link is a password link (password-link.ts) made for `reset`: signed with the node's link key, valid for
 * `RESET_LINK_MINUTES`, and tied to the person's current password, so using it (or any other password change) ends it
 * and every other reset link sent before.
 */

export const RESET_LINK_MINUTES = 30;

/** What the request route says for every address, with or without an account, so it reveals nothing. */
export const RESET_REQUESTED =
  "If an account uses that email, a link to reset its password is on its way. It works once and expires in 30 minutes.";

const UNUSABLE =
  "This reset link has expired or has already been used. Ask for a new one and use the newest email.";

const OFF =
  "Password reset by email isn't available on this organization. Ask an organization admin for a link.";

export type PasswordResetMail = Pick<Smtp, "send">;

export interface PasswordResetOptions {
  /** The mail sender now in force (SMTP or the add-on's mail bridge); none means no resets. */
  mail: () => PasswordResetMail | undefined;
  /** `sign_in_methods` and the variant: no passwords, or Personal, means no resets. */
  config: () => Pick<Settings, "signInMethods" | "variant">;
  /** Where the emailed link points: the address the request came from when the organization answers on it, else its public address. */
  linkBase: (c: Context<AppEnv>) => string;
  /** The organization's name for the email, null while unnamed. */
  organization: () => string | null;
  log?: (line: string) => void;
  /** Tests inject a clock. */
  now?: () => Date;
}

/** Whether Forgot password is offered: passwords are used, it isn't Personal, and mail can go out. */
export function passwordResetAvailable(
  config: Pick<Settings, "signInMethods" | "variant">,
  mail: PasswordResetMail | undefined,
): boolean {
  return config.variant !== "personal" && allowsMethod(config, "password") && mail !== undefined;
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

export function mountPasswordReset(
  app: Hono<AppEnv>,
  ctx: IdentityContext,
  key: Buffer,
  o: PasswordResetOptions,
): void {
  const now = o.now ?? (() => new Date());
  const clock = () => now().getTime();
  // Per client address the caller is told (it says nothing about any account); per email the extra requests are
  // quietly not sent, so the answer stays the same for every address.
  const perClient = new WindowLimiter(10, 15 * 60 * 1000, clock);
  const perEmail = new WindowLimiter(3, 15 * 60 * 1000, clock);

  const guard = (c: Context<AppEnv>): PasswordResetMail => {
    if (c.get("origin").origin === "internal") throw new ApiError("not_found", "Not available here.");
    const mail = o.mail();
    if (!mail || !passwordResetAvailable(o.config(), mail)) throw new ApiError("not_found", OFF);
    return mail;
  };
  const body = async (c: Context<AppEnv>) =>
    (await c.req.json().catch(() => ({}))) as { email?: unknown; token?: unknown; password?: unknown };

  /** The person to email: someone with a password here who hasn't been removed. */
  const personFor = (email: string): string | undefined =>
    ctx.db.get<{ id: string }>(
      `select u.id from "user" u
         join people p on p.user_id = u.id
         join "account" a on a."userId" = u.id and a."providerId" = 'credential'
        where lower(u.email) = ? and p.removed_at is null`,
      [email],
    )?.id;

  app.post("/api/v1/password-reset/request", async (c) => {
    const mail = guard(c);
    const given = (await body(c)).email;
    const email = typeof given === "string" ? given.trim().toLowerCase() : "";
    if (!EMAIL.test(email) || email.length > 320)
      throw new ApiError("invalid_input", "Enter the email address you sign in with.");
    const ip = c.get("origin").ip ?? "unknown";
    if (!perClient.allow(ip))
      throw new ApiError("rate_limited", "Too many reset requests. Wait a few minutes and try again.", {
        retryAfter: 900,
      });
    const personId = perEmail.allow(email) ? personFor(email) : undefined;
    ctx.audit.record({
      actor: { type: "person", id: personId ?? "unknown", via: "session", ip },
      action: "password.reset_requested",
      outcome: "success",
      target: personId ? { type: "person", id: personId } : { type: "person", name: email },
      details: { sent: personId !== undefined },
    });
    if (personId) {
      const { token } = await createPasswordLink(ctx, key, personId, now(), {
        purpose: "reset",
        ttlMs: RESET_LINK_MINUTES * 60 * 1000,
      });
      const link = `${o.linkBase(c).replace(/\/+$/, "")}/reset-password?token=${encodeURIComponent(token)}`;
      // Not awaited: how long sending takes would otherwise tell an account from none.
      void mail
        .send({
          to: email,
          kind: "password_reset",
          ...passwordResetEmail(link, RESET_LINK_MINUTES, o.organization()),
        })
        .catch((err: unknown) =>
          o.log?.(`The password reset email to ${email} couldn't be sent: ${(err as Error).message}`),
        );
    }
    return c.json({ ok: true as const, message: RESET_REQUESTED });
  });

  // The reset page asks first, so a used or expired link says so before anyone types a password.
  app.post("/api/v1/password-reset/check", async (c) => {
    guard(c);
    const token = (await body(c)).token;
    const personId =
      typeof token === "string" ? await checkPasswordLink(ctx, key, token, "reset", now()) : undefined;
    if (!personId) throw new ApiError("forbidden", UNUSABLE, { reason: "link_unusable" });
    return c.json({ ok: true as const });
  });

  app.post("/api/v1/password-reset", async (c) => {
    guard(c);
    const b = await body(c);
    if (typeof b.token !== "string" || typeof b.password !== "string")
      throw new ApiError("invalid_input", "Give the link's token and a new password.");
    const done = await usePasswordLink(ctx, key, b.token, b.password, now(), "reset", UNUSABLE);
    // Whoever knew the old password is signed out everywhere; this browser is signed in with the new one.
    revokeSessions(ctx, { personId: done.personId });
    for (const cookie of await startSession(ctx.auth, c, done.personId))
      c.header("set-cookie", cookie, { append: true });
    return c.json({ ok: true as const });
  });
}
