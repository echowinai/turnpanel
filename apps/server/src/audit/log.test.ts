import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, type AuditRecordInput } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog, type AuditLogOptions } from "./log.js";
import { signSeal } from "./seal.js";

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
  it("chains the first event to the join record and numbers events without gaps", () => {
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
    expect(log.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2 });
  });

  it("continues the chain and the sequence after a reopen", () => {
    const first = open();
    first.record(signIn);
    const last = first.record(toolCall());
    first.close();

    const second = open();
    const next = second.record(signIn);
    expect(next.seq).toBe(3);
    expect(next.prevHash).toBe(last.hash);
    expect(second.verify(keys.publicKey).ok).toBe(true);
  });

  it("continues into a new segment after a reopen that follows a seal", () => {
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
    expect(second.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2, seals: 1 });
  });

  it("drops a half-written last line left by a crash and carries on", () => {
    const first = open();
    first.record(signIn);
    first.close();
    writeFileSync(
      join(dir, "000001.jsonl"),
      `${readFileSync(join(dir, "000001.jsonl"), "utf8")}{"id":"aud_cut`,
    );
    const second = open();
    expect(second.record(signIn).seq).toBe(2);
    expect(second.verify(keys.publicKey).ok).toBe(true);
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
  it("throws unavailable, keeps refusing, and recovers without a gap", () => {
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
    expect(log.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2 });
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

  it("catches an edited byte at the event that was edited", () => {
    fill();
    rewrite((l) => l.map((x, i) => (i === 2 ? x.replace('"success"', '"failure"') : x)));
    const r = open().verify(keys.publicKey);
    expect(r.ok).toBe(false);
    expect(r.firstBreak).toMatchObject({ node: NODE, seq: 3 });
    expect(r.firstBreak?.problem).toMatch(/hash/);
    expect(r.events).toBe(2);
  });

  it("catches a deleted line at the missing sequence number", () => {
    fill();
    rewrite((l) => l.filter((_, i) => i !== 2));
    expect(open().verify(keys.publicKey).firstBreak).toMatchObject({ seq: 3 });
  });

  it("catches reordered lines", () => {
    fill();
    rewrite((l) => [l[0], l[2], l[1], l[3], l[4]] as string[]);
    expect(open().verify(keys.publicKey).firstBreak).toMatchObject({ seq: 2 });
  });

  it("catches an event whose hash was recomputed by someone without the next event", () => {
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
    expect(open().verify(keys.publicKey).firstBreak).toMatchObject({ seq: 2 });
  });
});

describe("seals", () => {
  it("are signed with the node key and verify", () => {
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
    expect(log.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2, seals: 1 });
  });

  it("fail verification when forged or checked against another key", () => {
    const log = open();
    log.record(signIn);
    const seal = log.seal();
    if (!seal) throw new Error("expected a seal");
    const sealPath = join(dir, "000001.seal.json");

    expect(log.verify(generateKeyPairSync("ed25519").publicKey).firstBreak?.problem).toMatch(/signature/);

    const forger = generateKeyPairSync("ed25519").privateKey;
    const { signature: _s, ...body } = seal;
    writeFileSync(sealPath, JSON.stringify(signSeal(body, forger)));
    expect(log.verify(keys.publicKey).firstBreak).toMatchObject({ seq: 1 });
    expect(log.verify(keys.publicKey).firstBreak?.problem).toMatch(/signature/);

    // A valid signature over the wrong contents is also caught.
    writeFileSync(sealPath, JSON.stringify(signSeal({ ...body, count: 7 }, keys.privateKey)));
    expect(log.verify(keys.publicKey).firstBreak?.problem).toMatch(/does not match/);
  });

  it("notices a removed segment", () => {
    const log = open();
    log.record(signIn);
    log.seal();
    log.record(signIn);
    log.seal();
    rmSync(join(dir, "000001.jsonl"));
    expect(log.verify(keys.publicKey).firstBreak).toMatchObject({ seq: 1 });
  });

  it("happen automatically at the size limit and when the day changes", () => {
    const log = open({ maxSegmentBytes: 900 });
    for (let i = 0; i < 6; i++) log.record(toolCall(i));
    expect(existsSync(join(dir, "000002.jsonl"))).toBe(true);
    expect(log.verify(keys.publicKey)).toMatchObject({ ok: true, events: 6 });
    log.close();

    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "tp-audit-"));
    let now = Date.UTC(2026, 2, 1, 23, 59, 0);
    const daily = open({ clock: () => new Date(now) });
    daily.record(signIn);
    now = Date.UTC(2026, 2, 2, 0, 1, 0);
    daily.record(signIn);
    expect(existsSync(join(dir, "000001.seal.json"))).toBe(true);
    expect(daily.verify(keys.publicKey)).toMatchObject({ ok: true, events: 2, seals: 1 });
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

  it("rebuilds the index from the segments and picks up where it left off after a reopen", () => {
    const log = open();
    seed(log);
    log.rebuildIndex();
    expect(log.query({ category: "tool" }).events.map((e) => e.seq)).toEqual([4, 2]);
    log.close();
    rmSync(join(dir, "index.sqlite"));
    const again = open();
    expect(again.query().events).toHaveLength(5);
    expect(again.query({ outcome: "denied" }).events[0]?.reason).toBe("forbidden");
  });
});

describe("identities", () => {
  it("resolves who someone was at a time and keeps the chain valid after erasure", () => {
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
    const before = log.verify(keys.publicKey);

    log.identities.erase("usr_sam");
    const erased = log.identities.resolve("usr_sam", "2026-01-15T00:00:00Z");
    expect(erased?.erased).toBe(true);
    expect(JSON.stringify(erased)).not.toMatch(/Sam|sam@example/);
    expect(log.identities.resolve("usr_sam", "2026-03-01T09:00:00Z")?.displayName).not.toMatch(/Sam/);
    log.identities.snapshot({ id: "usr_sam", displayName: "Sam Rivera", email: "sam@example.org" });
    expect(log.identities.resolve("usr_sam")?.erased).toBe(true);

    expect(log.verify(keys.publicKey)).toEqual(before);
    expect(log.query({ actor: "usr_sam" }).events).toHaveLength(1); // the event still names the id
  });
});

// The real appender, repeated here so the failure seam test exercises the same bytes.
import { writeSync } from "node:fs";

function writeFileSyncAppend(fd: number, data: Buffer): void {
  let n = 0;
  while (n < data.length) n += writeSync(fd, data, n);
}
