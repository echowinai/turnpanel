import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeHarness } from "./testing/fake-harness.js";
import { type OwnerServer, startOwnerServer } from "./testing/owner-server.js";

// `host_access = false` (config-and-air-gap.md section 1, space-runtime.md section 8), as TurnPanel Cloud sets it: a
// server whose Computer and local spaces nobody reaches, where new spaces run only in a sandbox. The local space is
// made while the host is open, then the same data is started again with it closed.

type ToolBody = { code?: string; message?: string; items?: { id: string; kind: string }[] };

describe.skipIf(process.platform === "win32")("a server whose deployment closes the host", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-host-closed-"));
  const secretKey = randomBytes(32);
  const adapters = () => new Map([["pi", new FakeHarness("pi")]]);
  let owner: OwnerServer;
  let computerId: string;
  let localId: string;

  beforeAll(async () => {
    const open = await startOwnerServer({ dataDir, secretKey, server: { adapters } });
    const made = await open.tool<{ id: string }>("spaces.create", {
      name: "Lab",
      runtime: "host",
      hostRisksAccepted: true,
    });
    expect(made.status).toBe(200);
    localId = made.body.id;
    computerId =
      open.server.cluster.get<{ id: string }>("select id from spaces where kind = 'super'")?.id ?? "";
    expect(computerId).not.toBe("");
    await open.server.stop();
    owner = await startOwnerServer({
      dataDir,
      secretKey,
      env: { TURNPANEL_HOST_ACCESS: "off" },
      server: { adapters },
      signIn: true,
    });
  }, 60_000);

  afterAll(async () => {
    await owner?.server.stop();
  });

  it("lists neither Computer nor a local space, even to the owner", async () => {
    const list = await owner.tool<ToolBody>("spaces.list");
    expect(list.status).toBe(200);
    const ids = (list.body.items ?? []).map((s) => s.id);
    expect(ids).not.toContain(computerId);
    expect(ids).not.toContain(localId);
  });

  it("answers as if they didn't exist", async () => {
    for (const space of [computerId, localId]) {
      expect((await owner.tool("spaces.get", {}, space)).status).toBe(404);
      expect((await owner.tool("jobs.list", {}, space)).status).toBe(404);
    }
  });

  it("refuses to make a local space, confirmed or not", async () => {
    const res = await owner.tool<ToolBody>("spaces.create", {
      name: "Another",
      runtime: "host",
      hostRisksAccepted: true,
    });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/sandbox/);
  });

  it("says so on machine.get, and shares none of its folders", async () => {
    expect((await owner.tool<{ hostAccess?: boolean }>("machine.get")).body.hostAccess).toBe(false);
    expect((await owner.tool("host.folders.list", {})).status).toBe(403);
  });
});
