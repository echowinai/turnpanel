import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApiError, type AuditRecordInput } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditIndex } from "./index-db.js";
import { AuditLog, type AuditLogOptions } from "./log.js";
import { signSeal } from "./seal.js";
import { readSegmentLines, tailBoundary } from "./segments.js";
import { scanTimeout } from "./snapshot.js";

const NODE = "node_01jtestnodeaaaaaaaaaaaaaa";
const JOIN_HASH = createHash("sha256").update("join record").digest("hex");
const sam = { type: "person", id: "usr_sam", person: "usr_sam", via: "session", ip: "203.0.113.7" } as const;

const signIn: AuditRecordInput = { actor: sam, action: "session.sign_in", outcome: "success" };
const toolCall = (n = 1): AuditRecordInput => ({
  actor: sam,
  action: "tool.called",
  outcome: "success",
  target: { type: "space", id: `spc_${n}`, name: "Quarterly planning", space: `spc_${n}` },
  details: { tool: "files.read" },
});

let dir: string;
let keys: { privateKey: KeyObject; publicKey: KeyObject };
let tick: number;
const logs: AuditLog[] = [];

function open(extra: Partial<AuditLogOptions> = {}): AuditLog {
  const log = new AuditLog(dir, {
    nodeId: NODE,
    workspaceId: "wks_acme",
    nodeKey: keys.privateKey,
    joinRecordHash: JOIN_HASH,
    clock: () => new Date(Date.UTC(2026, 2, 1, 9, 0, 0) + tick++ * 1000),
    ...extra,
  });
  logs.push(log);
  return log;
}

const lines = (file = "000001.jsonl") => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-audit-"));
  keys = generateKeyPairSync("ed25519");
  tick = 0;
});
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("chain and sequence", () => {
  it("chains the first event to the join record and numbers events without gaps", async () => {
    const log = open();
    const a = log.record(signIn);
    const b = log.record(toolCall());
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(a.prevHash).toBe(JOIN_HASH);
    expect(b.prevHash).toBe(a.hash);
    expect(a.node).toBe(NODE);
    expect(a.workspace).toBe("wks_acme");
    expect(a.category).toBe("authentication");
    expect(a.id).toMatch(/^aud_/);
    expect(a.time).toBe("2026-03-01T09:00:00.000Z");
    expect(await log.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2 });
  });

  it("continues the chain and the sequence after a reopen", async () => {
    const first = open();
    first.record(signIn);
    const last = first.record(toolCall());
    first.close();

    const second = open();
    const next = second.record(signIn);
    expect(next.seq).toBe(3);
    expect(next.prevHash).toBe(last.hash);
    expect((await second.verify(keys.publicKey)).ok).toBe(true);
  });

  it("continues into a new segment after a reopen that follows a seal", async () => {
    const first = open();
    first.record(signIn);
    const seal = first.seal();
    first.close();
    expect(seal?.segment).toBe("000001");

    const second = open();
    const next = second.record(signIn);
    expect(next.seq).toBe(2);
    expect(next.prevHash).toBe(seal?.lastHash);
    expect(existsSync(join(dir, "000002.jsonl"))).toBe(true);
    expect(await second.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2, seals: 1 });
  });

  it("drops a half-written last line left by a crash and carries on", async () => {
    const first = open();
    first.record(signIn);
    first.close();
    writeFileSync(
      join(dir, "000001.jsonl"),
      `${readFileSync(join(dir, "000001.jsonl"), "utf8")}{"id":"aud_cut`,
    );
    const second = open();
    expect(second.record(signIn).seq).toBe(2);
    expect((await second.verify(keys.publicKey)).ok).toBe(true);
  });
});

describe("what may be recorded", () => {
  it("refuses actions that are not in the catalogue", () => {
    const log = open();
    expect(() => log.record({ actor: sam, action: "file.shredded" as never, outcome: "success" })).toThrow(
      /catalogue/,
    );
    expect(log.record(signIn).seq).toBe(1);
  });

  it("strips detail keys that look like secrets, at any depth", () => {
    const log = open();
    const ev = log.record({
      actor: sam,
      action: "secret.delivered",
      outcome: "success",
      details: {
        secretName: "DEPLOY_KEY",
        mode: "env",
        password: "hunter2-fictional-password",
        nested: {
          accessToken: "fictional-access-token",
          apiKey: "k",
          tokensUsed: 12,
          list: [{ value: "x", ok: 1 }],
        },
      },
    });
    expect(ev.details).toEqual({
      secretName: "DEPLOY_KEY",
      mode: "env",
      nested: { tokensUsed: 12, list: [{ ok: 1 }] },
    });
    // Values no random event id can contain by chance (ids are base32, so a short value like "abc" could match).
    expect(readFileSync(join(dir, "000001.jsonl"), "utf8")).not.toMatch(
      /hunter2-fictional|fictional-access-token/,
    );
  });
});

describe("durability", () => {
  it("has durable categories on disk before record returns", () => {
    const log = open();
    log.record(toolCall()); // queued, not durable
    const ev = log.record(signIn);
    // No flush() or close() has happened: this must already be readable.
    const onDisk = lines().map((l) => JSON.parse(l).id);
    expect(onDisk).toContain(ev.id);
    expect(onDisk).toHaveLength(2); // the queued event is written ahead of it to keep order
  });

  it("writes other categories within the flush interval, or on flush()", async () => {
    const log = open({ flushIntervalMs: 20 });
    const ev = log.record(toolCall());
    expect(existsSync(join(dir, "000001.jsonl"))).toBe(false);
    await new Promise((r) => setTimeout(r, 120));
    expect(lines().map((l) => JSON.parse(l).id)).toEqual([ev.id]);

    const ev2 = log.record(toolCall(2));
    log.flush();
    expect(lines().map((l) => JSON.parse(l).id)).toEqual([ev.id, ev2.id]);
  });
});

describe("a log that cannot be written", () => {
  it("throws unavailable, keeps refusing, and recovers without a gap", async () => {
    let failing = false;
    const log = open({
      writeBytes: (fd, data) => {
        if (failing) throw new Error("ENOSPC: no space left on device");
        // Mirror the real append so recovery can be checked end to end.
        writeFileSyncAppend(fd, data);
      },
    });
    const a = log.record(signIn);

    failing = true;
    const attempt = () => log.record(signIn);
    expect(attempt).toThrow(ApiError);
    try {
      attempt();
    } catch (err) {
      expect(err).toMatchObject({ code: "unavailable" });
      expect((err as ApiError).message).toMatch(/audit log can't be written.*refusing actions/);
    }

    failing = false;
    const b = log.record(signIn);
    expect(b.seq).toBe(a.seq + 1);
    expect(b.prevHash).toBe(a.hash);
    expect(await log.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2 });
  });
});

describe("verify", () => {
  function fill(): void {
    const log = open();
    for (let i = 1; i <= 5; i++) log.record(i % 2 ? signIn : toolCall(i));
    log.close();
  }
  const rewrite = (edit: (l: string[]) => string[]) =>
    writeFileSync(join(dir, "000001.jsonl"), `${edit(lines()).join("\n")}\n`);

  it("catches an edited byte at the event that was edited", async () => {
    fill();
    rewrite((l) => l.map((x, i) => (i === 2 ? x.replace('"success"', '"failure"') : x)));
    const r = await open().verify(keys.publicKey);
    expect(r.ok).toBe(false);
    expect(r.firstBreak).toMatchObject({ node: NODE, seq: 3 });
    expect(r.firstBreak?.problem).toMatch(/hash/);
    expect(r.events).toBe(2);
  });

  it("catches a deleted line at the missing sequence number", async () => {
    fill();
    rewrite((l) => l.filter((_, i) => i !== 2));
    expect((await open().verify(keys.publicKey)).firstBreak).toMatchObject({ seq: 3 });
  });

  it("catches reordered lines", async () => {
    fill();
    rewrite((l) => [l[0], l[2], l[1], l[3], l[4]] as string[]);
    expect((await open().verify(keys.publicKey)).firstBreak).toMatchObject({ seq: 2 });
  });

  it("catches an event whose hash was recomputed by someone without the next event", async () => {
    fill();
    // Rewrite event 2 and fix its own hash; event 3 no longer chains to it.
    rewrite((l) =>
      l.map((x, i) => {
        if (i !== 1) return x;
        const ev = JSON.parse(x);
        ev.outcome = "denied";
        return JSON.stringify(ev);
      }),
    );
    expect((await open().verify(keys.publicKey)).firstBreak).toMatchObject({ seq: 2 });
  });
});

describe("seals", () => {
  it("are signed with the node key and verify", async () => {
    const log = open();
    const seen: number[] = [];
    log.onSeal((s) => seen.push(s.count));
    log.record(signIn);
    log.record(toolCall());
    const seal = log.seal();
    expect(seal).toMatchObject({ segment: "000001", firstSeq: 1, lastSeq: 2, count: 2, clockOffsetMs: 0 });
    expect(seal?.lastHash).toBe(log.query().events[0]?.hash);
    expect(seen).toEqual([2]);
    expect(log.seal()).toBeNull(); // nothing new to seal
    expect(await log.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2, seals: 1 });
  });

  it("fail verification when forged or checked against another key", async () => {
    const log = open();
    log.record(signIn);
    const seal = log.seal();
    if (!seal) throw new Error("expected a seal");
    const sealPath = join(dir, "000001.seal.json");

    expect((await log.verify(generateKeyPairSync("ed25519").publicKey)).firstBreak?.problem).toMatch(
      /signature/,
    );

    const forger = generateKeyPairSync("ed25519").privateKey;
    const { signature: _s, ...body } = seal;
    writeFileSync(sealPath, JSON.stringify(signSeal(body, forger)));
    expect((await log.verify(keys.publicKey)).firstBreak).toMatchObject({ seq: 1 });
    expect((await log.verify(keys.publicKey)).firstBreak?.problem).toMatch(/signature/);

    // A valid signature over the wrong contents is also caught.
    writeFileSync(sealPath, JSON.stringify(signSeal({ ...body, count: 7 }, keys.privateKey)));
    expect((await log.verify(keys.publicKey)).firstBreak?.problem).toMatch(/does not match/);
  });

  it("notices a removed segment", async () => {
    const log = open();
    log.record(signIn);
    log.seal();
    log.record(signIn);
    log.seal();
    rmSync(join(dir, "000001.jsonl"));
    expect((await log.verify(keys.publicKey)).firstBreak).toMatchObject({ seq: 1 });
  });

  it("happen automatically at the size limit and when the day changes", async () => {
    const log = open({ maxSegmentBytes: 900 });
    for (let i = 0; i < 6; i++) log.record(toolCall(i));
    expect(existsSync(join(dir, "000002.jsonl"))).toBe(true);
    expect(await log.verify(keys.publicKey)).toMatchObject({ ok: true, events: 6 });
    log.close();

    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "tp-audit-"));
    let now = Date.UTC(2026, 2, 1, 23, 59, 0);
    const daily = open({ clock: () => new Date(now) });
    daily.record(signIn);
    now = Date.UTC(2026, 2, 2, 0, 1, 0);
    daily.record(signIn);
    expect(existsSync(join(dir, "000001.seal.json"))).toBe(true);
    expect(await daily.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2, seals: 1 });
  });
});

describe("query", () => {
  function seed(log: AuditLog): void {
    log.record(signIn); // 1
    log.record({ ...toolCall(1), actor: { type: "key", id: "key_ci", person: "usr_riley" } }); // 2
    log.record({
      actor: sam,
      action: "access.denied",
      outcome: "denied",
      reason: "forbidden",
      target: { type: "secret", id: "sec_1" },
    }); // 3
    log.record(toolCall(2)); // 4
    log.record({
      actor: sam,
      action: "space.created",
      outcome: "success",
      context: { space: "spc_2" },
      target: { type: "space", id: "spc_2" },
    }); // 5
  }

  it("filters by each field", () => {
    const log = open();
    seed(log);
    const seqs = (f: Parameters<AuditLog["query"]>[0]) => log.query(f).events.map((e) => e.seq);
    expect(seqs({})).toEqual([5, 4, 3, 2, 1]);
    expect(seqs({ category: "tool" })).toEqual([4, 2]);
    expect(seqs({ outcome: "denied" })).toEqual([3]);
    expect(seqs({ action: "session.sign_in" })).toEqual([1]);
    expect(seqs({ actor: "key_ci" })).toEqual([2]);
    expect(seqs({ actor: "usr_riley" })).toEqual([2]);
    expect(seqs({ space: "spc_2" })).toEqual([5, 4]);
    expect(seqs({ target: "sec_1" })).toEqual([3]);
    expect(seqs({ target: "space:spc_1" })).toEqual([2]);
    const all = log.query().events;
    const [t4, t3] = [all[1]?.time, all[2]?.time];
    expect(seqs({ from: t3, to: t4 })).toEqual([4, 3]);
    expect(seqs({ category: "tool", space: "spc_1" })).toEqual([2]);
  });

  it("pages newest first with a cursor", () => {
    const log = open();
    seed(log);
    const p1 = log.query({}, { limit: 2 });
    expect(p1.events.map((e) => e.seq)).toEqual([5, 4]);
    const p2 = log.query({}, { limit: 2, cursor: p1.nextCursor ?? "" });
    expect(p2.events.map((e) => e.seq)).toEqual([3, 2]);
    const p3 = log.query({}, { limit: 2, cursor: p2.nextCursor ?? "" });
    expect(p3.events.map((e) => e.seq)).toEqual([1]);
    expect(p3.nextCursor).toBeNull();
    expect(() => log.query({}, { cursor: "nonsense" })).toThrow(/cursor/);
  });

  it("rebuilds the index from the segments and picks up where it left off after a reopen", async () => {
    const log = open();
    seed(log);
    await log.rebuildIndex();
    expect(log.query({ category: "tool" }).events.map((e) => e.seq)).toEqual([4, 2]);
    log.close();
    rmSync(join(dir, "index.sqlite"));
    const again = open();
    expect(() => again.query()).toThrow(/rebuilt/);
    await again.rebuildIndex();
    expect(again.query().events).toHaveLength(5);
    expect(again.query({ outcome: "denied" }).events[0]?.reason).toBe("forbidden");
  });
});

describe("identities", () => {
  it("resolves who someone was at a time and keeps the chain valid after erasure", async () => {
    const log = open();
    log.identities.snapshot({
      id: "usr_sam",
      displayName: "Sam Rivera",
      email: "sam@example.org",
      at: "2026-01-01T00:00:00Z",
    });
    log.identities.snapshot({
      id: "usr_sam",
      displayName: "Sam Rivera-Lee",
      email: "sam@example.org",
      at: "2026-02-01T00:00:00Z",
    });
    log.identities.snapshot({
      id: "usr_sam",
      displayName: "Sam Rivera-Lee",
      email: "sam@example.org",
      at: "2026-02-15T00:00:00Z",
    }); // unchanged
    log.record(signIn);

    expect(log.identities.resolve("usr_sam", "2026-01-15T00:00:00Z")?.displayName).toBe("Sam Rivera");
    expect(log.identities.resolve("usr_sam", "2026-03-01T09:00:00Z")?.displayName).toBe("Sam Rivera-Lee");
    expect(log.identities.resolve("usr_sam", "2025-12-01T00:00:00Z")).toBeNull();
    const before = await log.verify(keys.publicKey);

    log.identities.erase("usr_sam");
    const erased = log.identities.resolve("usr_sam", "2026-01-15T00:00:00Z");
    expect(erased?.erased).toBe(true);
    expect(JSON.stringify(erased)).not.toMatch(/Sam|sam@example/);
    expect(log.identities.resolve("usr_sam", "2026-03-01T09:00:00Z")?.displayName).not.toMatch(/Sam/);
    log.identities.snapshot({ id: "usr_sam", displayName: "Sam Rivera", email: "sam@example.org" });
    expect(log.identities.resolve("usr_sam")?.erased).toBe(true);

    expect(await log.verify(keys.publicKey)).toEqual(before);
    expect(log.query({ actor: "usr_sam" }).events).toHaveLength(1); // the event still names the id
  });
});

// The real appender, repeated here so the failure seam test exercises the same bytes.
import { writeSync } from "node:fs";

function writeFileSyncAppend(fd: number, data: Buffer): void {
  let n = 0;
  while (n < data.length) n += writeSync(fd, data, n);
}

describe("background verification", () => {
  it("shares a flushed boundary across rotation, and queues a forced full behind incremental", async () => {
    const log = open();
    log.record(toolCall());
    const first = log.refresh(keys.publicKey);
    expect(log.verify(keys.publicKey)).toBe(first);
    log.record(signIn);
    log.seal();
    log.record(toolCall());
    expect(await first).toMatchObject({ ok: true, events: 1, seals: 0 });
    const next = log.refresh(keys.publicKey);
    expect(log.verificationStatus()).toMatchObject({ running: "incremental", progress: 1 });
    const full = log.verify(keys.publicKey);
    const other = log.verify(keys.publicKey);
    log.record(signIn);
    expect(await next).toMatchObject({ ok: true, events: 3, seals: 1 });
    expect(await full).toMatchObject({ ok: true, events: 4, seals: 1 });
    expect(await other).toEqual(await full);
    expect(log.verificationStatus().mode).toBe("full");
  });
  it("invalidates checkpoints for edits, retains failures and revalidates independently", async () => {
    const log = open();
    log.record(signIn);
    log.seal();
    await log.refresh(keys.publicKey);
    const file = join(dir, "000001.jsonl");
    const good = readFileSync(file, "utf8");
    writeFileSync(file, good.replace("success", "failure"));
    expect((await log.refresh(keys.publicKey)).ok).toBe(false);
    expect(log.verificationStatus().mode).toBe("full");
    log.record(toolCall());
    const retry = log.refresh(keys.publicKey);
    expect(log.verificationStatus()).toMatchObject({ running: "full", result: { ok: false } });
    expect((await retry).ok).toBe(false);
    writeFileSync(file, good);
    expect((await log.refresh(keys.publicKey)).ok).toBe(true);
    expect(log.verificationStatus().mode).toBe("full");
  });
  it("rejects a changed snapshot even when its bytes are restored", async () => {
    const log = open();
    log.record(signIn);
    const file = join(dir, "000001.jsonl");
    const data = readFileSync(file);
    const pending = log.verify(keys.publicKey);
    rmSync(file);
    writeFileSync(file, data);
    await expect(pending).rejects.toThrow(/complete/);
    expect(log.verificationStatus().failed).toBe(true);
    expect((await log.refresh(keys.publicKey)).ok).toBe(true);
  });
  it("detects a conflicting cluster anchor on incremental", async () => {
    const anchors: ReturnType<AuditLog["seals"]> = [];
    const log = open({ anchors: () => anchors });
    log.record(signIn);
    const seal = log.seal();
    if (!seal) throw new Error("expected a seal");
    anchors.push(seal);
    expect((await log.verify(keys.publicKey)).ok).toBe(true);
    anchors[0] = { ...seal, count: 3 };
    expect((await log.refresh(keys.publicKey)).firstBreak?.problem).toMatch(/directory/);
  });
  it("fails closed on timeout and shutdown", async () => {
    const slow = open({ scanTimeoutMs: 1 });
    slow.record({ ...signIn, details: { text: "x".repeat(300000) } });
    await expect(slow.verify(keys.publicKey)).rejects.toThrow(/complete/);
    expect(slow.verificationStatus().failed).toBe(true);
    slow.close();
    const log = open();
    await log.writerReady;
    const running = log.verify(keys.publicKey);
    log.close();
    await expect(running).rejects.toThrow(/complete/);
  });
});

describe("bounded recovery", () => {
  it("handles block boundaries, split UTF-8 and a long crash fragment", () => {
    const file = join(dir, "lines");
    const line = `${"x".repeat(65535)}🌍${"á".repeat(65535)}`;
    const bytes = Buffer.from(`${line}\n${"x".repeat(65535)}\n${"a".repeat(129000)}`);
    writeFileSync(file, bytes);
    const end = bytes.length - 129000;
    expect(tailBoundary(file)).toEqual({ size: bytes.length, end, offset: Buffer.byteLength(line) + 1 });
    expect([...readSegmentLines(file, end)].map((row) => row.text)).toEqual([line, "x".repeat(65535)]);
    expect([...readSegmentLines(file, bytes.length, end)][0]?.complete).toBe(false);
  });
  it("reopens and verifies a historical event larger than 16 MiB", async () => {
    const log = open();
    const last = log.record({ ...signIn, details: { label: "x".repeat(16 * 1024 * 1024) } });
    log.close();
    const reopened = open();
    await reopened.writerReady;
    expect(reopened.record(signIn).prevHash).toBe(last.hash);
    expect(await reopened.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2 });
  }, 20000);
  it("continues an empty segment after a seal", async () => {
    const log = open();
    const last = log.record(signIn);
    log.seal();
    log.close();
    writeFileSync(join(dir, "000002.jsonl"), '{"partial":');
    const reopened = open();
    expect(reopened.record(signIn)).toMatchObject({ seq: 2, prevHash: last.hash });
    expect(reopened.seal()?.segment).toBe("000002");
    expect(await reopened.verify(keys.publicKey)).toMatchObject({ ok: true, seals: 2 });
  });
  it("repairs stale offsets, trims phantom rows and keeps appends across restart", async () => {
    const log = open();
    for (let i = 0; i < 350; i++) log.record(toolCall());
    log.close();
    const file = join(dir, "000001.jsonl");
    const prefix = lines().slice(0, 3);
    writeFileSync(file, `${prefix.join("\n")}\n`);
    const db = new DatabaseSync(join(dir, "index.sqlite"));
    db.exec('UPDATE audit_events SET "offset"=0 WHERE seq=2');
    db.close();
    const interrupted = open();
    const repair = interrupted.rebuildIndex();
    interrupted.close();
    await expect(repair).rejects.toThrow();
    const again = open();
    const finish = again.rebuildIndex();
    const appended = again.record(signIn);
    expect(() => again.query()).toThrow(/rebuilt/);
    await finish;
    expect(again.query().events.map((e) => e.id)).toEqual([
      appended.id,
      ...prefix.reverse().map((s) => JSON.parse(s).id),
    ]);
    expect(again.query({ category: "authentication" }).events).toEqual([appended]);
  });
  it("finishes a repair when the database is locked while events are recorded", async () => {
    const log = open();
    for (let i = 0; i < 50; i++) log.record(toolCall());
    const finish = log.rebuildIndex();
    const other = new DatabaseSync(join(dir, "index.sqlite"), { timeout: 5000 });
    other.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    for (let i = 0; i < 20; i++) log.record(toolCall());
    // Each event used to wait 100 ms for the lock on the server's own thread, then fail the repair.
    expect(performance.now() - started).toBeLessThan(1000);
    other.exec("COMMIT");
    other.close();
    await finish;
    expect(log.query({}, { limit: 500 }).events).toHaveLength(70);
    log.close();
    const reopened = open();
    expect(reopened.query({}, { limit: 500 }).events).toHaveLength(70);
  });
  it("gives a large history longer than an hour", () => {
    expect(scanTimeout([{ size: 1024 }])).toBe(3_600_000);
    expect(scanTimeout([{ size: 80 * 1024 ** 3 }])).toBeGreaterThan(5 * 3_600_000);
  });
  it("protects the owner across recursive replacement triggers", () => {
    const db = new DatabaseSync(":memory:");
    const index = new AuditIndex(db);
    const event = open().record(signIn);
    index.insert(event, "000001", 42);
    db.exec("PRAGMA recursive_triggers=ON; INSERT INTO audit_repair VALUES(1,'owner',1)");
    index.insert(event, "000001", 0);
    db.exec("UPDATE OR REPLACE audit_events SET action='tool.called'");
    expect(db.prepare("SELECT token FROM audit_repair").get()?.token).toBe("owner");
    db.close();
  });
});

it("forces a daily full pass and lets a cancelled caller leave the shared worker", async () => {
  const log = open();
  log.record(signIn);
  const full = log.verify(keys.publicKey);
  const controller = new AbortController();
  const waiter = log.verify(keys.publicKey, controller.signal);
  controller.abort();
  await expect(waiter).rejects.toThrow();
  expect((await full).ok).toBe(true);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86400001);
  try {
    await log.refresh(keys.publicKey);
    expect(log.verificationStatus().mode).toBe("full");
  } finally {
    clock.mockRestore();
  }
});

it("preserves a valid event missing only its final delimiter", async () => {
  const log = open();
  const last = log.record(signIn);
  log.close();
  writeFileSync(join(dir, "000001.jsonl"), lines()[0] ?? "");
  const reopened = open();
  expect(reopened.record(signIn).prevHash).toBe(last.hash);
  expect((await reopened.verify(keys.publicKey)).ok).toBe(true);
});

it("rejects a removed suffix and a missing seal even with a cached checkpoint", async () => {
  const log = open();
  log.record(signIn);
  log.seal();
  log.record(signIn);
  expect((await log.refresh(keys.publicKey)).ok).toBe(true);
  const path = join(dir, "000001.seal.json");
  const seal = readFileSync(path);
  rmSync(path);
  expect((await log.refresh(keys.publicKey)).firstBreak).toMatchObject({
    seq: 1,
    problem: "An audit seal is missing.",
  });
  writeFileSync(path, seal);
  expect(await log.refresh(keys.publicKey)).toMatchObject({ ok: true, events: 2, seals: 1 });
  rmSync(join(dir, "000002.jsonl"));
  expect((await log.refresh(keys.publicKey)).firstBreak).toMatchObject({
    seq: 2,
    problem: "The audit chain does not match the writer head.",
  });
});

it("fails closed when a worker encounters invalid UTF-8 and recovers with a full pass", async () => {
  const log = open();
  log.record(signIn);
  await log.refresh(keys.publicKey);
  const path = join(dir, "000001.jsonl");
  const good = readFileSync(path);
  writeFileSync(path, Buffer.from([255, 10]));
  await expect(log.refresh(keys.publicKey)).rejects.toThrow(/complete/);
  expect(log.verificationStatus()).toMatchObject({ failed: true, result: { ok: true } });
  writeFileSync(path, good);
  expect((await log.refresh(keys.publicKey)).ok).toBe(true);
  expect(log.verificationStatus()).toMatchObject({ mode: "full", failed: false });
});

it("checks unknown raw fields before adding a missing delimiter or accepting a full scan", async () => {
  const log = open();
  const event = log.record(signIn);
  const file = join(dir, "000001.jsonl");
  const edited = JSON.stringify({ ...event, unexpected: true });
  writeFileSync(file, `${edited}\n`);
  expect((await log.verify(keys.publicKey)).firstBreak?.problem).toMatch(/hash/);
  log.close();
  writeFileSync(file, edited);
  expect(() => open()).toThrow(/unterminated/);
  expect(readFileSync(file, "utf8")).toBe(edited);
});

describe("recovery preserves ambiguous data", () => {
  it("refuses a delimiter-free 8,389,013 byte tail without allocating it on the writer thread", () => {
    const log = open();
    log.record(signIn);
    log.close();
    const file = join(dir, "000001.jsonl");
    const prefix = Buffer.from(`${lines()[0]}{"partial":"`);
    const bytes = Buffer.alloc(8389013, 120);
    prefix.copy(bytes);
    writeFileSync(file, bytes);
    expect(() => open()).toThrow(/Ambiguous audit tail/);
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });
  it.each(['{"broken":!!', '{"a":1}{"b":', "junk", '{"x":[1}'])(
    "preserves malformed short tails (%s)",
    (tail) => {
      const log = open();
      log.record(signIn);
      log.close();
      const file = join(dir, "000001.jsonl");
      appendFileSync(file, tail);
      const before = readFileSync(file);
      expect(() => open()).toThrow(/Ambiguous/);
      expect(readFileSync(file)).toEqual(before);
    },
  );
  it("preserves a split code point in a recoverable crash fragment", async () => {
    const log = open();
    log.record(signIn);
    log.close();
    const file = join(dir, "000001.jsonl");
    const fragment = Buffer.from('{"action":"🌍').subarray(0, -2);
    appendFileSync(file, fragment);
    const reopened = open();
    await reopened.writerReady;
    expect(reopened.record(signIn).seq).toBe(2);
    const saved = readdirSync(dir).find((name) => name.endsWith(".torn"));
    expect(readFileSync(join(dir, saved ?? ""))).toEqual(fragment);
    expect((await reopened.verify(keys.publicKey)).ok).toBe(true);
  });
  it("refuses ambiguous invalid UTF-8 inside a string", () => {
    const file = join(dir, "000001.jsonl");
    const data = Buffer.concat([Buffer.from('{"action":"'), Buffer.from([0xff, 0x61])]);
    writeFileSync(file, data);
    expect(() => open()).toThrow();
    expect(readFileSync(file)).toEqual(data);
  });
  it("defers a large missing delimiter and rejects mutation during inspection", async () => {
    const log = open();
    const event = log.record({ ...signIn, details: { text: "x".repeat(500000) } });
    log.close();
    const path = join(dir, "000001.jsonl");
    const text = lines()[0] ?? "";
    writeFileSync(path, text);
    const pending = open();
    expect(() => pending.record(signIn)).toThrow(/recovery/);
    expect(() => pending.query()).toThrow(/recovery/);
    expect(() => pending.seal()).toThrow(/recovery/);
    expect(() => pending.flush()).toThrow(/recovery/);
    await expect(pending.rebuildIndex()).rejects.toThrow(/recovery/);
    appendFileSync(path, "\n");
    await expect(pending.writerReady).rejects.toThrow(/changed/);
    expect(readFileSync(path, "utf8")).toBe(`${text}\n`);
    writeFileSync(path, text);
    const reopened = open();
    await reopened.writerReady;
    expect(reopened.record(signIn).prevHash).toBe(event.hash);
    expect(await reopened.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2 });
  });
});

it("cancels large writer recovery on close without applying its plan", async () => {
  const log = open();
  log.record({ ...signIn, details: { text: "x".repeat(400000) } });
  log.close();
  const path = join(dir, "000001.jsonl");
  const text = lines()[0] ?? "";
  writeFileSync(path, text);
  const pending = open();
  pending.close();
  await expect(pending.writerReady).rejects.toThrow();
  expect(readFileSync(path, "utf8")).toBe(text);
});

it("isolates keys, logs, tampering and worker failure across small requests", async () => {
  const one = open();
  one.record(signIn);
  one.seal();
  const other = generateKeyPairSync("ed25519");
  const two = new AuditLog(join(dir, "other"), {
    nodeId: "node_other",
    nodeKey: other.privateKey,
    workspaceId: "wks_other",
    joinRecordHash: "a".repeat(64),
  });
  logs.push(two);
  two.record(signIn);
  two.record(toolCall());
  two.seal();
  const [first, wrong] = await Promise.all([one.verify(keys.publicKey), two.verify(keys.publicKey)]);
  expect(first).toMatchObject({ ok: true, events: 1 });
  expect(wrong.firstBreak).toMatchObject({ node: "node_other", problem: expect.stringMatching(/signature/) });
  expect(await two.verify(other.publicKey)).toMatchObject({ ok: true, events: 2 });
  const file = join(dir, "000001.jsonl");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.replace("success", "failure"));
  expect((await one.refresh(keys.publicKey)).firstBreak?.problem).toMatch(/hash/);
  writeFileSync(file, Buffer.from([255, 10]));
  const failed = one.verify(keys.publicKey);
  const queued = two.verify(other.publicKey);
  await expect(failed).rejects.toThrow(/complete/);
  expect(await queued).toMatchObject({ ok: true, events: 2 });
  expect(one.verificationStatus()).toMatchObject({ failed: true, result: { ok: false } });
  writeFileSync(file, original);
  expect((await one.refresh(keys.publicKey)).ok).toBe(true);
  expect(one.verificationStatus().mode).toBe("full");
});
