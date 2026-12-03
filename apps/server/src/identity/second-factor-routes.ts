import { ApiError } from "@turnpanel/api";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../http/app.js";
import type { Caller, EmailSecondFactor } from "./email-second-factor.js";
import { WindowLimiter } from "./lockout.js";
import type { IdentityContext } from "./people.js";
import { startSession, withCookies } from "./start-session.js";

const verifyBody = z.object({ challenge: z.string().min(1).max(200), code: z.string().max(20) });
const resendBody = z.object({ challenge: z.string().min(1).max(200) });

/**
 * The emailed code step (identity.md section 3.2): `POST /api/sign-in/code` takes the code for a challenge that a
 * correct password (or joining from an invitation) started and, when it is right, signs the person in;
 * `POST /api/sign-in/code/resend` sends a new code for the same challenge once its cooldown has passed.
 */
export function mountSecondFactor(
  app: Hono<AppEnv>,
  ctx: IdentityContext & { secondFactor: EmailSecondFactor },
) {
  // Per client address, beside each challenge's own tries and the per-email lockout.
  const perClient = new WindowLimiter(30, 10 * 60 * 1000);

  const callerOf = (c: Context<AppEnv>): Caller => {
    const o = c.get("origin");
    if (o.origin === "internal")
      throw new ApiError("not_found", "Sign-in isn't available from inside a space.");
    const ip = o.ip;
    if (ip && !perClient.allow(ip))
      throw new ApiError(
        "rate_limited",
        "Too many attempts from this address. Wait a few minutes and try again.",
        {
          reason: "locked",
          retryAfter: 600,
        },
      );
    return { ip, userAgent: c.req.header("user-agent") };
  };

  app.post("/api/sign-in/code", async (c) => {
    const caller = callerOf(c);
    const parsed = verifyBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiError("invalid_input", "Give the code from the email.");
    const { personId } = ctx.secondFactor.verify(parsed.data.challenge, parsed.data.code, caller);
    withCookies(c, await startSession(ctx.auth, c, personId));
    return c.json({ ok: true });
  });

  app.post("/api/sign-in/code/resend", async (c) => {
    const caller = callerOf(c);
    const parsed = resendBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiError("invalid_input", "This sign-in has expired. Sign in again.");
    return c.json({ secondFactor: await ctx.secondFactor.resend(parsed.data.challenge, caller) });
  });
}
