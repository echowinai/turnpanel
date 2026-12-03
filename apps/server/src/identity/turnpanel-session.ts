import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";

/**
 * Sign in with TurnPanel ends in an ordinary Better Auth session (identity.md section 3.1), so it is made by
 * Better Auth's own session code: hashed token, bound to the client that asked, set in the normal session cookie,
 * and audited by the same session hook as a password sign-in. This plugin only adds the one entry point that
 * code needs. `SERVER_ONLY` keeps it out of Better Auth's router, so it can be called with `auth.api` but has no
 * HTTP route, and `mountAuth` refuses its path as well: nothing on the network can ask for a session for a person.
 * (Better Auth's `scope: "server"` only hides an endpoint from its client and still routes it.)
 */
export function turnpanelSession() {
  return {
    id: "turnpanel-session",
    endpoints: {
      createTurnpanelSession: createAuthEndpoint(
        "/turnpanel/create-session",
        { method: "POST", body: z.object({ userId: z.string() }), metadata: { SERVER_ONLY: true } },
        async (ctx) => {
          const user = await ctx.context.internalAdapter.findUserById(ctx.body.userId);
          // Removed people are banned (people.ts), so this also keeps them out.
          if (!user || (user as { banned?: unknown }).banned) {
            throw new APIError("FORBIDDEN", { message: "That person can't sign in.", code: "NOT_ALLOWED" });
          }
          const session = await ctx.context.internalAdapter.createSession(user.id);
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ ok: true });
        },
      ),
    },
  };
}
