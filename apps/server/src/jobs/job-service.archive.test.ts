import type { PersonRef } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import type { SubagentRef } from "../harnesses/types.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// Archiving a job takes its sub-agents with it, all the way down, and restoring it brings back those that went
// with it (jobs.md section 5, "Sub-agents follow their job").

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });

let db: Database;
afterEach(() => db?.close());

function setup() {
  db = Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_alpha", hub);
  const harness = new FakeHarness();
  const published: { type: string; job?: { id: string; archivedAt: string | null } }[] = [];
  hub.tap((topic, raw) => {
    if (topic === "space:spc_alpha:jobs") published.push(raw as (typeof published)[number]);
  });
  const service = new JobService({
    spaceId: "spc_alpha",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "fake", model: "fake-large" }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
    },
    adapter: (id) => (id === harness.id ? harness : undefined),
    launchFor: async (job) => ({
      spaceId: "spc_alpha",
      jobId: job.id,
      user: "m-sam",
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_alpha", token: "tp_job_x" },
      launcher: new HostLauncher(),
      home: "/home/m-sam",
    }),
    isSpaceAdmin: () => false,
    stopGraceMs: 50,
  });
  const read = (id: string) => events.read(id, 0, 1000).events;
  const active = () => service.list({ includeArchived: false, limit: 100 }).items.map((j) => j.id);
  const archived = (id: string) => service.get(id).archivedAt !== null;
  return { service, harness, read, active, archived, published };
}

/** A job with a sub-agent that has its own sub-agent, all finished. */
async function family() {
  const t = setup();
  const root = await t.service.start({ owner: "usr_sam", createdBy: sam, message: msg("Plan the trip") });
  t.harness.last.reply("Planned.");
  const child = await t.service.start({
    owner: "usr_sam",
    createdBy: sam,
    message: msg("Find trains"),
    parentJobId: root.id,
  });
  t.harness.last.reply("Found.");
  const grandchild = await t.service.start({
    owner: "usr_sam",
    createdBy: sam,
    message: msg("Compare fares"),
    parentJobId: child.id,
  });
  t.harness.last.reply("Compared.");
  await settle();
  return { ...t, root, child, grandchild };
}

describe("archiving a job with sub-agents", () => {
  it("archives every sub-agent under it, recursively, and tells the job list of each", async () => {
    const { service, root, child, grandchild, active, read, published } = await family();
    await service.archive(root.id, sam, false);
    expect(active()).toEqual([]);
    const all = service.list({ includeArchived: true, limit: 100 }).items;
    expect(
      all
        .filter((j) => j.archivedAt)
        .map((j) => j.id)
        .sort(),
    ).toEqual([root.id, child.id, grandchild.id].sort());
    expect(read(root.id).find((e) => e.kind === "job.archived")?.data).toEqual({ by: sam });
    expect(read(grandchild.id).find((e) => e.kind === "job.archived")?.data).toEqual({
      by: sam,
      withJobId: root.id,
    });
    for (const id of [root.id, child.id, grandchild.id]) {
      expect(published.some((p) => p.type === "job.updated" && p.job?.id === id && p.job.archivedAt)).toBe(
        true,
      );
    }
  });

  it("archives only the sub-agent when that is what's archived", async () => {
    const { service, root, child, grandchild, archived } = await family();
    await service.archive(grandchild.id, sam, false);
    expect([archived(root.id), archived(child.id), archived(grandchild.id)]).toEqual([false, false, true]);
    await service.archive(child.id, sam, false);
    expect([archived(root.id), archived(child.id), archived(grandchild.id)]).toEqual([false, true, true]);
  });

  it("stops a sub-agent that is still running, rather than leaving it going unseen", async () => {
    const { service, harness, archived } = setup();
    const root = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Plan the trip") });
    harness.last.reply("Planned.");
    const child = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Find trains"),
      parentJobId: root.id,
    });
    await settle();
    const session = harness.last;
    expect(service.get(child.id).status).toBe("running");
    await service.archive(root.id, sam, false);
    await settle();
    expect(archived(child.id)).toBe(true);
    expect(session.closed).toBe(true);
    expect(service.get(child.id).status).toBe("idle");
  });

  it("archives a harness's own sub-agents along with the job that ran them", async () => {
    const { service, harness, archived } = setup();
    const root = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Check the docs") });
    const helper: SubagentRef = { key: "toolu_1", callId: "toolu_1", title: "Find the release notes" };
    harness.last.emit({
      kind: "message.user",
      data: { messageId: "m_sub", text: "Look in /work/docs.", attachments: [] },
      subagent: helper,
    });
    await settle();
    const agent = service.list({ includeArchived: false, parentJobId: root.id, limit: 10 }).items[0];
    expect(agent?.origin?.kind).toBe("harness_subagent");
    if (!agent) return;
    await service.archive(root.id, sam, false);
    await settle();
    expect(archived(agent.id)).toBe(true);
    expect(service.get(agent.id).status).not.toBe("running");
    await service.archive(root.id, sam, true);
    expect(archived(agent.id)).toBe(false);
  });

  it("leaves a fork of the job alone", async () => {
    const { service, harness, archived } = setup();
    const root = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Plan the trip") });
    harness.last.reply("Planned.");
    await settle();
    const fork = await service.fork(root.id, { owner: "usr_sam", createdBy: sam });
    await service.archive(root.id, sam, false);
    expect(archived(root.id)).toBe(true);
    expect(archived(fork.id)).toBe(false);
  });
});

describe("restoring a job with sub-agents", () => {
  it("restores the sub-agents archived along with it", async () => {
    const { service, root, child, grandchild, active, read } = await family();
    await service.archive(root.id, sam, false);
    await service.archive(root.id, sam, true);
    expect(active().sort()).toEqual([root.id, child.id, grandchild.id].sort());
    expect(read(child.id).at(-1)?.kind).toBe("job.unarchived");
  });

  it("keeps a sub-agent archived that someone archived on its own beforehand, with what went with it", async () => {
    const { service, root, child, grandchild, archived } = await family();
    await service.archive(child.id, sam, false);
    await service.archive(root.id, sam, false);
    await service.archive(root.id, sam, true);
    expect([archived(root.id), archived(child.id), archived(grandchild.id)]).toEqual([false, true, true]);
    // Restoring the sub-agent then brings back what was archived along with it.
    await service.archive(child.id, sam, true);
    expect([archived(child.id), archived(grandchild.id)]).toEqual([false, false]);
  });

  it("changes nothing when an archived job is archived again", async () => {
    const { service, root, child, read } = await family();
    await service.archive(root.id, sam, false);
    await service.archive(child.id, sam, false);
    expect(read(child.id).filter((e) => e.kind === "job.archived")).toHaveLength(1);
    await service.archive(root.id, sam, true);
    expect(service.get(child.id).archivedAt).toBeNull();
  });
});
