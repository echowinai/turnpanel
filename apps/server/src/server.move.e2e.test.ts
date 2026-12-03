import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { moveTools } from "@turnpanel/api";
import { loadServerConfig, SETTINGS } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NodeResticSpawner } from "./backups/restic.js";
import { applyStagedRestore } from "./backups/setup-restore.js";
import { authHeader, authKey, decodeCode } from "./move/code.js";
import { MoveTarget } from "./move/target.js";
import { type RunningServer, startServer } from "./server.js";
import { Database, MEMORY_PATH } from "./storage/database.js";
import { OWNER, type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";
import { ownProxyPort } from "./testing/proxy-env.js";

/**
 * Moving an organization between two real servers on this machine (migration.md section 13): the real restic, the
 * `direct` transport over HTTP, the target restarted into the moved organization. Skipped without restic (run
 * `node scripts/bundle-restic.mjs --out restic-bundle --platforms <this machine>`) or without sqlite-vec.
 */

vi.setConfig({ testTimeout: 120_000 });

const binary = SETTINGS.resticBinary.default({
  platform: process.platform,
  inDocker: false,
  home: tmpdir(),
}) as string;
const resticWorks = (() => {
  const r = spawnSync(binary, ["version"], { encoding: "utf8" });
  return r.status === 0 && r.stdout.startsWith("restic ") && !r.stdout.startsWith("restic 0.19.1\n");
})();
const vecLoads = (() => {
  try {
    Database.open(MEMORY_PATH, { kind: "space" }).close();
    return true;
  } catch {
    return false;
  }
})();
if (!resticWorks) console.warn(`Skipping the move end to end: no real restic at ${binary}.`);
/**
 * A bucket for the `s3` move (MinIO in CI): `<tmpdir>/turnpanel-test-s3.json`, `{ endpoint, bucket, accessKeyId,
 * secretAccessKey }`. Without it that test is skipped.
 */
const s3 = (() => {
  const file = join(tmpdir(), "turnpanel-test-s3.json");
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as {
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
})();

const restic = new NodeResticSpawner({ binary });
const sourceKey = randomBytes(32);
const targetKey = randomBytes(32);
let source: OwnerServer;
let target: RunningServer;
let targetDir = "";
let restarted = false;
let space = "";
let apiKey = "";
let code = "";
let moveId = "";
let orgName = "";

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

async function ok<T>(name: string, input: unknown = {}): Promise<T> {
  const r = await source.tool<T & { message?: string }>(name, input);
  expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
}

/** A server on its own data folder, as another machine; `restart` stands in for the service starting it again. */
function startAt(
  dir: string,
  key: Buffer,
  restart: () => void,
  health?: () => Promise<{ healthy: boolean; checks: { id: string; status: string }[]; spaces: [] }>,
): Promise<RunningServer> {
  return startServer({
    config: loadServerConfig({
      env: { TURNPANEL_DATA_DIR: dir, ...ownProxyPort },
      platform: "darwin",
      home: dir,
    }),
    secretKey: key,
    listen: "127.0.0.1:0",
    log: () => {},
    backups: { restic, restart },
    // A gate made to fail fails at once rather than after the 2 minutes a real target gets to settle.
    ...(health ? { move: { health, gateSettleMs: 0 } } : {}),
  });
}

const startTarget = () =>
  startAt(targetDir, targetKey, () => {
    restarted = true;
  });

/** Pairs a fresh server with a new move, confirms it, and seeds it: the move is `ready_to_switch`. */
async function pairAndSeed(other: RunningServer, input: Record<string, unknown>): Promise<string> {
  const started = await ok<{ move: moveTools.Move; code: string }>("move.start", input);
  const opened = await fetch(`${other.url}/api/v1/setup/move/open`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: started.code }),
  });
  expect(opened.status, await opened.clone().text()).toBe(200);
  const { checkPhrase } = (await opened.json()) as moveTools.SetupMoveOpened;
  await ok("move.confirm", { moveId: started.move.id, checkPhrase });
  await source.server.move.source.tick();
  await other.move.target.poll();
  expect(source.server.move.source.store.require(started.move.id).state).toBe("ready_to_switch");
  return started.move.id;
}

const sourceMove = () => source.server.move.source.store.require(moveId);

describe.skipIf(!resticWorks || !vecLoads)("moving an organization between two servers", () => {
  beforeAll(async () => {
    source = await startOwnerServer({ secretKey: sourceKey, server: { backups: { restic } } });
    const made = await ok<{ id: string }>("spaces.create", {
      name: "Harbour",
      runtime: "host",
      hostRisksAccepted: true,
    });
    space = made.id;
    put(join(source.dataDir, "spaces", space, "folder", "notes.md"), "# Tides\nhigh at six\n");
    apiKey = (
      await ok<{ value: string }>("keys.create", { name: "Harbour script", scope: "read", spaceIds: [space] })
    ).value;
    targetDir = mkdtempSync(join(tmpdir(), "tp-move-target-"));
    target = await startTarget();
  });

  afterAll(async () => {
    await source?.server.stop();
    await target?.stop();
  });

  it("starts a move on the source and pairs the target with the code", async () => {
    const started = await ok<{ move: moveTools.Move; code: string }>("move.start", {
      transport: "direct",
      undoHours: 2,
    });
    code = started.code;
    moveId = started.move.id;
    expect(code.startsWith("tpmove1.")).toBe(true);
    const opened = await fetch(`${target.url}/api/v1/setup/move/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const body = (await opened.json()) as moveTools.SetupMoveOpened;
    expect(opened.status, JSON.stringify(body)).toBe(200);
    expect(body.organization.id).toBe(source.server.workspaceId);
    orgName = body.organization.name;
    expect(body.checkPhrase.split(" ")).toHaveLength(6);
    expect(sourceMove().paired_at).not.toBeNull();
  });

  it("refuses a second machine with the same code, and a replayed request", async () => {
    const other = new MoveTarget({
      dataDir: mkdtempSync(join(tmpdir(), "tp-move-other-")),
      version: "99.0.0",
      fresh: () => true,
      nodeSecretKey: () => randomBytes(32),
      restic: () => {
        throw new Error("not used");
      },
      sandbox: () => ({ containers: false, vms: false }),
      restart: () => {},
    });
    await expect(other.open(code)).rejects.toMatchObject({ details: { reason: "already_paired" } });

    const p = decodeCode(code);
    const path = "/api/v1/move/state";
    const auth = authHeader(authKey(p.secret, p.moveId), p.moveId, { method: "GET", path, body: "" });
    const first = await fetch(`${source.server.url}${path}`, { headers: { authorization: auth } });
    // Without the target's own signature the source refuses even a fresh request; a replay is refused regardless.
    expect(first.status).toBe(401);
    const again = await fetch(`${source.server.url}${path}`, { headers: { authorization: auth } });
    expect(again.status).toBe(401);
  });

  it("starts copying only once the owner confirms the check phrase", async () => {
    const wrong = await source.tool("move.confirm", {
      moveId,
      checkPhrase: "abandon ability able about above absent",
    });
    expect(wrong.status).toBe(400);
    const status = (await (
      await fetch(`${target.url}/api/v1/setup/move`)
    ).json()) as moveTools.SetupMoveStatus;
    expect(status.state).toBe("waiting_confirmation");
    const phrase = status.checkPhrase as string;
    const confirmed = await ok<{ move: moveTools.Move }>("move.confirm", {
      moveId,
      checkPhrase: phrase.toUpperCase(),
    });
    expect(confirmed.move.state).toBe("seeding");
  });

  it("seeds, then catches up with a change made meanwhile", async () => {
    await source.server.move.source.tick();
    expect(source.server.move.source.store.snapshots(sourceMove())).toHaveLength(1);
    await target.move.target.poll();
    expect(sourceMove().state).toBe("ready_to_switch");
    const staged = join(targetDir, ".move-staging", "snap", "spaces", space, "folder", "notes.md");
    expect(readFileSync(staged, "utf8")).toContain("high at six");

    put(join(source.dataDir, "spaces", space, "folder", "notes.md"), "# Tides\nhigh at seven\n");
    await source.server.move.source.takeSnapshot(moveId, "catchup");
    await target.move.target.poll();
    expect(readFileSync(staged, "utf8")).toContain("high at seven");
  });

  it("switches: the source goes quiet, the target restarts as the same organization", async () => {
    await ok("move.switch", { moveId, at: "now" });
    await waitFor(() => Boolean(sourceMove().final_snapshot), 60_000, "the final snapshot");
    expect((await source.api(`/api/v1/tools/spaces.list`, {})).status).toBe(503);
    await target.move.target.poll();
    expect(restarted).toBe(true);

    await target.stop();
    expect(applyStagedRestore(targetDir)).toBeDefined();
    target = await startTarget();
    await waitFor(() => sourceMove().state === "switched", 30_000, "the source to see the target started");
    expect(sourceMove().downtime_seconds).not.toBeNull();

    // The same node, organization, files, API key and session.
    expect(target.nodeId).toBe(source.server.nodeId);
    expect(target.workspaceId).toBe(source.server.workspaceId);
    expect(readFileSync(join(targetDir, "spaces", space, "folder", "notes.md"), "utf8")).toContain(
      "high at seven",
    );
    const byKey = await fetch(`${target.url}/api/v1/tools/spaces.list`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(byKey.status).toBe(200);
    // Sessions are signed with a key each machine keeps to itself, so people sign in once more, with the same
    // password (migration.md section 5.3).
    const bySession = await fetch(`${target.url}/api/v1/tools/spaces.list`, {
      method: "POST",
      headers: { cookie: source.cookie(), origin: target.url, "content-type": "application/json" },
      body: "{}",
    });
    expect(bySession.status).toBe(401);
    const signIn = await fetch(`${target.url}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: target.url },
      body: JSON.stringify({ email: OWNER.email, password: OWNER.password }),
    });
    expect(signIn.status).toBe(200);
    expect(existsSync(join(targetDir, ".move-target.json"))).toBe(true);

    // The source shows where it went.
    const gone = await source.api("/api/v1/tools/spaces.list", {});
    expect(gone.status).toBe(410);
  });

  it("undoes the move: the target stops, the source is the organization again", async () => {
    const undone = await ok<{ move: moveTools.Move }>("move.undo", { moveId });
    expect(undone.move.state).toBe("switched");
    await target.move.target.poll();
    await waitFor(() => sourceMove().state === "rolled_back", 30_000, "the undo");
    expect((await source.api("/api/v1/tools/spaces.list", {})).status).toBe(200);
    expect(
      (
        await fetch(`${target.url}/api/v1/tools/spaces.list`, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(410);
  });

  it("rolls the switch back when the target fails its health gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-move-unhealthy-"));
    const key = randomBytes(32);
    let asked = false;
    const sick = async () => ({
      healthy: false,
      checks: [{ id: "fixture.disk", status: "critical" }],
      spaces: [] as [],
    });
    let other = await startAt(dir, key, () => {
      asked = true;
    });
    const id = await pairAndSeed(other, { transport: "direct" });
    await ok("move.switch", { moveId: id, at: "now" });
    const row = () => source.server.move.source.store.require(id);
    await waitFor(() => Boolean(row().final_snapshot), 60_000, "the final snapshot");
    await other.move.target.poll();
    expect(asked).toBe(true);
    await other.stop();
    expect(applyStagedRestore(dir)).toBeDefined();
    other = await startAt(dir, key, () => {}, sick);
    await waitFor(() => row().state === "rolled_back", 30_000, "the rollback");
    expect(row().error_message).toMatch(/fixture\.disk/);
    expect((await source.api("/api/v1/tools/spaces.list", {})).status).toBe(200);
    expect(
      (
        await fetch(`${other.url}/api/v1/tools/spaces.list`, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(410);
    await other.stop();
  });

  it.skipIf(!s3)("seeds through a bucket, with a key slot of its own that cancelling removes", async () => {
    const bucket = s3 as NonNullable<typeof s3>;
    const added = await ok<{ target: { id: string } }>("backups.targets.add", {
      name: "Harbour bucket",
      endpoint: bucket.endpoint,
      bucket: bucket.bucket,
      prefix: `move-${Date.now()}`,
      pathStyle: true,
      accessKeyId: bucket.accessKeyId,
      secretAccessKey: bucket.secretAccessKey,
    });
    const dir = mkdtempSync(join(tmpdir(), "tp-move-s3-"));
    const other = await startAt(dir, randomBytes(32), () => {});
    const id = await pairAndSeed(other, { transport: "s3", targetId: added.target.id });
    expect(source.server.move.source.store.require(id).s3_key_id).toBeTruthy();
    const staged = join(dir, ".move-staging", "snap", "spaces", space, "folder", "notes.md");
    expect(readFileSync(staged, "utf8")).toContain("high at");
    const cancelled = await ok<{ move: moveTools.Move }>("move.cancel", { moveId: id });
    expect(cancelled.move.state).toBe("cancelled");
    await other.stop();
  });

  it("moves by file: the source writes it and goes moved, a fresh machine takes it from the upload", async () => {
    const started = await ok<{ move: moveTools.Move; code: string }>("move.start", { transport: "file" });
    const fileMove = started.move.id;
    const out = join(mkdtempSync(join(tmpdir(), "tp-move-file-")), "harbour.tpmove");
    const exported = await source.server.move.source.exportFile(fileMove, out, null);
    expect(exported.bytes).toBeGreaterThan(0);
    expect((await source.api("/api/v1/tools/spaces.list", {})).status).toBe(410);

    const thirdDir = mkdtempSync(join(tmpdir(), "tp-move-third-"));
    const thirdKey = randomBytes(32);
    let thirdRestarted = false;
    const startThird = () =>
      startServer({
        config: loadServerConfig({
          env: { TURNPANEL_DATA_DIR: thirdDir, ...ownProxyPort },
          platform: "darwin",
          home: thirdDir,
        }),
        secretKey: thirdKey,
        listen: "127.0.0.1:0",
        log: () => {},
        backups: {
          restic,
          restart: () => {
            thirdRestarted = true;
          },
        },
      });
    let third = await startThird();
    const upload = await fetch(
      `${third.url}/api/v1/setup/move/open-file?code=${encodeURIComponent(started.code)}`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: readFileSync(out),
      },
    );
    expect(upload.status, await upload.clone().text()).toBe(200);
    expect(thirdRestarted).toBe(false);
    expect(third.move.target.status().state).toBe("waiting_confirmation");
    const imported = await fetch(`${third.url}/api/v1/setup/move/import-file`, { method: "POST" });
    expect(imported.status, await imported.clone().text()).toBe(200);
    expect(thirdRestarted).toBe(true);
    await third.stop();
    expect(applyStagedRestore(thirdDir)).toBeDefined();
    third = await startThird();
    expect(third.workspaceId).toBe(source.server.workspaceId);
    expect(readFileSync(join(thirdDir, "spaces", space, "folder", "notes.md"), "utf8")).toContain(
      "high at seven",
    );
    await third.stop();

    // Finishing: the move's repository goes, and cleanup deletes the old organization at the next start.
    const finished = await ok<{ move: moveTools.Move }>("move.finish", { moveId: fileMove });
    expect(finished.move.state).toBe("finished");
    expect(existsSync(join(source.dataDir, "move", fileMove))).toBe(false);
    const refused = await source.tool("move.cleanup", { moveId: fileMove, confirmName: "Not the name" });
    expect(refused.status).toBe(400);
    const cleaned = await ok<{ removedBytes: number }>("move.cleanup", {
      moveId: fileMove,
      confirmName: orgName,
    });
    expect(cleaned.removedBytes).toBeGreaterThan(0);
    expect(readFileSync(join(source.dataDir, ".move-cleanup"), "utf8")).toBe(fileMove);
  });
  // The Cloud identity shape is passwordless and belongs to the source organization.
  // This exercises the real encrypted archive and Personal session without calling an account service.
  it("imports a passwordless Cloud-style owner and files into configured empty Personal", async () => {
    const { randomBytes } = await import("node:crypto");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { loadServerConfig } = await import("@turnpanel/config");
    const { startServer } = await import("./server.js");
    const { Database } = await import("./storage/database.js");
    const { NodeResticSpawner } = await import("./backups/restic.js");
    const { applyStagedRestore } = await import("./backups/setup-restore.js");
    const { ownProxyPort } = await import("./testing/proxy-env.js");
    const restic = new NodeResticSpawner({ binary: binary });
    const source = await startOwnerServer({ server: { backups: { restic } } });
    const dir = mkdtempSync(join(tmpdir(), "tp-cloud-personal-"));
    const key = randomBytes(32);
    let restarted = false;
    const startTarget = () =>
      startServer({
        config: loadServerConfig({
          env: { TURNPANEL_DATA_DIR: dir, TURNPANEL_VARIANT: "personal", ...ownProxyPort },
          platform: "darwin",
          home: dir,
        }),
        secretKey: key,
        listen: "127.0.0.1:0",
        log: () => {},
        backups: {
          restic,
          restart: () => {
            restarted = true;
          },
        },
        move: { health: async () => ({ healthy: true, checks: [], spaces: [] }), gateSettleMs: 0 },
      });
    let target = await startTarget();
    try {
      const db = Database.open(join(source.dataDir, "cluster.db"), { kind: "cluster" });
      const owner = db.get<{ user_id: string }>("select user_id from people where role = 'owner'")?.user_id;
      db.run("delete from account where \"providerId\" = 'credential'");
      db.run(
        "insert into identities (user_id, provider, subject) values (?, 'turnpanel', 'fictional-cloud-account')",
        [owner ?? ""],
      );
      db.close();
      const folder = join(source.dataDir, "super", source.server.nodeId, "work");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "kept.txt"), "Cloud work stays with its owner");
      const started = await source.tool<{ move: { id: string }; code: string }>("move.start", {
        transport: "file",
      });
      expect(started.status).toBe(200);
      const out = join(dir, "source.tpmove");
      await source.server.move.source.exportFile(started.body.move.id, out, null);
      const session = await fetch(`${target.url}/api/v1/personal/session`, { method: "POST" });
      const cookie = (session.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const postFile = async (code: string, body: Buffer) =>
        fetch(`${target.url}/api/v1/setup/move/open-file`, {
          method: "POST",
          headers: { cookie, "x-turnpanel-move-code": code },
          body,
        });
      expect((await postFile("", readFileSync(out))).status).toBe(400);
      expect((await postFile("wrong", readFileSync(out))).status).toBe(400);
      expect((await postFile(started.body.code, Buffer.from("invalid file"))).status).toBe(400);
      const opened = await postFile(started.body.code, readFileSync(out));
      expect(opened.status, await opened.clone().text()).toBe(200);
      expect(restarted).toBe(false);
      expect(target.move.target.status()).toMatchObject({ state: "waiting_confirmation", transport: "file" });
      // The preview survives a process restart; the existing empty setup owner still authorizes the import.
      await target.stop();
      target = await startTarget();
      expect(target.move.target.status().state).toBe("waiting_confirmation");
      const again = await fetch(`${target.url}/api/v1/personal/session`, { method: "POST" });
      const nextCookie = (again.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const imported = await fetch(`${target.url}/api/v1/setup/move/import-file`, {
        method: "POST",
        headers: { cookie: nextCookie },
      });
      expect(imported.status, await imported.clone().text()).toBe(200);
      expect(restarted).toBe(true);
      await target.stop();
      expect(applyStagedRestore(dir)).toBeDefined();
      target = await startTarget();
      expect(target.workspaceId).toBe(source.server.workspaceId);
      const local = await fetch(`${target.url}/api/v1/personal/session`, { method: "POST" });
      expect(local.status).toBe(200);
      expect(await local.json()).toMatchObject({ personId: owner });
      expect(readFileSync(join(dir, "super", source.server.nodeId, "work", "kept.txt"), "utf8")).toContain(
        "Cloud work",
      );
    } finally {
      await target.stop();
      await source.server.stop();
    }
  }, 120_000);
});
