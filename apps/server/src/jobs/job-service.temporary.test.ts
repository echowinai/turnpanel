import type { PersonRef } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// Temporary jobs (jobs.md section 3): they archive themselves once their turn has settled.

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });

let db: Database;
afterEach(() => db?.close());

function setup(restart = false) {
  db = restart ? db : Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_alpha", hub);
  const harness = new FakeHarness();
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
  return { service, harness, read, hub };
}

describe("a temporary job", () => {
  it("archives itself when its turn is done, and says why", async () => {
    const { service, harness, read } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Tidy up"),
      temporary: true,
      origin: { kind: "app", appId: "app_reading" },
    });
    expect(service.get(job.id)).toMatchObject({
      temporary: true,
      origin: { kind: "app", appId: "app_reading" },
    });
    harness.last.reply("Done.");
    await settle();
    const after = service.get(job.id);
    expect(after.status).toBe("idle");
    expect(after.archivedAt).not.toBeNull();
    expect(read(job.id).find((e) => e.kind === "job.archived")?.data).toEqual({
      by: sam,
      reason: "temporary",
    });
  });

  it("stays while it waits on an approval, and archives once that is answered and the turn ends", async () => {
    const { service, harness } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Clean"),
      temporary: true,
    });
    harness.last.emit({
      kind: "approval.requested",
      data: {
        approvalId: "apr_1",
        title: "Run rm -rf build",
        detail: "in /work",
        options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
      },
    });
    await settle();
    expect(service.get(job.id)).toMatchObject({ status: "waiting", archivedAt: null });
    await service.respond(job.id, "apr_1", { kind: "approval", optionId: "allow" }, sam);
    await settle();
    expect(service.get(job.id).archivedAt).toBeNull();
    harness.last.reply("Done.");
    await settle();
    expect(service.get(job.id).archivedAt).not.toBeNull();
  });

  it("archives when the turn fails", async () => {
    const { service, harness } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Go"),
      temporary: true,
    });
    harness.last.emit({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "boom", message: "It broke", retryable: false } },
    });
    await settle();
    expect(service.get(job.id).status).toBe("failed");
    expect(service.get(job.id).archivedAt).not.toBeNull();
  });

  it("archives when it is stopped", async () => {
    const { service } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Go"),
      temporary: true,
    });
    await service.stop(job.id);
    await settle();
    expect(service.get(job.id).archivedAt).not.toBeNull();
  });

  it("archives one a restart cut off, and leaves an ordinary job alone", async () => {
    const first = setup();
    const temp = await first.service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Go"),
      temporary: true,
    });
    const plain = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("Go") });
    const second = setup(true);
    await settle();
    expect(second.service.get(temp.id).status).toBe("interrupted");
    expect(second.service.get(temp.id).archivedAt).not.toBeNull();
    expect(second.service.get(plain.id).archivedAt).toBeNull();
  });

  it("leaves an ordinary job unarchived when it is done", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Go") });
    harness.last.reply("Done.");
    await settle();
    expect(service.get(job.id).archivedAt).toBeNull();
  });
});

describe("job.status for an app's jobs", () => {
  it("is published to the app, for the owner, on each status change; other jobs publish nothing", async () => {
    const { service, harness, hub } = setup();
    const heard: { topic: string; event: unknown }[] = [];
    hub.tap((topic, event) => {
      if (topic === "space:spc_alpha:apps") heard.push({ topic, event });
    });
    await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Plain") });
    expect(heard).toEqual([]);
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Mine"),
      origin: { kind: "app", appId: "app_reading" },
    });
    harness.last.reply("Done.");
    await settle();
    const events = heard.map((h) => h.event) as {
      appId: string;
      topic: string;
      personId: string;
      data: { jobId: string; status: string };
    }[];
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e).toMatchObject({ appId: "app_reading", topic: "job.status", personId: "usr_sam" });
      expect(e.data.jobId).toBe(job.id);
    }
    expect(events.at(-1)?.data.status).toBe("idle");
  });
});
