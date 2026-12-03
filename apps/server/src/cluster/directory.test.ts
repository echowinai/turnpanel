import { describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { Directory, DirectoryStateMachine, dir } from "./directory.js";
import { RaftNode } from "./raft/core.js";
import { SqliteRaftStorage } from "./raft/sqlite-storage.js";
import { SimCluster } from "./raft/testing.js";
import type { RaftConfig } from "./raft/types.js";

function node(id: string, sim: SimCluster, config: RaftConfig | undefined) {
  const db = Database.openMemory("cluster");
  const directory = new Directory({ db });
  const raft = new RaftNode({
    id,
    storage: new SqliteRaftStorage(db),
    stateMachine: new DirectoryStateMachine(db),
    clock: sim.clock,
    heartbeatMs: 50,
    electionMinMs: 300,
    electionMaxMs: 600,
    compactAfter: 10,
    keepEntries: 2,
    transport: { send: (to, m) => sim.sendFor(id, to, m) },
    onApplied: (e) => directory.noteApplied(e.index),
  });
  if (config) raft.bootstrapSolo();
  directory.attach(raft);
  sim.attachExternal(id, raft);
  return { db, directory, raft };
}

const workspace = (id: string) =>
  dir.insert("workspace", { id, name: "Studio", created_at: "2026-01-01T00:00:00Z" });

describe("the directory", () => {
  it("applies a write at once on one node and refuses names outside the directory", async () => {
    const sim = new SimCluster();
    const a = node("node_a", sim, { voters: ["node_a"], witnesses: [], learners: [] });
    a.raft.start();
    expect(a.directory.writeSolo([workspace("wsp_1")])).toBe(true);
    expect(a.db.get("select name from workspace")).toEqual({ name: "Studio" });
    expect(() => a.directory.writeSolo([dir.insert("raft_log", { idx: 1 })])).toThrow(
      /not a directory table/,
    );
    expect(() => a.directory.writeSolo([dir.insert("workspace", { nope: 1 })])).toThrow(/no column/);
    expect(() => a.directory.writeSolo([dir.remove("workspace", {})])).toThrow(/condition/);
  });

  it("copies the directory to a node that joins, then keeps it in step", async () => {
    const sim = new SimCluster();
    const a = node("node_a", sim, { voters: ["node_a"], witnesses: [], learners: [] });
    a.raft.start();
    await a.directory.write([workspace("wsp_1")]);
    const b = node("node_b", sim, undefined);
    b.raft.start();
    const added = a.raft.changeConfig((c) => ({ ...c, learners: ["node_b"] }));
    await sim.clock.advance(1000);
    await added;
    expect(b.db.get("select id from workspace")).toEqual({ id: "wsp_1" });
    await a.directory.write([dir.update("workspace", { name: "Renamed" }, { id: "wsp_1" })]);
    await sim.clock.advance(300);
    expect(b.db.get("select name from workspace")).toEqual({ name: "Renamed" });
  });

  it("applies the same failure everywhere and keeps the rest", async () => {
    const sim = new SimCluster();
    const a = node("node_a", sim, { voters: ["node_a"], witnesses: [], learners: [] });
    a.raft.start();
    await a.directory.write([workspace("wsp_1")]);
    const b = node("node_b", sim, undefined);
    b.raft.start();
    const added = a.raft.changeConfig((c) => ({ ...c, learners: ["node_b"] }));
    await sim.clock.advance(500);
    await added;
    await expect(a.directory.write([workspace("wsp_1")])).rejects.toThrow();
    await sim.clock.advance(300);
    expect(b.db.all("select id from workspace")).toHaveLength(1);
    expect(b.raft.status().lastApplied).toBe(a.raft.status().lastApplied);
  });
});
