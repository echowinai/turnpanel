import type { Job, PersonRef } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import type { HarnessEvent } from "../harnesses/types.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// A harness's background tasks (jobs.md section 3, "Background tasks"): `task.updated` events become `Job.tasks`.

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });

let db: Database;
afterEach(() => db?.close());

function setup(opts: { restart?: boolean; idleMs?: number } = {}) {
  db = opts.restart ? db : Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_alpha", hub);
  const harness = new FakeHarness();
  const summaries: { id: string; tasks?: { taskId: string; status: string }[] }[] = [];
  hub.tap((topic, raw) => {
    const m = raw as { type: string; job?: (typeof summaries)[number] };
    if (topic === "space:spc_alpha:jobs" && m.type === "job.updated" && m.job) summaries.push(m.job);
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
  return { service, harness, summaries, read: (id: string) => events.read(id, 0, 1000).events };
}

const task = (
  taskId: string,
  status: "running" | "done" | "failed" | "stopped",
  extra: Record<string, unknown> = {},
): HarnessEvent => ({
  kind: "task.updated",
  data: { taskId, kind: "shell", title: `Task ${taskId}`, status, ...extra },
});

const brief = (job: Job) =>
  (job.tasks ?? []).map((t) => `${t.taskId}:${t.status}${t.endedAt ? ":ended" : ""}`);

async function started(opts: { idleMs?: number } = {}) {
  const t = setup(opts);
  const job = await t.service.start({ owner: "usr_sam", createdBy: sam, message: msg("Watch the build") });
  return { ...t, job, s: t.harness.last };
}

describe("a job's background tasks", () => {
  it("lists a running task on the job, keeps the latest report per task, and tells the job stream", async () => {
    const { service, job, s, read, summaries } = await started();
    expect(service.get(job.id).tasks).toBeUndefined();
    s.emit(task("b1", "running", { callId: "toolu_1", command: "npm run watch" }));
    await settle();
    const running = service.get(job.id).tasks?.[0];
    expect(running).toMatchObject({
      taskId: "b1",
      kind: "shell",
      title: "Task b1",
      status: "running",
      callId: "toolu_1",
    });
    expect(running?.startedAt).toBeTruthy();
    expect(running?.endedAt).toBeUndefined();
    expect(summaries.at(-1)).toMatchObject({
      id: job.id,
      updatedAt: service.get(job.id).updatedAt,
      tasks: [{ taskId: "b1", status: "running" }],
    });

    s.emit(task("b1", "done", { exitCode: 0, summary: "Finished" }));
    await settle();
    const ended = service.get(job.id).tasks;
    expect(ended).toHaveLength(1);
    expect(ended?.[0]).toMatchObject({ status: "done", callId: "toolu_1", startedAt: running?.startedAt });
    expect(ended?.[0]?.endedAt).toBeTruthy();
    expect(summaries.at(-1)?.tasks?.map((t) => t.status)).toEqual(["done"]);
    // Every report is stored, for anyone reading the events.
    expect(read(job.id).filter((e) => e.kind === "task.updated")).toHaveLength(2);
    // jobs.list carries them too.
    expect(brief(service.list({ includeArchived: false, limit: 10 }).items[0] as Job)).toEqual([
      "b1:done:ended",
    ]);
  });

  it("drops ended tasks when a new turn starts and keeps the running ones", async () => {
    const { service, job, s } = await started();
    s.emit(task("a", "running"));
    s.emit(task("b", "running"));
    s.emit(task("a", "done"));
    s.reply("Started");
    await settle();
    expect(brief(service.get(job.id))).toEqual(["a:done:ended", "b:running"]);

    await service.send(job.id, msg("Again"), sam);
    await settle();
    expect(brief(service.get(job.id))).toEqual(["b:running"]);
  });

  it("keeps at most ten tasks, dropping the oldest ended ones first", async () => {
    const { service, job, s } = await started();
    for (let i = 1; i <= 12; i++) {
      s.emit(task(`t${i}`, "running"));
      s.emit(task(`t${i}`, "done"));
    }
    await settle();
    const ids = (service.get(job.id).tasks ?? []).map((t) => t.taskId);
    expect(ids).toEqual(["t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10", "t11", "t12"]);
  });

  it("reports every running task stopped when the harness process ends", async () => {
    const { service, job, s, read } = await started();
    s.emit(task("b1", "running"));
    s.emit(task("b2", "running"));
    s.emit(task("b2", "done"));
    s.reply("Started");
    await settle();
    await s.close();
    await settle();
    expect(brief(service.get(job.id))).toEqual(["b1:stopped:ended", "b2:done:ended"]);
    expect(
      read(job.id).flatMap((e) =>
        e.kind === "task.updated" && e.data.status === "stopped" ? [e.data.taskId] : [],
      ),
    ).toEqual(["b1"]);
  });

  it("reports them stopped when the process crashes", async () => {
    const { service, job, s } = await started();
    s.emit(task("b1", "running"));
    await settle();
    s.crash();
    await settle();
    expect(brief(service.get(job.id))).toEqual(["b1:stopped:ended"]);
  });

  it("reports them stopped when TurnPanel restarts while they ran", async () => {
    const { job, s } = await started();
    s.emit(task("b1", "running"));
    await settle();
    const { service } = setup({ restart: true });
    expect(brief(service.get(job.id))).toEqual(["b1:stopped:ended"]);
  });

  it("keeps the harness process while it runs background work, and releases it once the work ends", async () => {
    const { service, job, s } = await started({ idleMs: 20 });
    s.emit(task("b1", "running"));
    s.reply("Waiting for the build");
    await settle();
    await new Promise((r) => setTimeout(r, 70));
    expect(s.closed).toBe(false);
    expect(service.get(job.id).status).toBe("idle");
    s.emit(task("b1", "done"));
    await settle();
    await new Promise((r) => setTimeout(r, 70));
    expect(s.closed).toBe(true);
  });

  it("keeps the process through a new sign-in while background work runs, then the next message gets a new one", async () => {
    const { service, harness, job, s } = await started({ idleMs: 20 });
    s.emit(task("b1", "running"));
    s.reply("Waiting for the build");
    await settle();
    service.harnessSignedIn("usr_sam", "fake");
    await settle();
    // The work the job waits on isn't killed by the sign-in.
    expect(s.closed).toBe(false);
    s.emit(task("b1", "done"));
    await settle();
    await new Promise((r) => setTimeout(r, 70));
    // With no turn to end, the idle release is what lets go of the process that holds the old credential.
    expect(s.closed).toBe(true);
    await service.send(job.id, msg("how did it go?"), sam);
    expect(harness.last).not.toBe(s);
    expect(harness.last.launch.resumeFrom).toBe(`session-${job.id}`);
  });

  it("keeps it for a scheduled wake-up only until a while after it was due", async () => {
    const { job, s } = await started({ idleMs: 20 });
    const wake = (dueAt: string): HarnessEvent => ({
      kind: "task.updated",
      data: {
        taskId: "wakeup:toolu_w",
        kind: "wakeup",
        title: "Scheduled wake-up",
        status: "running",
        dueAt,
      },
    });
    s.emit(wake(new Date(Date.now() + 60_000).toISOString()));
    s.reply("See you in a minute");
    await settle();
    await new Promise((r) => setTimeout(r, 70));
    expect(s.closed).toBe(false);
    s.emit(wake(new Date(Date.now() - 6 * 60_000).toISOString()));
    await settle();
    await new Promise((r) => setTimeout(r, 70));
    expect(s.closed).toBe(true);
    void job;
  });

  it("stops a running task through the harness, and refuses what it can't stop", async () => {
    const { service, job, s } = await started();
    s.emit(task("b1", "running", { command: "npm run serve" }));
    s.emit({
      kind: "task.updated",
      data: { taskId: "wakeup:toolu_w", kind: "wakeup", title: "Scheduled wake-up", status: "running" },
    });
    await settle();
    expect(service.get(job.id).tasks?.[0]?.command).toBe("npm run serve");
    await service.stopTask(job.id, "b1");
    expect(s.stoppedTasks).toEqual(["b1"]);
    await expect(service.stopTask(job.id, "wakeup:toolu_w")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(service.stopTask(job.id, "nope")).rejects.toMatchObject({ code: "not_found" });
  });
});

// A turn the harness starts by itself (jobs.md section 3, "Turns a harness starts by itself", ticket #61): the job
// runs from its first output until the harness ends it, as for a turn a person started.
describe("a turn the harness starts by itself", () => {
  const own = (turnId: string): HarnessEvent => ({ kind: "harness.turn_started", turnId, data: {} });

  it("runs the job from its start to its end, through the gaps between calls, and tells the job stream", async () => {
    const { service, job, s, read, summaries } = await started();
    s.emit(task("b1", "running", { command: "npm run build" }));
    s.reply("Building in the background");
    await settle();
    expect(service.get(job.id).status).toBe("idle");
    // The build ended and woke Claude Code, which works on it by itself.
    s.emit(task("b1", "done"));
    s.emit(own("trn_self"));
    await settle();
    expect(service.get(job.id).status).toBe("running");
    s.emit({
      kind: "tool.started",
      data: { callId: "c1", name: "Bash", title: "npm test", category: "execute", input: {} },
    });
    s.emit({ kind: "tool.ended", data: { callId: "c1", status: "ok" } });
    await settle();
    // Between one call's end and the next call nothing has ended the turn.
    expect(service.get(job.id).status).toBe("running");
    s.emit({
      kind: "tool.started",
      data: { callId: "c2", name: "Bash", title: "npm run lint", category: "execute", input: {} },
    });
    s.emit({ kind: "tool.ended", data: { callId: "c2", status: "ok" } });
    s.emit({ kind: "message.assistant", data: { messageId: "m_self", text: "The build passed." } });
    await settle();
    expect(service.get(job.id).status).toBe("running");
    s.emit({ kind: "turn.ended", turnId: "trn_self", data: { outcome: "done" } });
    await settle();
    expect(service.get(job.id).status).toBe("idle");

    const events = read(job.id);
    const turn = events.filter((e) => e.turnId === "trn_self").map((e) => e.kind);
    expect(turn[0]).toBe("turn.started");
    expect(turn.at(-1)).toBe("turn.ended");
    expect(turn).toContain("tool.started");
    const opened = events.find((e) => e.kind === "turn.started" && e.turnId === "trn_self");
    // Started by whoever started the work it carries on, with no message of its own.
    expect(opened?.data).toMatchObject({ by: sam });
    expect(events.filter((e) => e.kind === "message.user")).toHaveLength(1);
    // A new turn drops the tasks that had ended.
    expect(service.get(job.id).tasks ?? []).toEqual([]);
    const statuses = events
      .filter((e) => e.kind === "job.status")
      .map((e) => (e.data as { status: string }).status);
    expect(statuses.slice(-2)).toEqual(["running", "idle"]);
    expect(summaries.length).toBeGreaterThan(0);
  });

  it("needs the person for a request it makes, and runs again once answered", async () => {
    const { service, job, s } = await started();
    s.reply("Waiting for the wake-up");
    await settle();
    s.emit(own("trn_self"));
    s.emit({
      kind: "approval.requested",
      data: {
        approvalId: "apr_self",
        title: "Run npm publish",
        detail: "in /work",
        options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
      },
    });
    await settle();
    expect(service.get(job.id).status).toBe("waiting");
    await service.respond(job.id, "apr_self", { kind: "approval", optionId: "allow" }, sam);
    expect(service.get(job.id).status).toBe("running");
    s.emit({ kind: "turn.ended", data: { outcome: "done" } });
    await settle();
    expect(service.get(job.id).status).toBe("idle");
  });

  it("holds a message sent meanwhile until it ends", async () => {
    const { service, job, s } = await started();
    s.reply("Done for now");
    await settle();
    s.emit(own("trn_self"));
    await settle();
    expect(await service.send(job.id, msg("And the docs?"), sam)).toBe("queued");
    expect(s.sent).toHaveLength(1);
    s.emit({ kind: "turn.ended", data: { outcome: "done" } });
    await settle();
    expect(s.sent.map((m) => m.message.text)).toEqual(["Watch the build", "And the docs?"]);
    expect(service.get(job.id).status).toBe("running");
  });

  it("can be stopped", async () => {
    const { service, job, s } = await started();
    s.reply("Done for now");
    await settle();
    s.emit(own("trn_self"));
    await settle();
    await service.stop(job.id);
    await settle();
    expect(s.stopped).toBe(1);
    expect(service.get(job.id).status).toBe("idle");
  });

  it("is ignored while a turn of the job service's is open", async () => {
    const { service, job, s, read } = await started();
    s.emit(own("trn_self"));
    await settle();
    expect(read(job.id).filter((e) => e.kind === "turn.started")).toHaveLength(1);
    s.reply("Done");
    await settle();
    expect(service.get(job.id).status).toBe("idle");
  });
});
