import type { JobEventData, PersonRef } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { readTarget } from "../director/public-reads.js";
import { DirectorWaker } from "../director/waker.js";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FAKE_CAPABILITIES, FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// What a Director job gets from the job service (director.md sections 6 and 10): its own TurnPanel tool calls allowed
// without asking, everything else left for its person, and system notes that wake it.

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });
const OPTIONS = [
  { id: "allow-once", label: "Allow once", kind: "allow_once" as const },
  { id: "reject-once", label: "Reject", kind: "reject_once" as const },
];

let db: Database;
afterEach(() => db?.close());

function setup(director: boolean, harness = "pi", steering = false, compaction = false) {
  db = Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_dir", hub);
  const pi = new FakeHarness(harness, { ...FAKE_CAPABILITIES, steering, compaction });
  const service = new JobService({
    spaceId: "spc_dir",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness, model: null }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
    },
    adapter: (id) => (id === harness ? pi : undefined),
    launchFor: async (job) => ({
      spaceId: "spc_dir",
      jobId: job.id,
      user: "m-sam",
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://127.0.0.1:1/mcp?tools=core", token: "tp_job_x" },
      launcher: new HostLauncher(),
      home: "/home/m-sam",
    }),
    isSpaceAdmin: () => false,
    publicRead: (_, __, ___, url) =>
      url === "https://docs.example.org/" ? { jobId: "job_director", reason: "Allowed site" } : undefined,
    isDirectorJob: () => director,
    stopGraceMs: 50,
  });
  const resolved = (jobId: string) =>
    events
      .read(jobId, 0, 1000)
      .events.filter((e) => e.kind === "approval.resolved")
      .map((e) => e.data as JobEventData<"approval.resolved">);
  const ask = (approvalId: string, callId: string, name: string, action: "tool" | "command" | "edit") => {
    pi.last.emit({
      kind: "tool.started",
      data: { callId, name, title: name, category: action === "tool" ? "turnpanel" : "execute", input: {} },
    } as never);
    pi.last.emit({
      kind: "approval.requested",
      data: { approvalId, callId, title: name, detail: "", action, options: OPTIONS },
    });
  };
  return { service, pi, resolved, ask, events, hub };
}

describe("a Director job", () => {
  it("answers only a structured one-time grant, records why and ignores lookalike prose", async () => {
    const { service, pi, resolved } = setup(false);
    const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("Read docs") });
    const data = {
      title: "mcp__turnpanel__web_fetch",
      detail: "https://docs.example.org/",
      options: OPTIONS,
    };
    pi.last.emit({
      kind: "approval.requested",
      data: { ...data, approvalId: "a", [readTarget]: data.detail },
    } as never);
    pi.last.emit({ kind: "approval.requested", data: { ...data, approvalId: "b" } } as never);
    await settle();
    expect(resolved(job.id)).toMatchObject([
      { approvalId: "a", optionId: "allow-once", director: { reason: "Allowed site" } },
    ]);
    await service.closeAll();
  });
  it.each([true, false])(
    "requests a native handoff only between Director turns, Director=%s",
    async (director) => {
      const { service, pi } = setup(director, "pi", false, true);
      const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("Hello") });
      const report = (usedTokens: number) =>
        pi.last.emit({ kind: "context.updated", data: { usedTokens, windowTokens: 100 } });
      report(70);
      await settle();
      expect(pi.last.compacted).toBe(0);
      pi.last.reply("Ready");
      await settle();
      expect(pi.last.compacted).toBe(director ? 1 : 0);
      for (const used of [85, 42, 74]) {
        await service.send(job.id, msg("More"), sam);
        report(used);
        pi.last.reply("Done");
        await settle();
      }
      expect(pi.last.compacted).toBe(director ? 2 : 0);
      report(40);
      report(77);
      await settle();
      expect(pi.last.compacted).toBe(director ? 3 : 0);
    },
  );

  it("has its TurnPanel tool calls allowed and its commands left for its person", async () => {
    const { service, pi, resolved, ask } = setup(true);
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Check my jobs") });
    ask("apr_1", "call_1", "mcp__turnpanel__jobs_list", "tool");
    ask("apr_2", "call_2", "bash", "command");
    await settle();
    expect(pi.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "allow-once" } },
    ]);
    expect(resolved(job.id).map((r) => r.approvalId)).toEqual(["apr_1"]);
    expect(service.get(job.id).status).toBe("waiting");
  });

  it("delivers approvals arriving during launch in the first prompt without a second turn", async () => {
    const { service, pi, events } = setup(true, "pi", true);
    const start = pi.start.bind(pi);
    const gate = Promise.withResolvers<void>();
    pi.start = async (job) => {
      await gate.promise;
      return start(job);
    };
    const job = await service.start(
      { owner: sam.id, createdBy: sam, message: msg("Review my jobs") },
      { background: true },
    );
    for (const id of ["first", "second"])
      service.deliverNote(job.id, {
        noteId: `msg_${id}`,
        kind: "director.events",
        summary: "Review requested",
        agentText: `Approval ${id}`,
      });
    gate.resolve();
    await settle();
    expect(pi.last.sent[0]?.message.text).toMatch(
      /Review my jobs[\s\S]*Approval first[\s\S]*Approval second/,
    );
    const receipts = events
      .read(job.id, 0, 100)
      .events.flatMap((e) => (e.kind === "system.note" && e.data.input === "context" ? [e.data.noteId] : []));
    expect(receipts).toEqual(["msg_first", "msg_second"]);
    pi.last.reply("Reviewed");
    await settle();
    expect(pi.last.sent).toHaveLength(1);
    await service.closeAll();
  });

  it("keeps a wake-up for the next turn when the running harness refuses steering", async () => {
    const { service, pi } = setup(true, "pi", true);
    const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("Hello") });
    pi.last.steer = async () => {
      throw new Error("Turn is finishing");
    };
    service.deliverNote(job.id, {
      noteId: "msg_approval",
      kind: "director.events",
      summary: "Review requested",
      agentText: "Check the release job",
    });
    await settle();
    expect(pi.last.sent).toHaveLength(1);
    pi.last.reply("Ready");
    await settle();
    expect(pi.last.sent).toHaveLength(2);
    expect(pi.last.sent[1]?.message.text).toContain("Check the release job");
  });

  it("does not launch a queued wake while closing a busy Director", async () => {
    const { service, pi } = setup(true);
    const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("Hello") });
    service.deliverNote(job.id, {
      noteId: "msg_pending",
      kind: "director.events",
      summary: "Worker waiting",
      agentText: "Inspect the pending request.",
    });
    await settle();
    await service.closeAll({ serverShutdown: true });
    await settle();
    expect(pi.sessions).toHaveLength(1);
    expect(pi.last.sent).toHaveLength(1);
    expect(service.get(job.id).status).toBe("idle");
  });

  it("is woken by a system note", async () => {
    const { service, pi } = setup(true);
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Hello") });
    pi.last.emit({ kind: "turn.ended", data: { outcome: "completed" } } as never);
    await settle();
    service.deliverNote(job.id, {
      noteId: "msg_note",
      kind: "director.events",
      summary: "A job failed",
      agentText: "Job job_9 failed.",
    });
    await settle();
    expect(pi.last.sent.at(-1)?.message.text).toContain("Job job_9 failed.");
  });
});

describe("another job", () => {
  it("wakes Director only for a real pending request and carries the failure when the harness crashes", async () => {
    const { service, hub, pi, ask, resolved } = setup(false, "cursor");
    const notes: string[] = [];
    const waker = new DirectorWaker({
      hub,
      notifications: { observe: () => () => {} },
      director: {
        active: () => ({ spaceId: "spc_director", jobId: "job_director", heartbeatMinutes: null }),
        enabledPeople: () => [sam.id],
      },
      job: (_, id) => service.get(id),
      autoAllowing: (_, id, requestId) => service.autoAllowing(id, requestId),
      requestOpen: (_, id, requestId) => Boolean(service.pendingRequest(id, requestId)),
      deliver: (_, __, note) => notes.push(note.agentText),
      liveWork: () => false,
    });
    waker.start();
    try {
      const job = await service.start({
        owner: sam.id,
        createdBy: sam,
        message: msg("Review the docs"),
        permissionMode: "accept-edits",
        origin: { kind: "director", directorJobId: "job_director" },
      });
      ask("apr_edit", "call_edit", "write", "edit");
      await settle();
      expect(resolved(job.id)).toHaveLength(1);
      expect(notes).toHaveLength(0);
      ask("apr_cmd", "call_cmd", "test", "command");
      await settle();
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("requestId apr_cmd");
      pi.last.crash();
      await settle();
      expect(notes).toHaveLength(2);
      expect(notes[1]).toContain("failed");
    } finally {
      waker.stop();
      await service.closeAll();
    }
  });

  it("leaves its TurnPanel tool calls for a person", async () => {
    const { service, pi, resolved, ask } = setup(false);
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Check my jobs") });
    ask("apr_1", "call_1", "mcp__turnpanel__jobs_list", "tool");
    await settle();
    expect(pi.last.answers).toEqual([]);
    expect(resolved(job.id)).toEqual([]);
  });
});
