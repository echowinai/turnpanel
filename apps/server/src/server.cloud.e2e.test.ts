import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "./server.js";
import { FakeHarness } from "./testing/fake-harness.js";
import { hostCommand } from "./testing/host-command.js";

// A server set up the way TurnPanel Cloud's fleet agent sets one up (cloud-protocol.md sections 2 and 3): its
// config file manages the account token, no direct listener, and the owner made from the shell, linked to their
// TurnPanel account. Everything is general settings any server could use.

let server: RunningServer;
let dataDir: string;
let socket: string;
let port: number;

/** A port nothing listens on yet, to check the server didn't take it. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const p = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return p;
}

/** A GET on the proxy listener's Unix socket, as the tunnel or a web server in front would send it. */
function viaProxy(path: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: socket, path, headers: { host: "studio.example.org", "x-forwarded-proto": "https" } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          text += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe.skipIf(process.platform === "win32")("a server provisioned from its configuration", () => {
  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "tp-cloud-"));
    socket = join(dataDir, "proxy.sock");
    const tokenFile = join(dataDir, "account-token");
    writeFileSync(tokenFile, "acct-token-example-1\n", { mode: 0o600 });
    writeFileSync(
      join(dataDir, "turnpanel.toml"),
      [
        `account_device_token_file = "${tokenFile}"`,
        "direct_listener = false",
        `proxy_socket = "${socket}"`,
        'update_policy = "manual"',
      ].join("\n"),
    );
    port = await freePort();
    server = await startServer({
      config: loadServerConfig({
        env: { TURNPANEL_DATA_DIR: dataDir, TURNPANEL_CONFIG: join(dataDir, "turnpanel.toml") },
        platform: "linux",
        home: dataDir,
      }),
      secretKey: randomBytes(32),
      listen: `127.0.0.1:${port}`,
      adapters: () => new Map([["pi", new FakeHarness("pi")]]),
      cluster: { discovery: false },
      log: () => {},
    });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("has no direct listener, answers on the proxy listener, and hands out no setup link on the machine's address", async () => {
    const refused = await fetch(`http://127.0.0.1:${port}/api/v1/health`).then(
      () => false,
      () => true,
    );
    expect(refused).toBe(true);
    expect(await viaProxy("/api/v1/health")).toMatchObject({ status: 200, body: { ok: true } });
    expect(server.needsOwner()).toBe(true);
    expect(server.setupLink()).toBeNull();
  });

  it("reports status and the health checks as JSON over the admin socket", async () => {
    const status = await hostCommand(dataDir, "status", ["--json"]);
    expect(status.code, status.err).toBe(0);
    const body = JSON.parse(status.out) as { version: string; healthy: boolean; account: unknown };
    expect(typeof body.version).toBe("string");
    expect(typeof body.healthy).toBe("boolean");
    // The token file connects the account; this build has no add-on to read it through.
    expect(body.account).toEqual({ connected: true });
    const human = await hostCommand(dataDir, "status");
    expect(human.out).toContain("direct_listener is off");
    const doctor = await hostCommand(dataDir, "doctor", ["--json"]);
    expect(doctor.code, doctor.err).toBe(0);
    const checks = (JSON.parse(doctor.out) as { checks: { id: string; status: string }[] }).checks;
    expect(checks.length).toBeGreaterThan(0);
    for (const c of checks) expect(c).toMatchObject({ id: expect.any(String), status: expect.any(String) });
  });

  it("makes the owner linked to their TurnPanel account, with no password, and names the organization", async () => {
    const made = await hostCommand(dataDir, "setup", [
      "--owner-turnpanel=tpu_robin_1",
      "--email=Robin@example.org",
      "--name=Robin Okafor",
      "--organization=Northwind Studio",
    ]);
    expect(made.code, made.err).toBe(0);
    expect(made.out).toContain("linked to their TurnPanel account");
    const owner = server.cluster.get<{ user_id: string; email: string }>(
      `select p.user_id, u.email from people p join "user" u on u.id = p.user_id where p.role = 'owner'`,
    );
    expect(owner?.email).toBe("robin@example.org");
    expect(
      server.cluster.get<{ subject: string }>(
        "select subject from identities where user_id = ? and provider = 'turnpanel'",
        [owner?.user_id ?? ""],
      )?.subject,
    ).toBe("tpu_robin_1");
    expect(
      server.cluster.get(`select 1 as x from "account" where "userId" = ? and "providerId" = 'credential'`, [
        owner?.user_id ?? "",
      ]),
    ).toBeUndefined();
    expect(server.cluster.get<{ name: string }>("select name from workspace")?.name).toBe("Northwind Studio");
    // The wizard leaves out the owner page for an owner made this way (screens.md section 3.2).
    expect(await viaProxy("/api/v1/setup")).toMatchObject({
      body: { needsOwner: false, ownerMadeElsewhere: true },
    });

    const again = await hostCommand(dataDir, "setup", [
      "--owner-turnpanel=tpu_robin_1",
      "--email=robin@example.org",
      "--name=Robin Okafor",
    ]);
    expect(again.code).toBe(3);
    expect(again.err).toContain("already has an owner");
  });
});
