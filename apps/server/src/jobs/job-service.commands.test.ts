import type { HarnessCommand, PersonRef } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// A harness's slash commands (harnesses.md section 10): `commands.available` is kept as reported, once per change.

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });

let db: Database;
afterEach(() => db?.close());

function setup(opts: { restart?: boolean; idleMs?: number } = {}) {
  db = opts.restart ? db : Database.openMemory("space");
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
      idleTimeoutMs: () => opts.idleMs ?? 600_000,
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
  return { service, harness, read: (id: string) => events.read(id, 0, 1000).events };
}

const compact: HarnessCommand = { name: "compact", source: "harness", description: "Compact the context" };
const review: HarnessCommand = { name: "review", source: "harness", argumentHint: "[what]" };

describe("a job's slash commands", () => {
  it("are recorded when the harness reports them, only when they change, outside any turn", async () => {
    const { service, harness, read } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Hello") });
    expect(service.commands(job.id, undefined, "usr_sam")).toEqual({
      harness: "fake",
      commands: [],
      at: null,
    });
    const s = harness.last;
    s.emit({ kind: "commands.available", data: { commands: [compact] } });
    s.emit({ kind: "commands.available", data: { commands: [compact] } });
    await settle();
    const recorded = read(job.id).filter((e) => e.kind === "commands.available");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.turnId).toBeUndefined();
    s.emit({ kind: "commands.available", data: { commands: [compact, review] } });
    await settle();
    expect(read(job.id).filter((e) => e.kind === "commands.available")).toHaveLength(2);
    const now = service.commands(job.id, undefined, "usr_sam");
    expect(now.commands).toEqual([compact, review]);
    expect(now.at).toBeTruthy();
  });

  it("are offered to a new job of the same harness from the person's own latest, never another person's", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Hello") });
    harness.last.emit({ kind: "commands.available", data: { commands: [review] } });
    await settle();
    expect(service.commands(undefined, "fake", "usr_sam").commands).toEqual([review]);
    expect(service.commands(undefined, "fake", "usr_priya").commands).toEqual([]);
    expect(service.commands(undefined, "other", "usr_sam")).toEqual({
      harness: "other",
      commands: [],
      at: null,
    });
    expect(job.harness).toBe("fake");
  });
});
