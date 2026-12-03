import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "./server.js";
import { FakeHarness } from "./testing/fake-harness.js";
import { hostCommand } from "./testing/host-command.js";

// Setting up and signing in to a server reached from outside, with no SMTP (identity.md sections 3 and 6): setup,
// `turnpanel setup` and `turnpanel signin-link` each end in a session of their own, and a password signs in too.

const sam = { name: "Sam Rivera", email: "sam@example.org", password: "lantern-orchard-91-kettle" };

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function start(): Promise<{ s: RunningServer; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-signin-link-"));
  server = await startServer({
    config: loadServerConfig({ env: { TURNPANEL_DATA_DIR: dataDir }, platform: "darwin", home: dataDir }),
    secretKey: randomBytes(32),
    listen: "127.0.0.1:0",
    adapters: () => new Map([["pi", new FakeHarness("pi")]]),
    cluster: { discovery: false },
    log: () => {},
  });
  return { s: server, dataDir };
}

/** A request on the proxy listener, which is always "from outside" (reaching.md section 1). */
function outside(
  dataDir: string,
  s: RunningServer,
  path: string,
  body?: unknown,
  cookie = "",
): Promise<{ status: number; body: { message?: string } | null; cookie: string }> {
  const host = new URL(s.url).host;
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
          ...(cookie ? { cookie } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const set = res.headers["set-cookie"] ?? [];
          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as { message?: string }) : null,
            cookie: set.map((c) => c.split(";")[0]).join("; "),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const tokenIn = (text: string) => /sign-in-link\?token=([^&\s]+)/.exec(text)?.[1] as string;

describe.skipIf(process.platform === "win32")("setting up and signing in from outside", () => {
  it("finishes the setup link's owner page signed in, and a password signs in from outside too", async () => {
    const { s, dataDir } = await start();
    const link = s.setupLink() as string;
    const setupToken = new URL(link).searchParams.get("token");
    const made = await outside(dataDir, s, "/api/v1/setup", { ...sam, setupToken });
    expect(made.status, made.body?.message).toBe(200);
    expect(made.cookie).toContain("session_token");
    expect((await outside(dataDir, s, "/api/auth/get-session", undefined, made.cookie)).body).toMatchObject({
      user: { email: sam.email },
    });
    const password = await outside(dataDir, s, "/api/auth/sign-in/email", {
      email: sam.email,
      password: sam.password,
    });
    // A password alone signs in from outside (identity.md section 3, decided 2026-10-30).
    expect(password.status, password.body?.message).toBe(200);
    expect(password.cookie).toContain("session_token");

    // Later, `turnpanel signin-link` on the server lets them back in, once.
    const printed = await hostCommand(dataDir, "signin-link", [sam.email]);
    expect(printed.code, printed.err).toBe(0);
    const token = tokenIn(printed.out);
    const used = await outside(dataDir, s, "/api/v1/sign-in-link", { token });
    expect(used.status, used.body?.message).toBe(200);
    expect((await outside(dataDir, s, "/api/auth/get-session", undefined, used.cookie)).body).toMatchObject({
      user: { email: sam.email },
    });
    const again = await outside(dataDir, s, "/api/v1/sign-in-link", { token });
    expect(again.status).toBe(403);
    expect(again.body?.message).toContain("isn't valid");

    const nobody = await hostCommand(dataDir, "signin-link", ["nobody@example.org"]);
    expect(nobody.code).toBe(1);
    expect(nobody.err).toContain("users list");
  }, 60_000);

  it("creates the owner with `turnpanel setup` and prints a link that signs them in and goes on to setup", async () => {
    const { s, dataDir } = await start();
    const done = await hostCommand(dataDir, "setup", [
      `--name=${sam.name}`,
      `--email=${sam.email}`,
      `--password=${sam.password}`,
    ]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toMatch(/\/sign-in-link\?token=[^&\s]+&next=\/setup/);
    const used = await outside(dataDir, s, "/api/v1/sign-in-link", { token: tokenIn(done.out) });
    expect(used.status, used.body?.message).toBe(200);
    expect((await outside(dataDir, s, "/api/auth/get-session", undefined, used.cookie)).body).toMatchObject({
      user: { email: sam.email },
    });
    // Once there is an owner, setup refuses to make another.
    const twice = await hostCommand(dataDir, "setup", [
      "--name=Lee Park",
      "--email=lee@example.org",
      `--password=${sam.password}`,
    ]);
    expect(twice.code).not.toBe(0);
    expect(twice.err).toContain("already has an owner");
  }, 60_000);
});
