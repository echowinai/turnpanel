import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * App session tokens (api.md §3): `tp_app_<payload>.<mac>`. One is issued when a person opens an app and is
 * bound to that person, that app and that one open (`openId`). It is accepted only through the UI's bridge
 * endpoint, together with the person's own session. Closing the app, or the server restarting, ends it.
 */

const PREFIX = "tp_app_";

const claims = z.object({
  appId: z.string(),
  spaceId: z.string(),
  personId: z.string(),
  openId: z.string(),
  exp: z.number().int(),
});
export type AppSessionClaims = z.infer<typeof claims>;

/** A routing hint only. The home still verifies the token and its open session. */
export function appSpaceHint(token: string): string | undefined {
  if (!token.startsWith(PREFIX)) return;
  const end = token.indexOf(".", PREFIX.length);
  if (end < 0 || end > 4096) return;
  try {
    const parsed = claims.safeParse(
      JSON.parse(Buffer.from(token.slice(PREFIX.length, end), "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data.spaceId : undefined;
  } catch {
    return;
  }
}

/** A token lives at most this long; the page asks for a fresh one before it ends. */
export const APP_SESSION_TTL_MS = 12 * 3600 * 1000;

export class AppSessions {
  private readonly open = new Map<string, { personId: string; appId: string; exp: number }>();
  private readonly key: Buffer;

  constructor(
    key: Uint8Array,
    private readonly now: () => number = Date.now,
  ) {
    if (key.length !== 32) throw new Error(`The app token key must be 32 bytes, but it is ${key.length}.`);
    this.key = Buffer.from(key);
  }

  issue(o: { appId: string; spaceId: string; personId: string }): {
    token: string;
    openId: string;
    expiresAt: number;
  } {
    this.sweep();
    const openId = randomBytes(12).toString("base64url");
    const exp = this.now() + APP_SESSION_TTL_MS;
    this.open.set(openId, { personId: o.personId, appId: o.appId, exp });
    const payload = Buffer.from(JSON.stringify({ ...o, openId, exp })).toString("base64url");
    return {
      token: `${PREFIX}${payload}.${this.mac(payload).toString("base64url")}`,
      openId,
      expiresAt: exp,
    };
  }

  /** The claims of a genuine, unexpired token for an app that is still open, or null. Never says which check failed. */
  verify(token: string): AppSessionClaims | null {
    if (!token.startsWith(PREFIX)) return null;
    const [payload, mac, ...rest] = token.slice(PREFIX.length).split(".");
    if (!payload || !mac || rest.length > 0) return null;
    const expected = this.mac(payload);
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    const parsed = claims.safeParse(json);
    if (!parsed.success || parsed.data.exp <= this.now()) return null;
    const open = this.open.get(parsed.data.openId);
    if (!open || open.personId !== parsed.data.personId || open.appId !== parsed.data.appId) return null;
    return parsed.data;
  }

  /** Ends one open, or every open of an app (uninstall, disable). */
  close(openId: string): void {
    this.open.delete(openId);
  }

  closeApp(appId: string): void {
    for (const [id, o] of this.open) if (o.appId === appId) this.open.delete(id);
  }

  private mac(payload: string): Buffer {
    return createHmac("sha256", this.key).update(`${PREFIX}${payload}`).digest();
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, o] of this.open) if (o.exp <= now) this.open.delete(id);
  }
}
