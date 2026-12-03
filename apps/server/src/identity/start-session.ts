import type { Context } from "hono";
import type { AppEnv } from "../http/app.js";
import { IP_HEADER, ORIGIN_HEADER, type TurnpanelAuth } from "./auth.js";

/**
 * Signs a person in after something other than a password proved who they are: the one-time setup link or being on
 * the machine (owner setup), an invitation's token, a sign-in link printed on the node, or Sign in with TurnPanel.
 * Better Auth makes the session (turnpanel-session.ts): hashed token, bound to this client, in the normal session
 * cookie, and its own hook writes `session.sign_in`. Returns the cookies to set on the response.
 */
export async function startSession(
  auth: TurnpanelAuth,
  c: Context<AppEnv>,
  personId: string,
): Promise<string[]> {
  const o = c.get("origin");
  const headers = new Headers(c.req.raw.headers);
  headers.delete(ORIGIN_HEADER);
  headers.delete(IP_HEADER);
  headers.set(ORIGIN_HEADER, o.origin);
  if (o.ip) headers.set(IP_HEADER, o.ip);
  const made = await auth.api.createTurnpanelSession({
    body: { userId: personId },
    headers,
    asResponse: true,
  });
  return made.headers.getSetCookie();
}

/** Sets the session cookies `startSession` made on the response. */
export function withCookies(c: Context<AppEnv>, cookies: string[]): void {
  for (const cookie of cookies) c.header("set-cookie", cookie, { append: true });
}
