import type { Hono } from "hono";
import type { AppEnv } from "../http/app.js";
import { IP_HEADER, ORIGIN_HEADER, type TurnpanelAuth } from "./auth.js";
import { isLocalhostName, type PasskeyHosts } from "./passkey-hosts.js";

/** The passkey routes that name the relying party; listing and removing a passkey work on any address. */
const RELYING_PARTY_PATHS = new Set([
  "/api/auth/passkey/generate-register-options",
  "/api/auth/passkey/generate-authenticate-options",
  "/api/auth/passkey/verify-registration",
  "/api/auth/passkey/verify-authentication",
]);

const LOCALHOST_ONLY: PasskeyHosts = {
  allows: isLocalhostName,
  refusal: () => "Passkeys work on this organization's own address, not on an IP address.",
};

/**
 * Mounts Better Auth under /api/auth. This is the only place the origin and address headers are
 * written: any copy the client sent is removed first, so sign-in strength is decided by the listener
 * the request arrived on (reaching.md §1) and never by something the caller says about itself.
 */
export function mountAuth(
  app: Hono<AppEnv>,
  auth: TurnpanelAuth,
  passkeys: PasskeyHosts = LOCALHOST_ONLY,
): void {
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    const { origin, ip } = c.get("origin");
    // Server-only endpoints (turnpanel-session.ts) are never routed by Better Auth; this keeps it so if that changes.
    if (new URL(c.req.url).pathname.startsWith("/api/auth/turnpanel/")) {
      return c.json({ code: "not_found", message: "Not found." }, 404);
    }
    if (origin === "internal") {
      return c.json({ code: "not_found", message: "Sign-in isn't available from inside a space." }, 404);
    }
    // A passkey belongs to the host the browser is on, so a passkey request is only taken on a host that can hold
    // one, and a ceremony's Origin must be that same host: Better Auth then takes both from the request itself.
    const url = new URL(c.req.url);
    if (RELYING_PARTY_PATHS.has(url.pathname)) {
      const claimed = c.req.header("origin");
      let originHost: string | undefined;
      try {
        originHost = claimed ? new URL(claimed).hostname : undefined;
      } catch {
        originHost = undefined;
      }
      const isPost = c.req.method === "POST";
      if (!passkeys.allows(url.hostname) || (isPost && originHost !== url.hostname)) {
        return c.json({ code: "PASSKEY_ADDRESS_NOT_ALLOWED", message: passkeys.refusal() }, 400);
      }
    }
    const headers = new Headers(c.req.raw.headers);
    headers.delete(ORIGIN_HEADER);
    headers.delete(IP_HEADER);
    headers.set(ORIGIN_HEADER, origin);
    if (ip) headers.set(IP_HEADER, ip);
    const raw = c.req.raw;
    const hasBody = raw.method !== "GET" && raw.method !== "HEAD";
    const request = new Request(raw.url, {
      method: raw.method,
      headers,
      ...(hasBody ? { body: raw.body, duplex: "half" } : {}),
    } as RequestInit);
    return auth.handler(request);
  });
}
