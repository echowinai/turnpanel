import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ApiError } from "@turnpanel/api";
import type { Settings } from "@turnpanel/config";
import type { Hono } from "hono";
import type { AppEnv } from "../http/app.js";
import { assertPasswordAllowed } from "./auth.js";
import type { IdentityContext } from "./people.js";
import { passwordsOff } from "./sign-in-methods.js";
import { startSession } from "./start-session.js";

/**
 * A link an admin or the importer hands to a person so they can set a password (identity.md section 5, "an admin
 * creates a reset link"). The token is stateless: it is signed with a key derived from the node key and carries a
 * fingerprint of the person's current password, so using it (or any other password change) makes it stop working.
 */

const TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What a link is for: `set` is the admin's or the importer's link (7 days, `/password-link`); `reset` is the one
 * emailed from Forgot password (password-reset.ts), short-lived and taken only by the reset routes, so neither can
 * stand in for the other.
 */
export type PasswordLinkPurpose = "set" | "reset";

const sign = (key: Buffer, body: string) => createHmac("sha256", key).update(body).digest("base64url");

async function fingerprint(ctx: IdentityContext, personId: string): Promise<string> {
  const context = await ctx.auth.$context;
  const found = await context.internalAdapter.findUserById(personId);
  if (!found) throw new ApiError("not_found", "That person doesn't exist.");
  const accounts = await context.internalAdapter.findAccounts(personId);
  const hash = accounts?.find((a) => a.providerId === "credential")?.password ?? "";
  return createHash("sha256").update(hash).digest("base64url").slice(0, 16);
}

export async function createPasswordLink(
  ctx: IdentityContext,
  key: Buffer,
  personId: string,
  now: Date = new Date(),
  { purpose = "set", ttlMs = TTL_MS }: { purpose?: PasswordLinkPurpose; ttlMs?: number } = {},
): Promise<{ token: string; expiresAt: string }> {
  const expires = new Date(now.getTime() + ttlMs);
  const claims = { p: personId, e: expires.getTime(), f: await fingerprint(ctx, personId) };
  const body = Buffer.from(JSON.stringify(purpose === "set" ? claims : { ...claims, k: purpose })).toString(
    "base64url",
  );
  return { token: `${body}.${sign(key, body)}`, expiresAt: expires.toISOString() };
}

const BAD = "That password link isn't valid. It may have expired or been used; ask an admin for a new one.";

/**
 * The person a link is for, when it is signed with `key`, made for `purpose`, not expired, and the person's password
 * is still the one it was made against; otherwise undefined. Checks only: nothing changes.
 */
export async function checkPasswordLink(
  ctx: IdentityContext,
  key: Buffer,
  token: string,
  purpose: PasswordLinkPurpose,
  now: Date = new Date(),
): Promise<string | undefined> {
  const [body, sig] = token.split(".");
  if (!body || !sig) return undefined;
  const expected = Buffer.from(sign(key, body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  let claims: { p?: unknown; e?: unknown; f?: unknown; k?: unknown };
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof claims.p !== "string" || typeof claims.e !== "number") return undefined;
  if ((claims.k ?? "set") !== purpose) return undefined;
  if (claims.e < now.getTime()) return undefined;
  if ((await fingerprint(ctx, claims.p).catch(() => "")) !== claims.f) return undefined;
  return claims.p;
}

export async function usePasswordLink(
  ctx: IdentityContext,
  key: Buffer,
  token: string,
  password: string,
  now: Date = new Date(),
  purpose: PasswordLinkPurpose = "set",
  refusal = BAD,
): Promise<{ personId: string }> {
  const personId = await checkPasswordLink(ctx, key, token, purpose, now);
  if (!personId) throw new ApiError("forbidden", refusal, { reason: "link_unusable" });
  assertPasswordAllowed(password);
  const context = await ctx.auth.$context;
  await context.internalAdapter.updatePassword(personId, await context.password.hash(password));
  ctx.audit.record({
    actor: { type: "person", id: personId },
    action: "password.changed",
    outcome: "success",
    target: { type: "person", id: personId },
    details: { how: purpose === "reset" ? "password_reset" : "password_link" },
  });
  return { personId };
}

/** The page behind a password link posts here; the token is the credential. */
export function mountPasswordLink(
  app: Hono<AppEnv>,
  ctx: IdentityContext,
  key: Buffer,
  /** The organization's `sign_in_methods`: without `password` there is no password to set (identity.md section 3). */
  methods: () => Pick<Settings, "signInMethods"> = () => ({ signInMethods: undefined }),
): void {
  app.post("/api/v1/password-link", async (c) => {
    if (c.get("origin").origin === "internal") throw new ApiError("not_found", "Not available here.");
    const off = passwordsOff(methods());
    if (off) throw new ApiError("forbidden", off);
    const body = (await c.req.json().catch(() => ({}))) as { token?: unknown; password?: unknown };
    if (typeof body.token !== "string" || typeof body.password !== "string")
      throw new ApiError("invalid_input", "Give the link's token and a new password.");
    const done = await usePasswordLink(ctx, key, body.token, body.password);
    // Signed in straight away, as after an invitation: the link already proved who this is.
    for (const cookie of await startSession(ctx.auth, c, done.personId))
      c.header("set-cookie", cookie, { append: true });
    return c.json(done);
  });
}
