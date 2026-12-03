import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "./server.js";
import { FakeHarness } from "./testing/fake-harness.js";

// TurnPanel Personal has no accounts (editions.md section 0, decided 2026-10-30): on this computer it opens with no
// sign-in, and from anywhere else the only way in is Sign in with TurnPanel.

let server: RunningServer;
let dataDir: string;

const tunnelHost = "studio.tunnel.example.org";
const customHost = "studio.example.org";

type Answer = { status: number; body: Record<string, unknown> | null; cookie: string };

/** On the direct listener from loopback: this computer itself. */
async function here(path: string, body?: unknown, cookie = ""): Promise<Answer> {
  const res = await fetch(`${server.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: server.url, ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    cookie: res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  };
}

/** On the proxy listener, which is always "from outside" (reaching.md section 1): another device. */
function elsewhere(path: string, body?: unknown, publicHost = tunnelHost): Promise<Answer> {
  const host = new URL(server.url).host;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: join(dataDir, "node", "proxy.sock"),
        path,
        method: body === undefined ? "GET" : "POST",
        headers: {
          host,
          origin: `http://${host}`,
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.40",
          "x-forwarded-host": publicHost,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
            cookie: (res.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; "),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe.skipIf(process.platform === "win32")("TurnPanel Personal without accounts", () => {
  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "tp-personal-"));
    const secretKey = randomBytes(32);
    const start = () =>
      startServer({
        config: loadServerConfig({
          env: { TURNPANEL_DATA_DIR: dataDir, TURNPANEL_VARIANT: "personal" },
          platform: "darwin",
          home: dataDir,
        }),
        secretKey,
        listen: "127.0.0.1:0",
        adapters: () => new Map([["pi", new FakeHarness("pi")]]),
        cluster: { discovery: false },
        log: () => {},
      });
    server = await start();
    await server.stop();

    const db = new DatabaseSync(join(dataDir, "cluster.db"));
    try {
      db.prepare(
        "update workspace set settings = json_set(settings, '$.config', json(?), '$.tunnel', json(?))",
      ).run(
        JSON.stringify({ https_mode: "acme", public_url: `https://${customHost}` }),
        JSON.stringify({ enabled: true, hostname: tunnelHost, domains: [customHost] }),
      );
    } finally {
      db.close();
    }
    server = await start();
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("opens on this computer with no sign-in, as the same one person every time", async () => {
    const first = await here("/api/v1/personal/session", {});
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.cookie).toContain("session_token");
    const me = await here("/api/auth/get-session", undefined, first.cookie);
    expect(me.body).toMatchObject({ user: { email: "you@personal.invalid" } });
    const again = await here("/api/v1/personal/session", {});
    expect(again.body?.personId).toBe(first.body?.personId);
    // Owner tools work with that session.
    const people = await here("/api/v1/tools/people.list", {}, first.cookie);
    expect(people.status, JSON.stringify(people.body)).toBe(200);
    expect(people.body).toMatchObject({ items: [{ id: first.body?.personId, email: null }] });
    for (const [tool, input] of [
      ["people.me", {}],
      ["people.get", { personId: first.body?.personId }],
      ["people.updateProfile", { name: "Sam Rivera" }],
    ] as const) {
      const result = await here(`/api/v1/tools/${tool}`, input, first.cookie);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(JSON.stringify(result.body)).not.toContain("personal.invalid");
      expect(tool === "people.me" ? result.body?.person : result.body).toMatchObject({ email: null });
    }
    for (const tool of ["people.myProfile", "people.inSpace"]) {
      const result = await here(`/api/v1/spaces/${server.superSpaceId}/tools/${tool}`, {}, first.cookie);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(JSON.stringify(result.body)).not.toContain("personal.invalid");
    }
  });

  it("boots over HTTP with old HTTPS settings and only accepts the assigned tunnel address", async () => {
    expect(server.url).toMatch(/^http:/);
    expect((await here("/api/v1/health")).status).toBe(200);
    expect((await elsewhere("/api/v1/health")).status).toBe(200);
    expect((await elsewhere("/api/v1/health", undefined, customHost)).status).toBe(421);

    const { cookie } = await here("/api/v1/personal/session", {});
    expect((await here("/api/v1/tools/settings.get", {}, cookie)).body).toMatchObject({
      publicUrl: null,
      https: { mode: "off", domain: null },
    });
    expect((await here("/api/v1/tools/reaching.address", {}, cookie)).body).toMatchObject({
      url: `https://${tunnelHost}`,
      options: [{ url: `https://${tunnelHost}`, source: "tunnel" }],
    });
    const https = await here(
      "/api/v1/tools/settings.set",
      { https: { mode: "acme", domain: customHost } },
      cookie,
    );
    expect(https.status).toBe(409);
    const alias = await here("/api/v1/tools/tunnel.domains.add", { hostname: customHost }, cookie);
    expect(alias.status).toBe(409);
  });

  it("refuses the same from another device, and says how to get in from there", async () => {
    const r = await elsewhere("/api/v1/personal/session", {});
    expect(r.status).toBe(403);
    expect(String(r.body?.message)).toContain("sign in with TurnPanel");
    expect(r.cookie).toBe("");
  });

  it("has no passwords, no account setup and no invitations", async () => {
    const password = await elsewhere("/api/auth/sign-in/email", {
      email: "you@personal.invalid",
      password: "x".repeat(16),
    });
    expect(password.status).toBe(403);
    expect(String(password.body?.message)).toContain("no passwords");
    const setup = await here("/api/v1/setup", {
      name: "Sam Rivera",
      email: "sam@example.org",
      password: "lantern-orchard-91-kettle",
    });
    expect(setup.status).toBe(403);
    const { cookie } = await here("/api/v1/personal/session", {});
    const invite = await here(
      "/api/v1/tools/people.invite",
      { email: "lee@example.org", role: "member" },
      cookie,
    );
    expect(invite.status).toBe(403);
    expect(String(invite.body?.message)).toContain("TurnPanel Server");
  });

  it("tells the sign-in page what it may offer, here and elsewhere", async () => {
    expect((await here("/api/sign-in/methods")).body).toEqual({
      organization: null,
      titleBarColour: "default",
      logoUrl: null,
      turnpanel: false,
      personal: true,
      here: true,
      password: false,
      passkey: false,
      passwordReset: false,
      methods: ["password", "code", "passkey", "turnpanel"],
    });
    // No account is connected, so not even Sign in with TurnPanel is offered from another device yet.
    expect((await elsewhere("/api/sign-in/methods")).body).toEqual({
      organization: null,
      titleBarColour: "default",
      logoUrl: null,
      turnpanel: false,
      personal: true,
      here: false,
      password: false,
      passkey: false,
      passwordReset: false,
      methods: ["password", "code", "passkey", "turnpanel"],
    });
  });

  it("lets its one person name the instance and give it a logo, as an organization can", async () => {
    const { cookie } = await here("/api/v1/personal/session", {});
    const named = await here("/api/v1/tools/settings.set", { name: "Sam's Studio" }, cookie);
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 1),
    ]);
    const logo = await here(
      "/api/v1/tools/settings.setLogo",
      { image: `data:image/png;base64,${png.toString("base64")}` },
      cookie,
    );
    expect(logo.status, JSON.stringify(logo.body)).toBe(200);
    const logoUrl = String(logo.body?.logoUrl);
    expect(logoUrl).toMatch(/^\/api\/sign-in\/logo\?v=\d+$/);

    expect((await here("/api/sign-in/methods")).body).toMatchObject({
      organization: "Sam's Studio",
      logoUrl,
      personal: true,
    });
    const served = await fetch(`${server.url}${logoUrl}`);
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer()).equals(png)).toBe(true);
    const manifest = (await (await fetch(`${server.url}/manifest.webmanifest`)).json()) as { name: string };
    expect(manifest.name).toContain("Sam's Studio");
  });
});
