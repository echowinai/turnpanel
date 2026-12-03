import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../http/app.js";
import { Harness, SAM } from "./harness.js";
import { passkeyHosts } from "./passkey-hosts.js";
import { createOwner } from "./people.js";
import { mountAuth } from "./routes.js";

// The workspace's domain and a tunnel's address, both reached over HTTPS; the machine also answers on a LAN address.
const DOMAIN = "panel.example.org";
const TUNNEL = "kestrel-4821.tunnel.example.net";
const LAN = "192.168.1.20:7337";

let h: Harness;
let app: Hono<AppEnv>;
let tunnelUp: boolean;
let cookie: string;

beforeEach(async () => {
  tunnelUp = true;
  h = new Harness({
    hosts: () => [DOMAIN, ...(tunnelUp ? [TUNNEL] : []), LAN, "*.localhost", "*.localhost:*"],
  });
  await createOwner(h.ctx, SAM);
  app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("origin", { origin: "lan", ip: "192.168.1.9" });
    await next();
  });
  mountAuth(
    app,
    h.auth,
    passkeyHosts(() => ({
      origins: [`https://${DOMAIN}`, ...(tunnelUp ? [`https://${TUNNEL}`] : [])],
      example: `https://${DOMAIN}`,
    })),
  );
  cookie = Harness.cookieOf(await h.signIn(SAM.email, SAM.password));
});
afterEach(() => h.close());

const call = (host: string, path: string, extra: RequestInit & { origin?: string } = {}) => {
  const { origin, ...init } = extra;
  return app.request(`https://${host}/api/auth/passkey/${path}`, {
    ...init,
    headers: {
      cookie,
      "user-agent": "test-agent",
      ...(origin ? { origin } : {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
};

describe("passkeys follow the address they are made on", () => {
  it.each([
    ["the domain", DOMAIN, DOMAIN],
    ["the tunnel's address", TUNNEL, TUNNEL],
    ["a development name", "alpha.localhost:5000", "alpha.localhost"],
  ])("registration on %s names that host as the relying party", async (_n, host, rpId) => {
    const res = await call(host, "generate-register-options");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { rp: { id: string } }).rp.id).toBe(rpId);
  });

  it("signing in names the host too", async () => {
    const res = await call(TUNNEL, "generate-authenticate-options");
    expect(((await res.json()) as { rpId: string }).rpId).toBe(TUNNEL);
  });

  it("refuses an IP address, with the address that works", async () => {
    for (const host of [LAN, "203.0.113.9", "[::1]:7337"]) {
      const res = await call(host, "generate-register-options");
      expect(res.status, host).toBe(400);
      expect(await res.json()).toMatchObject({
        message: "Passkeys work on this organization's own address, such as https://panel.example.org.",
      });
    }
  });

  it("does not offer an IP address as the address that works", () => {
    const hosts = passkeyHosts(() => ({ origins: [], example: "http://192.168.1.20:7337" }));
    expect(hosts.refusal()).toMatch(/needs a domain name or the tunnel's address over HTTPS/);
    expect(hosts.allows("192.168.1.20")).toBe(false);
  });

  it("refuses a Host header that is not the organization's own", async () => {
    const res = await call("evil.example.com", "generate-authenticate-options");
    expect(res.status).toBe(400);
  });

  it("stops accepting the tunnel's address when the tunnel is gone", async () => {
    tunnelUp = false;
    expect((await call(TUNNEL, "generate-register-options")).status).toBe(400);
  });

  it("refuses a verification without an Origin, or with one from another host than the request's", async () => {
    const other = await call(DOMAIN, "verify-authentication", {
      method: "POST",
      origin: `https://${TUNNEL}`,
      body: JSON.stringify({ response: {} }),
    });
    expect(other.status).toBe(400);
    const none = await call(DOMAIN, "verify-authentication", {
      method: "POST",
      body: JSON.stringify({ response: {} }),
    });
    expect(none.status).toBe(400);
  });

  it("lists passkeys on any address", async () => {
    const res = await call(LAN, "list-user-passkeys");
    expect(res.status).toBe(200);
  });

  it("a session made through one address works through the other", async () => {
    const viaTunnel = await app.request(`https://${TUNNEL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "test-agent",
        origin: `https://${TUNNEL}`,
      },
      body: JSON.stringify({ email: SAM.email, password: SAM.password }),
    });
    expect(viaTunnel.status).toBe(200);
    const tunnelCookie = Harness.cookieOf(viaTunnel);
    for (const [host, c] of [
      [DOMAIN, tunnelCookie],
      [TUNNEL, cookie],
    ] as const) {
      const res = await app.request(`https://${host}/api/auth/get-session`, {
        headers: { cookie: c, "user-agent": "test-agent" },
      });
      expect(((await res.json()) as { user: { email: string } }).user.email).toBe(SAM.email);
    }
  });
});
