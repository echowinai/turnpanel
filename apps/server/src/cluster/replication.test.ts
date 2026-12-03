import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { DirectoryStateMachine, encodeChanges } from "./directory.js";
import { isSolo, Replication, type SubmitChanges } from "./replication.js";

const settle = () => new Promise((r) => setTimeout(r, 20));

function node() {
  const db = Database.openMemory("cluster");
  const replication = new Replication(db, { selfId: "node_a", retryMs: 20 });
  const machine = new DirectoryStateMachine(db, replication, "node_a");
  return { db, replication, machine };
}

const insertWorkspace = (db: Database, id: string, name = "One") =>
  db.run("insert into workspace (id, name, created_at) values (?, ?, 'x')", [id, name]);
const outbox = (db: Database) => db.get<{ n: number }>("select count(*) as n from raft_outbox")?.n;

describe("replication on one node", () => {
  it("records nothing and queues nothing while the cluster has one node", async () => {
    const { db, replication } = node();
    const submitted: unknown[] = [];
    replication.attach(async (c) => void submitted.push(c));
    insertWorkspace(db, "wsp_1");
    await settle();
    expect(replication.recording).toBe(false);
    expect(db.isCapturing).toBe(false);
    expect(outbox(db)).toBe(0);
    expect(submitted).toHaveLength(0);
  });

  it("knows whether a membership is a cluster of one", () => {
    expect(isSolo(undefined, "node_a")).toBe(true);
    expect(isSolo({ voters: ["node_a"], witnesses: [], learners: [] }, "node_a")).toBe(true);
    expect(isSolo({ voters: ["node_a"], witnesses: [], learners: ["node_b"] }, "node_a")).toBe(false);
    expect(isSolo({ voters: ["node_a", "node_b"], witnesses: [], learners: [] }, "node_a")).toBe(false);
  });
});

describe("replication with a second node", () => {
  it("collects a write, keeps it in the outbox, and sends it to the primary in order", async () => {
    const { db, replication } = node();
    replication.setActive(true);
    const sent: { seq: number; tables: number }[] = [];
    const submit: SubmitChanges = async (changes, origin) => {
      sent.push({ seq: origin.seq, tables: changes.length });
    };
    replication.attach(submit);
    insertWorkspace(db, "wsp_1");
    await settle();
    insertWorkspace(db, "wsp_2");
    await settle();
    expect(sent.map((s) => s.seq)).toEqual([1, 2]);
    // Sent but not yet applied from the log, so the rows wait in the outbox.
    expect(outbox(db)).toBe(2);
  });

  it("collects what a module writes straight on the connection, after the current turn", async () => {
    const { db, replication } = node();
    replication.setActive(true);
    db.raw()
      .prepare("insert into workspace (id, name, created_at) values (?, ?, ?)")
      .run("wsp_9", "Nine", "x");
    expect(outbox(db)).toBe(0);
    await settle();
    expect(outbox(db)).toBe(1);
  });

  it("applies its own change back from the log without a second copy, and retires the outbox row", async () => {
    const { db, replication, machine } = node();
    replication.setActive(true);
    insertWorkspace(db, "wsp_1");
    await settle();
    const row = db.get<{ seq: number; changes: Uint8Array }>("select seq, changes from raft_outbox") as {
      seq: number;
      changes: Uint8Array;
    };
    const result = machine.apply({
      index: 1,
      term: 1,
      kind: "write",
      data: encodeChanges(Buffer.from(row.changes), { node: "node_a", seq: row.seq }),
    });
    expect(result.ok).toBe(true);
    expect(outbox(db)).toBe(0);
    expect(db.all("select id from workspace")).toEqual([{ id: "wsp_1" }]);
    // Applying a log entry is not itself a local change.
    await settle();
    expect(outbox(db)).toBe(0);
  });

  it("applies another node's change and does not send it back out", async () => {
    const a = node();
    const b = node();
    a.replication.setActive(true);
    b.replication.setActive(true);
    insertWorkspace(a.db, "wsp_1", "From A");
    await settle();
    const row = a.db.get<{ seq: number; changes: Uint8Array }>("select seq, changes from raft_outbox") as {
      seq: number;
      changes: Uint8Array;
    };
    const entry = {
      index: 1,
      term: 1,
      kind: "write" as const,
      data: encodeChanges(Buffer.from(row.changes), { node: "node_a", seq: row.seq }),
    };
    expect(b.machine.apply(entry).ok).toBe(true);
    expect(b.db.get("select name from workspace where id = 'wsp_1'")).toEqual({ name: "From A" });
    await settle();
    expect(outbox(b.db)).toBe(0);
  });

  it("keeps a change it could not send, and sends it when the primary comes back", async () => {
    const { db, replication } = node();
    replication.setActive(true);
    let up = false;
    const seen: number[] = [];
    replication.attach(async (_c, origin) => {
      if (!up) throw new ApiError("unavailable", "No primary.");
      seen.push(origin.seq);
    });
    insertWorkspace(db, "wsp_1");
    await settle();
    expect(seen).toEqual([]);
    expect(replication.pending()).toBe(1);
    up = true;
    await new Promise((r) => setTimeout(r, 80));
    expect(seen).toEqual([1]);
  });

  it("takes back what it applied ahead of the log when the primary refuses the change", async () => {
    const { db, replication } = node();
    replication.setActive(true);
    insertWorkspace(db, "wsp_1");
    await settle();
    replication.attach(async () => {
      throw new ApiError("invalid_input", "That email is already used.");
    });
    insertWorkspace(db, "wsp_2");
    await new Promise((r) => setTimeout(r, 80));
    // The first row had already been collected before the pump started and is refused too: both are undone.
    expect(db.all("select id from workspace")).toEqual([]);
    expect(outbox(db)).toBe(0);
  });

  it("lets the log's order win when two nodes made conflicting changes, and ends the same on both", async () => {
    const a = node();
    const b = node();
    const user = (db: Database, id: string, email: string) =>
      db.run(
        `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values (?, 'N', ?, 1, 'x', 'x')`,
        [id, email],
      );
    const ids = (db: Database) =>
      db.all<{ id: string }>(`select id from "user" order by id`).map((r) => r.id);
    const entryFrom = (m: ReturnType<typeof node>, id: string, index: number) => {
      const row = m.db.get<{ seq: number; changes: Uint8Array }>("select seq, changes from raft_outbox") as {
        seq: number;
        changes: Uint8Array;
      };
      return {
        index,
        term: 1,
        kind: "write" as const,
        data: encodeChanges(Buffer.from(row.changes), { node: id, seq: row.seq }),
      };
    };
    a.replication.setActive(true);
    b.replication.setActive(true);
    // Both made a person with the same email at the same time; the log puts B's first.
    user(a.db, "usr_a", "sam@example.org");
    user(b.db, "usr_b", "sam@example.org");
    a.replication.collect();
    b.replication.collect();
    const fromA = entryFrom(a, "node_a", 2);
    const fromB = entryFrom(b, "node_b", 1);

    // B's own machine knows itself as node_b.
    const machineB = new DirectoryStateMachine(b.db, b.replication, "node_b");
    expect(machineB.apply(fromB).ok).toBe(true);
    expect(machineB.apply(fromA).ok).toBe(false);
    expect(ids(b.db)).toEqual(["usr_b"]);

    // A sees B's entry first: its own row is taken back for it, then A's own entry is refused too.
    expect(a.machine.apply(fromB).ok).toBe(true);
    expect(ids(a.db)).toEqual(["usr_b"]);
    expect(outbox(a.db)).toBe(1);
    expect(a.machine.apply(fromA).ok).toBe(false);
    expect(ids(a.db)).toEqual(["usr_b"]);
    expect(outbox(a.db)).toBe(0);
    await settle();
    expect(outbox(a.db)).toBe(0);
  });
});
