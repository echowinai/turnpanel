import { describe, expect, it } from "vitest";
import { SimCluster } from "./testing.js";
import type { RaftConfig } from "./types.js";

const three: RaftConfig = { voters: ["a", "b", "c"], witnesses: [], learners: [] };

function trio(): SimCluster {
  const sim = new SimCluster();
  for (const id of three.voters) sim.add(id, three);
  sim.start();
  return sim;
}

async function elected(sim: SimCluster) {
  await sim.clock.advance(3000);
  const leaders = sim.leaders();
  expect(leaders).toHaveLength(1);
  return leaders[0] as NonNullable<(typeof leaders)[number]>;
}

async function write(sim: SimCluster, via: string, value: string) {
  const p = sim.node(via).raft.propose("write", value);
  await sim.clock.advance(200);
  return p;
}

describe("Raft election", () => {
  it("elects exactly one primary and every node agrees who it is", async () => {
    const sim = trio();
    const leader = await elected(sim);
    for (const n of sim.nodes.values()) expect(n.raft.leaderId()).toBe(leader.id);
  });

  it("replicates a write to every node in the same order", async () => {
    const sim = trio();
    const leader = await elected(sim);
    await write(sim, leader.id, "one");
    await write(sim, leader.id, "two");
    await sim.clock.advance(500);
    for (const n of sim.nodes.values()) expect(n.sm.values).toEqual(["one", "two"]);
  });

  it("refuses a write on a follower and says who the primary is", async () => {
    const sim = trio();
    const leader = await elected(sim);
    const follower = [...sim.nodes.values()].find((n) => n.id !== leader.id);
    await expect(follower?.raft.propose("write", "x")).rejects.toMatchObject({
      code: "not_leader",
      leader: leader.id,
    });
  });
});

describe("Raft failover and catch-up", () => {
  it("elects a new primary when the primary is lost, and the old one catches up on return", async () => {
    const sim = trio();
    const first = await elected(sim);
    await write(sim, first.id, "before");
    const others = three.voters.filter((v) => v !== first.id);
    sim.partition([first.id], others);
    await sim.clock.advance(3000);
    const second = sim.leaders().find((n) => n.id !== first.id);
    expect(second).toBeDefined();
    await write(sim, (second as NonNullable<typeof second>).id, "during");
    sim.heal();
    await sim.clock.advance(3000);
    expect(sim.leaders()).toHaveLength(1);
    for (const n of sim.nodes.values()) expect(n.sm.values).toEqual(["before", "during"]);
  });

  it("brings a follower that missed many entries up to date", async () => {
    const sim = trio();
    const leader = await elected(sim);
    const lagger = three.voters.find((v) => v !== leader.id) as string;
    sim.partition(
      [lagger],
      three.voters.filter((v) => v !== lagger),
    );
    for (let i = 0; i < 10; i += 1) await write(sim, leader.id, `w${i}`);
    expect(sim.node(lagger).sm.values).toEqual([]);
    sim.heal();
    await sim.clock.advance(1000);
    expect(sim.node(lagger).sm.values).toHaveLength(10);
    expect(sim.node(lagger).sm.values).toEqual(sim.node(leader.id).sm.values);
  });
});

describe("Raft partitions", () => {
  it("never lets both halves act as primary, and discards what the minority could not commit", async () => {
    const sim = trio();
    const old = await elected(sim);
    const rest = three.voters.filter((v) => v !== old.id);
    sim.partition([old.id], rest);
    const stranded = old.raft.propose("write", "lost").catch((e: Error) => e);
    await sim.clock.advance(3000);
    // The isolated primary noticed it has no majority and stopped acting as primary.
    expect(old.raft.isLeader()).toBe(false);
    expect(await stranded).toMatchObject({ code: "lost_leadership" });
    const winner = sim.leaders();
    expect(winner).toHaveLength(1);
    await write(sim, (winner[0] as NonNullable<(typeof winner)[0]>).id, "kept");
    sim.heal();
    await sim.clock.advance(3000);
    for (const n of sim.nodes.values()) expect(n.sm.values).toEqual(["kept"]);
  });

  it("keeps the role when its own process stalls past the election time and the replies are still unread", async () => {
    const sim = trio();
    const leader = await elected(sim);
    const term = leader.raft.status().term;
    await sim.clock.stall(1500);
    await sim.clock.advance(1000);
    expect(leader.raft.isLeader()).toBe(true);
    expect(leader.raft.status().term).toBe(term);
    expect(sim.leaders()).toHaveLength(1);
    // A primary that really lost its majority still stops, one beat later.
    sim.partition(
      [leader.id],
      three.voters.filter((v) => v !== leader.id),
    );
    await sim.clock.stall(1500);
    await sim.clock.advance(1000);
    expect(leader.raft.isLeader()).toBe(false);
  });

  it("still steps down when cut off on a machine that runs late on every beat", async () => {
    const sim = trio();
    const leader = await elected(sim);
    sim.partition(
      [leader.id],
      three.voters.filter((v) => v !== leader.id),
    );
    // Every heartbeat fires late; only one check in a row may be put off, so it can't stay primary.
    for (let i = 0; i < 6; i++) await sim.clock.stall(1500);
    expect(leader.raft.isLeader()).toBe(false);
  });

  it("does not disturb a healthy primary when a cut-off node returns (pre-vote)", async () => {
    const sim = trio();
    const leader = await elected(sim);
    const odd = three.voters.find((v) => v !== leader.id) as string;
    sim.partition(
      [odd],
      three.voters.filter((v) => v !== odd),
    );
    await sim.clock.advance(10_000);
    const term = leader.raft.status().term;
    sim.heal();
    await sim.clock.advance(3000);
    expect(leader.raft.isLeader()).toBe(true);
    expect(leader.raft.status().term).toBe(term);
  });
});

describe("Raft snapshots and membership", () => {
  it("sends a snapshot to a follower behind the compacted log", async () => {
    const sim = trio();
    const leader = await elected(sim);
    const lagger = three.voters.find((v) => v !== leader.id) as string;
    sim.partition(
      [lagger],
      three.voters.filter((v) => v !== lagger),
    );
    for (let i = 0; i < 60; i += 1) await write(sim, leader.id, `w${i}`);
    expect(leader.raft.status().snapshotIndex).toBeGreaterThan(0);
    sim.heal();
    await sim.clock.advance(1500);
    expect(sim.node(lagger).sm.values).toHaveLength(60);
    expect(sim.node(lagger).raft.status().snapshotIndex).toBeGreaterThan(0);
  });

  it("adds a learner with no state, gives it a snapshot, then a vote", async () => {
    const sim = trio();
    const leader = await elected(sim);
    for (let i = 0; i < 5; i += 1) await write(sim, leader.id, `w${i}`);
    const fresh = sim.add("d", undefined);
    fresh.raft.start();
    const added = leader.raft.changeConfig((c) => ({ ...c, learners: [...c.learners, "d"] }));
    await sim.clock.advance(1000);
    await added;
    expect(fresh.sm.values).toHaveLength(5);
    const promoted = leader.raft.changeConfig((c) => ({
      ...c,
      voters: [...c.voters, "d"],
      learners: c.learners.filter((l) => l !== "d"),
    }));
    await sim.clock.advance(1000);
    await promoted;
    await write(sim, leader.id, "after");
    await sim.clock.advance(500);
    expect(fresh.sm.values.at(-1)).toBe("after");
    expect(fresh.raft.status().config?.voters).toContain("d");
  });

  it("refuses to change two nodes at once", async () => {
    const sim = trio();
    const leader = await elected(sim);
    await expect(leader.raft.changeConfig((c) => ({ ...c, learners: ["x", "y"] }))).rejects.toMatchObject({
      code: "invalid_config",
    });
  });

  it("removes a node, which then stops taking part", async () => {
    const sim = trio();
    const leader = await elected(sim);
    const gone = three.voters.find((v) => v !== leader.id) as string;
    const done = leader.raft.changeConfig((c) => ({ ...c, voters: c.voters.filter((v) => v !== gone) }));
    await sim.clock.advance(1000);
    await done;
    await sim.clock.advance(1000);
    expect(sim.node(gone).raft.status().role).toBe("removed");
  });

  it("never elects a witness as primary, but counts its vote", async () => {
    const sim = new SimCluster();
    const config: RaftConfig = { voters: ["a", "b", "w"], witnesses: ["w"], learners: [] };
    for (const id of config.voters) sim.add(id, config);
    sim.start();
    await sim.clock.advance(3000);
    const first = sim.leaders()[0];
    expect(first?.id).not.toBe("w");
    // Lose the other real node: only the witness is left with it, so nobody may lead.
    const other = ["a", "b"].find((x) => x !== first?.id) as string;
    sim.partition(
      [other],
      ["a", "b", "w"].filter((x) => x !== other),
    );
    await sim.clock.advance(3000);
    expect(sim.leaders().map((l) => l.id)).toEqual([first?.id]);
    sim.partition([first?.id as string], ["w"]);
    await sim.clock.advance(5000);
    expect(sim.leaders()).toHaveLength(0);
  });

  it("recovers a two-node cluster on one node when an administrator confirms", async () => {
    const sim = new SimCluster();
    const config: RaftConfig = { voters: ["a", "b"], witnesses: [], learners: [] };
    sim.add("a", config);
    sim.add("b", config);
    sim.start();
    await sim.clock.advance(3000);
    const survivor = sim.leaders()[0] ?? sim.node("a");
    const lost = survivor.id === "a" ? "b" : "a";
    sim.partition([lost], [survivor.id]);
    await sim.clock.advance(3000);
    expect(sim.leaders()).toHaveLength(0);
    await expect(survivor.raft.propose("write", "waits")).rejects.toMatchObject({ code: "no_primary" });
    survivor.raft.recoverAsSole();
    await sim.clock.advance(500);
    await write(sim, survivor.id, "alone");
    expect(survivor.sm.values).toContain("alone");
  });

  it("hands the primary role to the preferred node when it is healthy", async () => {
    const sim = new SimCluster();
    for (const id of three.voters) sim.add(id, three, { preferred: () => "c", preferredHandoverMs: 500 });
    sim.start();
    await sim.clock.advance(8000);
    expect(sim.leaders().map((l) => l.id)).toEqual(["c"]);
  });
});

describe("Raft solo mode", () => {
  it("applies a write at once and writes nothing to the log", async () => {
    const sim = new SimCluster();
    const solo = sim.add("a", { voters: ["a"], witnesses: [], learners: [] });
    solo.raft.start();
    expect(solo.raft.isLeader()).toBe(true);
    await solo.raft.propose("write", "x");
    expect(solo.sm.values).toEqual(["x"]);
    expect(solo.storage.lastIndex()).toBe(0);
  });

  it("grows from one node to two without losing what was written alone", async () => {
    const sim = new SimCluster();
    const solo = sim.add("a", { voters: ["a"], witnesses: [], learners: [] });
    solo.raft.start();
    await solo.raft.propose("write", "one");
    await solo.raft.propose("write", "two");
    const second = sim.add("b", undefined);
    second.raft.start();
    const joined = solo.raft.changeConfig((c) => ({ ...c, learners: ["b"] }));
    await sim.clock.advance(1000);
    await joined;
    expect(second.sm.values).toEqual(["one", "two"]);
    await solo.raft.propose("write", "three");
    await sim.clock.advance(500);
    expect(second.sm.values).toEqual(["one", "two", "three"]);
  });
});
