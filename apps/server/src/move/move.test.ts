import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Database, MEMORY_PATH } from "../storage/database.js";
import {
  authHeader,
  authKey,
  checkAuth,
  checkPhrase,
  decodeCode,
  ed25519Pair,
  encodeCode,
  movePassword,
  newSecret,
  open,
  parseAuthHeader,
  samePhrase,
  seal,
  signEd25519,
  verifyEd25519,
  x25519Pair,
} from "./code.js";
import { restBackendResponse } from "./rest-backend.js";
import {
  applyMoveCleanup,
  CLEANUP_MARKER,
  compareVersions,
  MoveSource,
  type MoveSourceDeps,
  unusableFileOut,
} from "./source.js";

/** The move's pieces on their own (migration.md section 13); the whole move is server.move.e2e.test.ts. */

const payload = (over: Partial<Parameters<typeof encodeCode>[0]> = {}) => ({
  v: 1 as const,
  moveId: "mov_fixture",
  org: "Harbour Light Studio",
  source: ["https://harbour.example.org"],
  key: ed25519Pair().publicKey,
  secret: newSecret(),
  transports: ["direct" as const],
  exp: Date.now() + 60_000,
  ...over,
});

describe("the move code (section 3.1)", () => {
  it("round-trips, and refuses a changed or truncated code with plain words", () => {
    const p = payload();
    const code = encodeCode(p);
    expect(code.startsWith("tpmove1.")).toBe(true);
    expect(decodeCode(code).moveId).toBe("mov_fixture");
    expect(() => decodeCode(code.slice(0, -2))).toThrow(/isn't complete/);
    const parts = code.split(".");
    const tampered = JSON.parse(Buffer.from(parts[1] as string, "base64url").toString()) as { org: string };
    tampered.org = "Someone else";
    expect(() =>
      decodeCode(`${parts[0]}.${Buffer.from(JSON.stringify(tampered)).toString("base64url")}.${parts[2]}`),
    ).toThrow(/isn't complete/);
    expect(() => decodeCode(encodeCode(payload({ exp: Date.now() - 1 })))).toThrow(/expired/);
  });

  it("derives the same check phrase and password on both sides, different for another move", () => {
    const secret = newSecret();
    const phrase = checkPhrase(secret, "mov_a");
    expect(phrase.split(" ")).toHaveLength(6);
    expect(checkPhrase(secret, "mov_a")).toBe(phrase);
    expect(checkPhrase(secret, "mov_b")).not.toBe(phrase);
    expect(movePassword(secret, "mov_a")).not.toBe(movePassword(secret, "mov_b"));
    expect(samePhrase(phrase.toUpperCase().replace(/ /g, " - "), phrase)).toBe(true);
    expect(samePhrase("abandon ability able about above absent", phrase)).toBe(false);
  });
});

describe("signatures (section 3.2)", () => {
  it("signs a request with the auth key and refuses another body, another key and skewed clocks", () => {
    const key = authKey(newSecret(), "mov_a");
    const req = { method: "POST", path: "/api/v1/move/progress", body: '{"restoredSnapshot":"x"}' };
    const header = authHeader(key, "mov_a", req);
    const parsed = parseAuthHeader(header);
    if (!parsed) throw new Error("no header");
    expect(parsed.moveId).toBe("mov_a");
    expect(checkAuth(key, parsed, req)).toBe(true);
    expect(checkAuth(key, parsed, { ...req, body: "{}" })).toBe(false);
    expect(checkAuth(authKey(newSecret(), "mov_a"), parsed, req)).toBe(false);
    expect(checkAuth(key, parsed, req, Date.now() + 6 * 60 * 1000)).toBe(false);
    expect(parseAuthHeader("Bearer something")).toBeUndefined();
  });

  it("verifies Ed25519 answers and seals a bucket's keys to the target only", () => {
    const pair = ed25519Pair();
    const sig = signEd25519(pair.privateKey, "answer");
    expect(verifyEd25519(pair.publicKey, "answer", sig)).toBe(true);
    expect(verifyEd25519(pair.publicKey, "changed", sig)).toBe(false);
    expect(verifyEd25519(ed25519Pair().publicKey, "answer", sig)).toBe(false);
    const box = x25519Pair();
    const sealed = seal(box.publicKey, '{"accessKeyId":"AKIDFICTIONAL"}');
    expect(open(box.privateKey, sealed)).toContain("AKIDFICTIONAL");
    expect(() => open(x25519Pair().privateKey, sealed)).toThrow();
  });
});

describe("the read-only restic REST backend (section 4.1)", () => {
  const repo = mkdtempSync(join(tmpdir(), "tp-move-rest-"));
  const name = "a".repeat(64);
  mkdirSync(join(repo, "data", "aa"), { recursive: true });
  mkdirSync(join(repo, "snapshots"), { recursive: true });
  writeFileSync(join(repo, "config"), "config-bytes");
  writeFileSync(join(repo, "data", "aa", name), "0123456789");
  writeFileSync(join(repo, "snapshots", "b".repeat(64)), "snap");

  it("serves config, listings and ranges, and refuses writes", async () => {
    expect(await restBackendResponse(repo, "GET", "/config", {}).text()).toBe("config-bytes");
    const list = restBackendResponse(repo, "GET", "/data/", { accept: "application/vnd.x.restic.rest.v2" });
    expect(await list.json()).toEqual([{ name, size: 10 }]);
    expect(await restBackendResponse(repo, "GET", "/snapshots/", {}).json()).toEqual(["b".repeat(64)]);
    const part = restBackendResponse(repo, "GET", `/data/${name}`, { range: "bytes=2-5" });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("2345");
    expect(restBackendResponse(repo, "GET", `/data/${name}`, { range: "bytes=50-60" }).status).toBe(416);
    expect(restBackendResponse(repo, "HEAD", `/data/${name}`, {}).headers.get("content-length")).toBe("10");
    for (const m of ["POST", "PUT", "DELETE"])
      expect(restBackendResponse(repo, m, `/data/${name}`, {}).status).toBe(405);
    expect(restBackendResponse(repo, "GET", "/../etc/passwd", {}).status).toBe(404);
    expect(restBackendResponse(repo, "GET", "/data/not-a-name", {}).status).toBe(404);
  });
});

function sourceWith(over: Partial<MoveSourceDeps> = {}) {
  const db = Database.open(MEMORY_PATH, { kind: "cluster" });
  const secrets = new Map<string, string>();
  const events: string[] = [];
  let mode = "normal";
  const dataDir = mkdtempSync(join(tmpdir(), "tp-move-source-"));
  const resumed: string[] = [];
  const s = new MoveSource({
    db,
    dataDir,
    nodeId: "node_fixture",
    version: "0.0.0-nightly.90",
    secrets: {
      reveal: (n) => secrets.get(n),
      put: (i) => secrets.set(i.name, i.value),
      delete: (n) => secrets.delete(n),
    },
    organization: () => ({ id: "wsp_fixture", name: "Harbour Light Studio" }),
    sourceUrls: () => ["https://harbour.example.org"],
    restic: () => {
      throw new Error("no restic in this test");
    },
    snapshot: async () => ({ resticId: "c".repeat(64), bytes: 10, partial: false }),
    spaces: () => [{ id: "spc_pier", name: "Pier", sandbox: "container", bytes: 1000 }],
    otherNodes: () => [],
    airGapped: () => false,
    quiesce: async () => {
      events.push("quiesce");
    },
    resume: async () => {
      resumed.push("resume");
    },
    tunnel: {
      stop: async () => void events.push("tunnel.stop"),
      start: async () => void events.push("tunnel.start"),
    },
    licenceFromConfig: () => false,
    setMode: (m) => {
      mode = m.mode;
    },
    audit: (action) => void events.push(action),
    ...over,
  });
  return { s, db, events, mode: () => mode, dataDir, resumed };
}

describe("the source's states (sections 1.1, 6, 7)", () => {
  it("refuses a multi-node organization and an air-gapped cloud move", async () => {
    const multi = sourceWith({ otherNodes: () => [{ id: "node_b", name: "studio-b" }] });
    await expect(multi.s.start({ transport: "direct" }, "usr_owner")).rejects.toMatchObject({
      details: { reason: "multi_node" },
    });
    const air = sourceWith({ airGapped: () => true });
    await expect(air.s.start({ transport: "cloud" }, "usr_owner")).rejects.toMatchObject({
      details: { reason: "transport_unavailable" },
    });
  });

  it("refuses a target older than the source, and confirms only the right phrase", async () => {
    const { s } = sourceWith();
    const { move, code } = await s.start({ transport: "direct" }, "usr_owner");
    const row = s.store.require(move.id);
    const target = ed25519Pair();
    const hello = {
      targetKey: target.publicKey,
      targetBoxKey: x25519Pair().publicKey,
      platform: "linux",
      arch: "x64",
      freeBytes: 1e12,
      sandbox: { containers: true, vms: false },
    };
    expect(() => s.hello(row, { ...hello, turnpanelVersion: "0.0.0-nightly.80" }, undefined)).toThrow(
      /needs/,
    );
    const answer = JSON.parse(
      s.hello(row, { ...hello, turnpanelVersion: "0.0.0-nightly.90" }, "203.0.113.4").body,
    ) as {
      checkPhrase: string;
    };
    expect(() => s.confirm(move.id, "abandon ability able about above absent", "usr_owner")).toThrow(
      /aren't the ones/,
    );
    expect(s.confirm(move.id, answer.checkPhrase, "usr_owner").state).toBe("seeding");
    expect(decodeCode(code).moveId).toBe(move.id);
  });

  it("ends a rejected seed without marking it restored, and rolls back a rejected final copy", async () => {
    const f = sourceWith();
    const first = await f.s.start({ transport: "direct" }, "usr_owner");
    f.s.store.transition(first.move.id, "seeding");
    await f.s.progress(f.s.store.require(first.move.id), {
      restoredSnapshot: "seed",
      bytes: 0,
      errors: ["Personal supports one owner only"],
    });
    expect(f.s.get(first.move.id)).toMatchObject({
      state: "failed",
      error: { code: "restore_failed", message: "Personal supports one owner only" },
    });
    const second = await f.s.start({ transport: "direct" }, "usr_owner");
    f.s.store.transition(second.move.id, "switching");
    await f.s.progress(f.s.store.require(second.move.id), {
      restoredSnapshot: "final",
      bytes: 0,
      errors: ["The target stopped receiving"],
    });
    expect(f.s.get(second.move.id).state).toBe("rolled_back");
    expect(f.resumed).toContain("resume");
  });

  it("still answers a cancelled move's /state, signed, for a day, so the target learns it ended", async () => {
    let clock = Date.parse("2026-11-13T20:00:00Z");
    const { s } = sourceWith({ now: () => new Date(clock) });
    const { move, code } = await s.start({ transport: "direct" }, "usr_owner");
    const target = ed25519Pair();
    s.hello(
      s.store.require(move.id),
      {
        targetKey: target.publicKey,
        targetBoxKey: x25519Pair().publicKey,
        platform: "linux",
        arch: "x64",
        freeBytes: 1e12,
        sandbox: { containers: true, vms: false },
        turnpanelVersion: "0.0.0-nightly.90",
      },
      undefined,
    );
    await s.cancel(move.id, "usr_owner");
    const { secret } = decodeCode(code, clock);
    const ask = () => {
      const path = "/api/v1/move/state";
      const auth = authHeader(authKey(secret, move.id), move.id, { method: "GET", path, body: "" }, clock);
      const headers = new Headers({
        authorization: auth,
        "x-turnpanel-move-target": signEd25519(target.privateKey, auth),
      });
      return s.verify({ method: "GET", path, body: "", headers }, { endedOk: true });
    };
    const answer = s.state(ask());
    expect(JSON.parse(answer.body)).toMatchObject({ state: "cancelled" });
    // Every other route stays shut for an ended move.
    const path = "/api/v1/move/restic/config";
    const auth = authHeader(authKey(secret, move.id), move.id, { method: "GET", path, body: "" }, clock);
    expect(() =>
      s.verify({
        method: "GET",
        path,
        body: "",
        headers: new Headers({
          authorization: auth,
          "x-turnpanel-move-target": signEd25519(target.privateKey, auth),
        }),
      }),
    ).toThrow();
    // A day later the secrets are gone, and /state too.
    clock += 24 * 60 * 60 * 1000 + 60_000;
    await s.tick();
    expect(() => ask()).toThrow();
  });

  it("rolls the switch back when the target fails its health gate, and comes back", async () => {
    const t = sourceWith();
    const { move } = await t.s.start({ transport: "direct" }, "usr_owner");
    t.s.store.patch(move.id, {
      paired_at: new Date().toISOString(),
      confirmed_at: new Date().toISOString(),
      target_key: "k",
    });
    t.s.store.transition(move.id, "seeding");
    t.s.store.transition(move.id, "ready_to_switch");
    // runSwitch takes the final snapshot through ensureRepository, which needs restic: give it a stand-in.
    (t.s as unknown as { ensureRepository: () => Promise<unknown> }).ensureRepository = async () => ({});
    await t.s.runSwitch(move.id);
    expect(t.mode()).toBe("moving");
    expect(t.events).toContain("quiesce");
    await t.s.started(t.s.store.require(move.id), {
      healthy: false,
      checks: [{ id: "space.db", status: "critical" }],
    });
    const row = t.s.store.require(move.id);
    expect(row.state).toBe("rolled_back");
    expect(row.error_message).toMatch(/space\.db/);
    expect(t.mode()).toBe("normal");
    expect(t.resumed).toHaveLength(1);
    expect(t.events).toContain("tunnel.start");
  });

  it("tries a failed seed again 10 and 30 minutes later, then fails the move", async () => {
    let clock = Date.parse("2026-11-13T09:00:00Z");
    let tries = 0;
    const t = sourceWith({
      now: () => new Date(clock),
      snapshot: async () => {
        tries++;
        throw new Error("The disk is full.");
      },
    });
    const { move } = await t.s.start({ transport: "direct" }, "usr_owner");
    t.s.store.patch(move.id, {
      paired_at: new Date(clock).toISOString(),
      confirmed_at: new Date(clock).toISOString(),
      target_key: "k",
    });
    t.s.store.transition(move.id, "seeding");
    (t.s as unknown as { ensureRepository: () => Promise<unknown> }).ensureRepository = async () => ({});
    await t.s.tick();
    await t.s.tick();
    expect(tries).toBe(1);
    clock += 10 * 60 * 1000;
    await t.s.tick();
    expect(tries).toBe(2);
    expect(t.s.store.require(move.id).state).toBe("seeding");
    clock += 30 * 60 * 1000;
    await t.s.tick();
    expect(tries).toBe(3);
    const row = t.s.store.require(move.id);
    expect(row.state).toBe("failed");
    expect(row.error_message).toMatch(/disk is full/);
  });

  it("waits in the address step while TurnPanel Cloud moves the name, until move address-done", async () => {
    const t = sourceWith({ licenceFromConfig: () => true });
    const { move } = await t.s.start({ transport: "direct" }, "usr_owner");
    t.s.store.patch(move.id, {
      paired_at: new Date().toISOString(),
      confirmed_at: new Date().toISOString(),
      target_key: "k",
    });
    t.s.store.transition(move.id, "seeding");
    t.s.store.transition(move.id, "ready_to_switch");
    (t.s as unknown as { ensureRepository: () => Promise<unknown> }).ensureRepository = async () => ({});
    await t.s.runSwitch(move.id);
    await t.s.started(t.s.store.require(move.id), { healthy: true });
    const waiting = t.s.store.require(move.id);
    expect(waiting.state).toBe("switching");
    expect(
      t.s.store
        .steps(waiting)
        .map((x) => x.step)
        .slice(-2),
    ).toEqual(["target_starting", "address"]);
    expect(t.events).not.toContain("tunnel.stop");
    t.s.addressDone(move.id);
    const done = t.s.store.require(move.id);
    expect(done.state).toBe("switched");
    expect(t.s.store.steps(done).filter((x) => x.step === "address")).toHaveLength(1);
  });

  it("drops at start the source's moves an organization brought with it, and keeps this machine's", async () => {
    let clock = Date.parse("2026-11-14T00:20:00Z");
    const t = sourceWith({ now: () => new Date(clock) });
    const copied = (await t.s.start({ transport: "direct" }, "usr_owner")).move;
    t.s.store.patch(copied.id, {
      paired_at: new Date(clock).toISOString(),
      confirmed_at: new Date(clock).toISOString(),
      target_key: "k",
    });
    t.s.store.transition(copied.id, "seeding");
    t.s.store.transition(copied.id, "ready_to_switch");
    t.s.store.transition(copied.id, "switching");
    const movedAt = new Date(clock + 60_000).toISOString();
    clock += 10 * 60_000;
    await expect(t.s.start({ transport: "direct" }, "usr_owner")).rejects.toThrow(/already under way/);
    t.s.forgetCopiedMoves(movedAt);
    const own = (await t.s.start({ transport: "direct" }, "usr_owner")).move;
    expect(t.s.store.latest()?.id).toBe(own.id);
    t.s.forgetCopiedMoves(movedAt);
    expect(t.s.store.latest()?.id).toBe(own.id);
  });

  it("switches when healthy (the tunnel stops first), finishes, and cleans up at the next start", async () => {
    const t = sourceWith();
    const { move } = await t.s.start({ transport: "direct" }, "usr_owner");
    t.s.store.patch(move.id, {
      paired_at: new Date().toISOString(),
      confirmed_at: new Date().toISOString(),
      target_key: "k",
    });
    t.s.store.transition(move.id, "seeding");
    t.s.store.transition(move.id, "ready_to_switch");
    (t.s as unknown as { ensureRepository: () => Promise<unknown> }).ensureRepository = async () => ({});
    await t.s.runSwitch(move.id);
    await t.s.started(t.s.store.require(move.id), { healthy: true });
    expect(t.events.indexOf("tunnel.stop")).toBeGreaterThan(-1);
    expect(t.s.store.require(move.id).state).toBe("switched");
    expect(t.mode()).toBe("moved");
    await expect(t.s.cancel(move.id, "usr_owner")).rejects.toMatchObject({
      details: { reason: "wrong_state" },
    });
    await t.s.finish(move.id, "usr_owner");
    expect(t.s.store.require(move.id).state).toBe("finished");
    // Started again (a restart, an update), a finished source has still moved: its organization stays stopped.
    const restarted = sourceWith({ db: t.db });
    restarted.s.restoreMode();
    expect(restarted.mode()).toBe("moved");
    expect(() => t.s.cleanup(move.id, "Wrong name", "usr_owner")).toThrow(/exactly/);
    t.s.cleanup(move.id, "Harbour Light Studio", "usr_owner");
    expect(readFileSync(join(t.dataDir, CLEANUP_MARKER), "utf8")).toBe(move.id);
    writeFileSync(join(t.dataDir, "cluster.db"), "old");
    const aside: string[] = [];
    expect(applyMoveCleanup(t.dataDir, (p) => aside.push(p))).toBe(move.id);
    expect(aside[0]).toContain(`.moved-${move.id}`);
  });
});

describe("versions", () => {
  it("orders nightly builds and releases", () => {
    expect(compareVersions("0.0.0-nightly.86", "0.0.0-nightly.89")).toBe(-1);
    expect(compareVersions("0.0.0-nightly.89", "0.0.0-nightly.89")).toBe(0);
    expect(compareVersions("1.2.0", "1.10.0")).toBe(-1);
  });
});

describe("where a move's file can go", () => {
  const mountinfo = [
    "22 1 253:9 / / rw,relatime shared:1 - ext4 /dev/vda9 rw",
    "512 22 253:9 /var/tmp/systemd-private-722d-turnpanel.service-fhaq/tmp /tmp rw,nosuid,nodev - ext4 /dev/vda9 rw",
    "513 22 253:9 /var/tmp/systemd-private-722d-turnpanel.service-x9de/tmp /var/tmp rw,nosuid,nodev - ext4 /dev/vda9 rw",
  ].join("\n");
  it("refuses the service's private /tmp and /var/tmp, and a relative path", () => {
    expect(unusableFileOut("/var/tmp/harbour.tpmove", () => mountinfo)).toMatch(/private \/var\/tmp/);
    expect(unusableFileOut("/tmp/harbour.tpmove", () => mountinfo)).toMatch(/private \/tmp/);
    expect(unusableFileOut("harbour.tpmove", () => mountinfo)).toMatch(/full path/);
    expect(unusableFileOut("/var/lib/turnpanel-moves/harbour.tpmove", () => mountinfo)).toBeUndefined();
    // Run by hand, outside the service, /tmp is the machine's own.
    expect(unusableFileOut("/tmp/harbour.tpmove", () => mountinfo.split("\n")[0] as string)).toBeUndefined();
  });
});
