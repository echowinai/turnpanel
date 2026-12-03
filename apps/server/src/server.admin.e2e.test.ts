import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NodeKeyStore } from "./secrets/node-key-store.js";
import { SecretStore } from "./secrets/store.js";
import { type RunningServer, startServer } from "./server.js";
import { FakeHarness } from "./testing/fake-harness.js";
import { hostCommand } from "./testing/host-command.js";
import { ownProxyPort } from "./testing/proxy-env.js";

// The host commands, run over the admin socket against a real server, as `turnpanel` runs them.

const sam = { name: "Sam Rivera", email: "sam@example.org", password: "lantern-orchard-91-kettle" };

/** A key store in memory, so the test can see the key rotation ends with. */
function memoryKeyStore(): { store: NodeKeyStore; promoted: () => Buffer | undefined } {
  let next: Buffer | undefined;
  let current: Buffer | undefined;
  return {
    promoted: () => current,
    store: {
      pending: async () => next,
      stage: async (k) => {
        next = k;
      },
      promote: async (k) => {
        current = k;
        next = undefined;
      },
      clearPending: async () => {
        next = undefined;
      },
    },
  };
}

let server: RunningServer;
let dataDir: string;
let cookie = "";
const nodeKey = randomBytes(32);
const keys = memoryKeyStore();

async function api(path: string, body?: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: server.url, cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

describe.skipIf(process.platform === "win32")("host commands over the admin socket", () => {
  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "tp-admin-"));
    server = await startServer({
      config: loadServerConfig({
        env: { TURNPANEL_DATA_DIR: dataDir, ...ownProxyPort },
        platform: "darwin",
        home: dataDir,
      }),
      secretKey: nodeKey,
      keyStore: keys.store,
      listen: "127.0.0.1:0",
      adapters: () => new Map([["pi", new FakeHarness("pi")]]),
      cluster: { discovery: false },
      log: () => {},
    });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("prints a setup link while there is no owner, and says so once there is one", async () => {
    const before = await hostCommand(dataDir, "setup-link");
    expect(before.code).toBe(0);
    expect(before.out).toMatch(/\/setup\?token=/);
    expect((await api("/api/v1/setup", sam)).status).toBe(200);
    const res = await api("/api/auth/sign-in/email", { email: sam.email, password: sam.password });
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const after = await hostCommand(dataDir, "setup-link");
    expect(after.out).toContain("already has an owner");
  });

  it("lists people and prints a password link for one of them", async () => {
    const list = await hostCommand(dataDir, "users list");
    expect(list.out).toContain("sam@example.org");
    expect(list.out).toContain("owner");
    const reset = await hostCommand(dataDir, "users reset", ["sam@example.org"]);
    expect(reset.code, reset.err).toBe(0);
    expect(reset.out).toMatch(/\/password-link\?token=/);
    const unknown = await hostCommand(dataDir, "users reset", ["nobody@example.org"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("users list");
  });

  it("reports status, the health checks and the audit log's state", async () => {
    const status = await hostCommand(dataDir, "status");
    expect(status.out).toContain(server.nodeId);
    expect(status.out).toContain("Computer");
    expect(status.out).toContain("Cluster: 1 node");
    const doctor = await hostCommand(dataDir, "doctor");
    expect(doctor.out).toContain("Overall:");
    const verify = await hostCommand(dataDir, "audit verify");
    expect(verify.code).toBe(0);
    expect(verify.out).toContain("intact");
    const exported = await hostCommand(dataDir, "audit export", ["--format", "csv"]);
    expect(exported.code).toBe(0);
    expect(exported.out.split("\n")[0]).toContain("action");
  });

  it("builds a problem report and an encrypted backup, and points a data backup at the offline restore", async () => {
    const report = await hostCommand(dataDir, "report", ["The", "rail", "is", "empty"]);
    expect(report.code, report.err).toBe(0);
    const folder = /saved in (.+)\n/.exec(report.out)?.[1] as string;
    expect(existsSync(folder)).toBe(true);

    const out = join(dataDir, "backups", "one.tpbk");
    const backup = await hostCommand(dataDir, "backup create", ["--out", out]);
    expect(backup.code, backup.err).toBe(0);
    expect(statSync(out).size).toBeGreaterThan(100);
    const restore = await hostCommand(dataDir, "backup restore", [out]);
    expect(restore.code).toBe(1);
    expect(restore.err).toContain("turnpanel-server restore");
  });

  it("refuses to leave a cluster it is alone in, and answers a command the server doesn't have with an error", async () => {
    const leave = await hostCommand(dataDir, "cluster leave");
    expect(leave.out).toContain("nothing to leave");
    await expect(hostCommand(dataDir, "service install")).rejects.toThrow(/404/);
  });

  it("rotates the node key: the secrets open under the new key and the old key no longer does", async () => {
    const created = await api(`/api/v1/spaces/${server.superSpaceId}/tools/secrets.set`, {
      name: "WEATHER_TOKEN",
      owner: "space",
      value: "sunny-day-42",
      binding: { mode: "env", env: "WEATHER_TOKEN" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const db = server.spaces.get(server.superSpaceId).db;

    const rotated = await hostCommand(dataDir, "secrets rotate-key");
    expect(rotated.code, rotated.err).toBe(0);
    expect(rotated.out).toContain("1 space secrets");
    expect(rotated.out).toContain("Restart TurnPanel");
    const fresh = keys.promoted() as Buffer;
    expect(fresh.equals(nodeKey)).toBe(false);

    const id = created.body.id as string;
    expect(new SecretStore(server.superSpaceId, db, fresh).reveal(id)).toBe("sunny-day-42");
    expect(() => new SecretStore(server.superSpaceId, db, nodeKey).reveal(id)).toThrow();
    // The rotation is in the audit log.
    expect(server.audit.query({ action: "node.key_rotated" }).events).toHaveLength(1);
  });
});
