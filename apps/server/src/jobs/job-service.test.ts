import { ApiError, type Job, type PersonRef, readSystemNote } from "@turnpanel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GithubDeviceFlow } from "../github/device.js";
import { requestGithubSignIn } from "../github/job-sign-in.js";
import { HostLauncher } from "../harnesses/host-launcher.js";
import type { HarnessSession, JobLaunch } from "../harnesses/types.js";
import { UsageBurn } from "../harnesses/usage-burn.js";
import type { BackgroundModel } from "../models/background.js";
import { chooseJobModel, type JobModelChoice } from "../models/job-model.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FAKE_CAPABILITIES, FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import {
  type AccountSwitch,
  CONTINUE_AFTER_LIMIT,
  CONTINUE_AFTER_RESTART,
  isUsageLimit,
  type JobAccounts,
  JobService,
} from "./job-service.js";

const sam: PersonRef = { type: "person", id: "usr_sam" };
const priya: PersonRef = { type: "person", id: "usr_priya" };
const msg = (text: string) => ({ text, attachments: [] });

let db: Database;
afterEach(() => {
  vi.useRealTimers();
  db?.close();
});

function setup(
  opts: {
    limit?: number;
    subLimit?: number;
    checkUsage?: (job: Job) => Promise<void>;
    usageAfterTurn?: (job: Job) => Promise<void>;
    idleMs?: number;
    harness?: FakeHarness;
    titleModel?: () => BackgroundModel | undefined;
    chooseModel?: (job: Job) => Promise<JobModelChoice>;
    byDefault?: { harness: string; model: string | null; modelOptions?: Record<string, string | boolean> };
    /** The same store as the last setup: a service starting again after TurnPanel restarted. */
    restart?: boolean;
    signedOut?: (personId: string, harness: string) => void;
    harnessStarted?: (harness: string, problem: string | null) => void;
    accounts?: JobAccounts;
    autoContinue?: { enabled: boolean; limit: number };
    resume?: { endLeftovers(job: Job): Promise<void>; waitMs?: number; retryMs?: number };
    endProcesses?: (job: Job) => Promise<void>;
  } = {},
) {
  db = opts.restart ? db : Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_alpha", hub);
  const harness = opts.harness ?? new FakeHarness();
  const service = new JobService({
    spaceId: "spc_alpha",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => opts.byDefault ?? { harness: "fake", model: null },
      permissionMode: () => undefined,
      concurrentLimit: () => opts.limit ?? 4,
      maxSubagents: () => opts.subLimit ?? 0,
      idleTimeoutMs: () => opts.idleMs ?? 600_000,
      ...(opts.autoContinue
        ? { autoContinue: () => opts.autoContinue as { enabled: boolean; limit: number } }
        : {}),
    },
    adapter: (id) => (id === harness.id ? harness : undefined),
    launchFor: async (job) => ({
      spaceId: "spc_alpha",
      jobId: job.id,
      user: "m-sam",
      workdir: job.workdir,
      ...(job.model ? { model: job.model } : {}),
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_alpha", token: "tp_job_x" },
      launcher: new HostLauncher(),
      home: "/home/m-sam",
    }),
    isSpaceAdmin: (id) => id === "usr_admin",
    ...(opts.signedOut ? { signedOut: opts.signedOut } : {}),
    ...(opts.harnessStarted ? { harnessStarted: opts.harnessStarted } : {}),
    ...(opts.accounts ? { accounts: opts.accounts } : {}),
    stopGraceMs: 50,
    ...(opts.checkUsage ? { checkUsage: opts.checkUsage } : {}),
    ...(opts.usageAfterTurn ? { usageAfterTurn: opts.usageAfterTurn } : {}),
    ...(opts.resume ? { resumeAfterRestart: opts.resume } : {}),
    ...(opts.endProcesses ? { endProcesses: opts.endProcesses } : {}),
    ...(opts.titleModel ? { titleModel: opts.titleModel } : {}),
    ...(opts.chooseModel ? { chooseModel: opts.chooseModel } : {}),
  });
  const kinds = (jobId: string) => events.read(jobId, 0, 1000).events.map((e) => e.kind);
  return { service, harness, events, kinds, hub };
}

it("persists desktop permission for the owner until archive, transfer or service revocation", async () => {
  const { service, harness } = setup();
  const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("Inspect the desktop") });
  harness.last.reply("Done");
  await settle();
  db.run(
    "insert into services (id,name,definition,authorization,created_by,created_at,updated_at) values ('svc_lab','desktop-sam','{}',?,'{}',?,?)",
    [sam.id, job.createdAt, job.createdAt],
  );
  service.grantDesktop(job.id, sam.id, "svc_lab");
  const restored = setup({ restart: true }).service;
  const approved = () => restored.hasDesktopGrant(job.id, sam.id, "svc_lab");
  expect(approved()).toBe(true);
  expect(restored.hasDesktopGrant(job.id, priya.id, "svc_lab")).toBe(false);
  await restored.archive(job.id, sam, false);
  await restored.archive(job.id, sam, true);
  expect(approved()).toBe(false);
  restored.grantDesktop(job.id, sam.id, "svc_lab");
  for (const id of [priya.id, sam.id]) db.run("update jobs set owner_id = ? where id = ?", [id, job.id]);
  expect(approved()).toBe(false);
  restored.grantDesktop(job.id, sam.id, "svc_lab");
  db.run("update services set authorization = 'pending' where id = 'svc_lab'");
  expect(approved()).toBe(false);
});

describe("usage after a turn", () => {
  it("reads the owner's account again when a turn ends, at most once a minute", async () => {
    const read = vi.fn(async (_job: Job) => {});
    const { service, harness } = setup({ usageAfterTurn: read });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("First") });
    expect(read).not.toHaveBeenCalled();
    harness.last.reply("Done.");
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toMatchObject({ id: job.id, ownerId: "usr_sam", harness: "fake" });
    // Another turn straight after doesn't ask again: the usage tool's own pacing would answer from its cache.
    await service.send(job.id, msg("More"), sam);
    harness.last.reply("Done again.");
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("pausing for a move", () => {
  it("refuses new jobs and new turns while paused, leaves a running turn alone, and starts again after", async () => {
    const { service, harness } = setup();
    const running = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("First") });
    expect(service.runningTurns()).toBe(1);
    service.pause();
    await expect(service.start({ owner: "usr_sam", createdBy: sam, message: msg("Second") })).rejects.toThrow(
      /being moved/,
    );
    // The turn already running finishes as usual, and the next turn on that job waits.
    harness.last.reply("Done.");
    await settle();
    expect(service.runningTurns()).toBe(0);
    await expect(service.send(running.id, msg("More"), sam)).rejects.toThrow(/being moved/);
    service.resume();
    await service.send(running.id, msg("More"), sam);
    expect(service.runningTurns()).toBe(1);
  });
});

describe("jobs", () => {
  it("starts on the space's default harness and its model, and another harness on its own default", async () => {
    const { service } = setup({
      byDefault: { harness: "fake", model: "fake-large", modelOptions: { effort: "high" } },
    });
    const plain = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("One") });
    expect(plain).toMatchObject({ harness: "fake", model: "fake-large", modelOptions: { effort: "high" } });
    const named = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Two"),
      harness: "fake",
      model: "fake-small",
    });
    expect(named.model).toBe("fake-small");
    expect(named.modelOptions).toBeUndefined();
    const { service: other } = setup({ byDefault: { harness: "pi", model: "local/qwen3-8b" } });
    const elsewhere = await other.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Three"),
      harness: "fake",
    });
    expect(elsewhere.model).toBeNull();
  });

  it("runs a turn and records it in order", async () => {
    const { service, harness, kinds } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Summarise the notes\nmore"),
    });
    expect(job.title).toBe("Summarise the notes");
    expect(job.status).toBe("running");
    harness.last.reply("Done.");
    await settle();
    expect(service.get(job.id).status).toBe("idle");
    expect(kinds(job.id)).toEqual([
      "job.created",
      // The message is in the transcript before the harness starts.
      "turn.started",
      "message.user",
      "job.status",
      "job.status",
      "message.delta",
      "message.assistant",
      "turn.ended",
      "job.status",
    ]);
    expect(harness.last.launch.permissionMode).toBe("ask");
  });

  it("records reasoning written inline in a reply as thinking, and the reply without it", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Plan the week") });
    harness.last.reply("<think>Sam wants a plan. Keep it short.</think>\n\nHere is the plan.");
    await settle();
    const recorded = events.read(job.id, 0, 1000).events;
    const thinking = recorded.find((e) => e.kind === "thinking");
    const reply = recorded.find((e) => e.kind === "message.assistant");
    expect(thinking?.data).toEqual({ messageId: "m_1", text: "Sam wants a plan. Keep it short." });
    expect(reply?.data).toEqual({ messageId: "m_1", text: "Here is the plan." });
    expect(recorded.indexOf(thinking as never)).toBeLessThan(recorded.indexOf(reply as never));
    // Search only finds what a person reads.
    expect(db.all("select text from job_search where kind = 'assistant'")).toEqual([
      { text: "Here is the plan." },
    ]);
  });

  it("waits on approvals and lets only the owner or an admin answer", async () => {
    const { service, harness, kinds } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Clean up /work") });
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
    expect(service.get(job.id).status).toBe("waiting");
    await expect(
      service.respond(job.id, "apr_1", { kind: "approval", optionId: "allow" }, priya),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await service.respond(job.id, "apr_1", { kind: "approval", optionId: "allow" }, sam);
    expect(harness.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "allow" } },
    ]);
    expect(service.get(job.id).status).toBe("running");
    expect(kinds(job.id)).toContain("approval.resolved");
    await expect(
      service.respond(job.id, "apr_1", { kind: "approval", optionId: "allow" }, sam),
    ).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("sends a note with a denial only on an option that takes one, and records it", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Clean up /work") });
    harness.last.emit({
      kind: "approval.requested",
      data: {
        approvalId: "apr_1",
        title: "Run rm -rf build",
        detail: "in /work",
        options: [
          { id: "allow", label: "Allow once", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "reject_once", feedback: true },
        ],
      },
    });
    await settle();
    await expect(
      service.respond(job.id, "apr_1", { kind: "approval", optionId: "allow", feedback: "Go on" }, sam),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await service.respond(
      job.id,
      "apr_1",
      { kind: "approval", optionId: "deny", feedback: "Keep build" },
      sam,
    );
    expect(harness.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "deny", feedback: "Keep build" } },
    ]);
    const resolved = events.read(job.id, 0, 1000).events.find((e) => e.kind === "approval.resolved");
    expect(resolved?.data).toMatchObject({ approvalId: "apr_1", optionId: "deny", feedback: "Keep build" });
  });

  it("allows the approvals already waiting when the job switches to a mode that never asks", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Clean up /work") });
    harness.last.emit({
      kind: "approval.requested",
      data: {
        approvalId: "apr_1",
        title: "Run rm -rf build",
        detail: "in /work",
        options: [
          { id: "deny", label: "Reject", kind: "reject_once" },
          { id: "allow", label: "Allow once", kind: "allow_once" },
        ],
      },
    });
    await settle();
    harness.last.permissionSwitch = "now_then_restart";
    const result = await service.setPermissionMode(job.id, "auto", sam, { label: "Never ask" });
    expect(result).toEqual({ applies: "now", changed: true });
    expect(harness.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "allow" } },
    ]);
    expect(service.get(job.id).status).toBe("running");
    const resolved = events.read(job.id, 0, 1000).events.find((e) => e.kind === "approval.resolved");
    expect(resolved?.data).toEqual({ approvalId: "apr_1", optionId: "allow", by: sam });
  });

  it("allows the approvals already waiting when a switch to a mode that never asks holds at once", async () => {
    // Codex's catalogue entry marks `never` as a mode that never asks.
    const { service, harness } = setup({
      harness: new FakeHarness("codex", FAKE_CAPABILITIES),
      byDefault: { harness: "codex", model: null },
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Clean up /work") });
    harness.last.emit({
      kind: "approval.requested",
      data: {
        approvalId: "apr_1",
        title: "Run rm -rf build",
        detail: "in /work",
        options: [
          { id: "deny", label: "Reject", kind: "reject_once" },
          { id: "allow", label: "Allow once", kind: "allow_once" },
        ],
      },
    });
    await settle();
    harness.last.permissionSwitch = "now";
    expect(await service.setPermissionMode(job.id, "never", sam, { label: "Never ask" })).toEqual({
      applies: "now",
      changed: true,
    });
    expect(harness.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "allow" } },
    ]);
  });

  it.each([
    ["claude-code", "bypassPermissions"],
    ["codex", "never"],
    ["cursor", "auto"],
    ["pi", "auto"],
  ])(
    "applies %s %s to all queued tool approvals, preserving plans and personal requests",
    async (id, mode) => {
      const { service, harness } = setup({
        harness: new FakeHarness(id, FAKE_CAPABILITIES),
        byDefault: { harness: id, model: null },
      });
      const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("Build notes") });
      for (const [approvalId, extra] of [
        ["command", {}],
        ["edit", {}],
        ["plan", { plan: true }],
        ["personal", { forPerson: priya }],
      ] as const) {
        harness.last.emit({
          kind: "approval.requested",
          data: {
            approvalId,
            title: "Requested action",
            detail: "",
            ...extra,
            options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
          },
        });
      }
      await settle();
      harness.last.permissionSwitch = "now";
      await service.setPermissionMode(job.id, mode, sam, { label: "Never ask" });
      expect(harness.last.answers.map((a) => a.requestId)).toEqual(["command", "edit"]);
      expect(service.get(job.id).status).toBe("waiting");
    },
  );

  it.each([
    ["claude-code", "acceptEdits"],
    ["antigravity", "accept-edits"],
  ])("resolves only queued edits when %s switches to %s", async (id, mode) => {
    const { service, harness } = setup({
      harness: new FakeHarness(id, FAKE_CAPABILITIES),
      byDefault: { harness: id, model: null },
    });
    const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("Update notes") });
    for (const [approvalId, action, extra] of [
      ["edit", "edit", {}],
      ["write", "write", {}],
      ["command", "command", {}],
      ["plan", "edit", { plan: true }],
      ["personal", "edit", { forPerson: priya }],
    ] as const)
      harness.last.emit({
        kind: "approval.requested",
        data: {
          approvalId,
          action,
          title: "Requested action",
          detail: "",
          ...extra,
          options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
        },
      });
    await settle();
    harness.last.permissionSwitch = "now";
    await service.setPermissionMode(job.id, mode, sam, { label: "Accept edits" });
    expect(harness.last.answers.map((a) => a.requestId)).toEqual(["edit", "write"]);
    expect(service.get(job.id).permissionMode).toBe(mode);
    expect(service.get(job.id).status).toBe("waiting");
    await service.setPermissionMode(job.id, "ask", sam, { label: "Ask first" });
    expect(harness.last.answers).toHaveLength(2);
  });

  it("answers questions asked together from the job's events read again, as a reloaded page does", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Write the report") });
    for (const [questionId, text] of [
      ["apr_q1", "Which format?"],
      ["apr_q2", "What should it be called?"],
    ] as const) {
      harness.last.emit({
        kind: "question.asked",
        data: { questionId, text, choices: ["A", "B"], allowFreeText: true, groupId: "grp_1" },
      });
    }
    await settle();
    expect(service.get(job.id).status).toBe("waiting");
    // A page loaded afresh knows only the log: the questions still open are those with no answer in it.
    const log = events.read(job.id, 0, 1000).events;
    const answered = new Set(log.flatMap((e) => (e.kind === "question.answered" ? [e.data.questionId] : [])));
    const open = log.flatMap((e) =>
      e.kind === "question.asked" && !answered.has(e.data.questionId) ? [e.data.questionId] : [],
    );
    expect(open).toEqual(["apr_q1", "apr_q2"]);
    await service.respond(job.id, "apr_q1", { kind: "question", answer: "B" }, sam);
    expect(service.get(job.id).status).toBe("waiting");
    await service.respond(job.id, "apr_q2", { kind: "question", answer: "Quarterly numbers" }, sam);
    expect(harness.last.answers).toEqual([
      { requestId: "apr_q1", answer: { kind: "question", answer: "B" } },
      { requestId: "apr_q2", answer: { kind: "question", answer: "Quarterly numbers" } },
    ]);
    expect(service.get(job.id).status).toBe("running");
  });

  it("declines an open question when its owner replies in the chat, then steers the message", async () => {
    const { service, harness, events } = setup({
      harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }),
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Set up the project") });
    for (const questionId of ["apr_q1", "apr_q2"]) {
      harness.last.emit({
        kind: "question.asked",
        data: { questionId, text: "Which framework?", choices: ["A", "B"], allowFreeText: true },
      });
    }
    await settle();
    expect(service.get(job.id).status).toBe("waiting");

    expect(await service.send(job.id, msg("Neither, use plain HTML"), sam)).toBe("steer");
    expect(harness.last.declined).toEqual(["apr_q1", "apr_q2"]);
    expect(harness.last.steered.map((m) => m.text)).toEqual(["Neither, use plain HTML"]);
    expect(harness.last.answers).toEqual([]);
    expect(service.get(job.id).status).toBe("running");
    const log = events.read(job.id, 0, 1000).events;
    const answered = log.filter((e) => e.kind === "question.answered").map((e) => e.data);
    expect(answered).toEqual([
      { questionId: "apr_q1", answer: "", by: sam, declined: true },
      { questionId: "apr_q2", answer: "", by: sam, declined: true },
    ]);
    // Declined first, so the message is the last thing the harness reads.
    const kinds = log.map((e) => e.kind);
    expect(kinds.lastIndexOf("question.answered")).toBeLessThan(kinds.indexOf("steer.user"));
    await expect(
      service.respond(job.id, "apr_q1", { kind: "question", answer: "A" }, sam),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("waits on an MCP elicitation, checks a form's answer against the form, and records it", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Book a room") });
    harness.last.emit({
      kind: "elicitation.requested",
      data: {
        elicitationId: "apr_e1",
        server: "bookings",
        message: "How many people?",
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { people: { type: "integer", minimum: 1 }, notes: { type: "string" } },
          required: ["people"],
        },
      },
    });
    await settle();
    expect(service.get(job.id).status).toBe("waiting");
    await expect(
      service.respond(job.id, "apr_e1", { kind: "question", answer: "3" }, sam),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      service.respond(job.id, "apr_e1", { kind: "elicitation", action: "accept", content: {} }, sam),
    ).rejects.toMatchObject({ code: "invalid_input", message: "people is required." });
    await expect(
      service.respond(
        job.id,
        "apr_e1",
        { kind: "elicitation", action: "accept", content: { people: 3 } },
        priya,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await service.respond(
      job.id,
      "apr_e1",
      { kind: "elicitation", action: "accept", content: { people: "3", notes: "" } },
      sam,
    );
    // The harness gets the checked content: numbers as numbers, empty optional fields left out.
    expect(harness.last.answers).toEqual([
      { requestId: "apr_e1", answer: { kind: "elicitation", action: "accept", content: { people: 3 } } },
    ]);
    expect(service.get(job.id).status).toBe("running");
    const resolved = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "elicitation.resolved");
    expect(resolved.map((e) => e.data)).toEqual([
      { elicitationId: "apr_e1", action: "accept", content: { people: 3 }, by: sam },
    ]);
  });

  it("asks for an integration's server itself, so it works whatever the harness supports", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Book a room") });
    harness.last.emit({
      kind: "tool.started",
      data: {
        callId: "toolu_1",
        name: "mcp__turnpanel__int_bookings_book_room",
        title: "bookings: book room",
        category: "turnpanel",
        input: {},
      },
    });
    await settle();
    expect(service.runningCallOf(job.id, "int.bookings.book_room")).toBe("toolu_1");
    service.noteProgress(job.id, "toolu_1", { message: "Day 1 of 3", progress: 1, total: 3 });
    const answered = service.ask(job.id, {
      server: "bookings",
      message: "How many people?",
      mode: "form",
      requestedSchema: { type: "object", properties: { people: { type: "integer" } }, required: ["people"] },
      callId: "toolu_1",
    });
    await settle();
    expect(service.get(job.id).status).toBe("waiting");
    const asked = events.read(job.id, 0, 1000).events.find((e) => e.kind === "elicitation.requested");
    if (asked?.kind !== "elicitation.requested") throw new Error("not asked");
    await service.respond(
      job.id,
      asked.data.elicitationId,
      { kind: "elicitation", action: "accept", content: { people: "4" } },
      sam,
    );
    expect(await answered).toEqual({ action: "accept", content: { people: 4 } });
    // The harness was never involved.
    expect(harness.last.answers).toEqual([]);
    expect(service.get(job.id).status).toBe("running");
    const progress = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "tool.progress");
    expect(progress.map((e) => e.data)).toEqual([
      { callId: "toolu_1", message: "Day 1 of 3", progress: 1, total: 3 },
    ]);
  });

  it("settles its own ask as cancelled when the server gives up, or the turn is stopped", async () => {
    const { service, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Book a room") });
    await settle();
    const controller = new AbortController();
    const first = service.ask(
      job.id,
      { server: "bookings", message: "Pay", mode: "url", url: "https://pay.example.com/1" },
      controller.signal,
    );
    await settle();
    controller.abort();
    expect(await first).toEqual({ action: "cancel" });
    const second = service.ask(job.id, {
      server: "bookings",
      message: "Pay",
      mode: "url",
      url: "https://pay.example.com/2",
    });
    await settle();
    await service.stop(job.id);
    expect(await second).toEqual({ action: "cancel" });
    const resolved = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "elicitation.resolved");
    expect(resolved.map((e) => e.data.by)).toEqual(["cancelled", "cancelled"]);
  });

  it("sends no content with a declined form, and cancels an elicitation when its owner replies in the chat", async () => {
    const { service, harness, events } = setup({
      harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }),
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Book a room") });
    const ask = (elicitationId: string) =>
      harness.last.emit({
        kind: "elicitation.requested",
        data: {
          elicitationId,
          server: "bookings",
          message: "Pay",
          mode: "url",
          url: "https://pay.example.com/1",
        },
      });
    ask("apr_e1");
    ask("apr_e2");
    await settle();
    await service.respond(
      job.id,
      "apr_e1",
      { kind: "elicitation", action: "decline", content: { x: 1 } },
      sam,
    );
    expect(await service.send(job.id, msg("I paid already"), sam)).toBe("steer");
    expect(harness.last.answers).toEqual([
      { requestId: "apr_e1", answer: { kind: "elicitation", action: "decline" } },
      { requestId: "apr_e2", answer: { kind: "elicitation", action: "cancel" } },
    ]);
    const resolved = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "elicitation.resolved");
    expect(resolved.map((e) => e.data)).toEqual([
      { elicitationId: "apr_e1", action: "decline", by: sam },
      { elicitationId: "apr_e2", action: "cancel", by: sam, declined: true },
    ]);
  });

  it("leaves questions and approvals open when the sender may not answer them, or a message can't", async () => {
    const { service, harness } = setup({
      harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }),
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Clean up /work") });
    harness.last.emit({
      kind: "question.asked",
      data: { questionId: "apr_q1", text: "Delete build too?", allowFreeText: true },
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
    // Someone else's message steers, but doesn't decide the owner's question.
    await service.send(job.id, msg("hello"), priya);
    expect(harness.last.declined).toEqual([]);
    // Even an apparent yes from the owner leaves both prompts open when spoken.
    await service.send(job.id, msg("Yes, go ahead."), sam, { spoken: true });
    expect(harness.last.declined).toEqual([]);
    expect(harness.last.answers).toEqual([]);
    expect(service.get(job.id).status).toBe("waiting");
    // The owner's typed message declines the question, but an approval is never decided by a message.
    await service.send(job.id, msg("skip that"), sam);
    expect(harness.last.declined).toEqual(["apr_q1"]);
    expect(harness.last.answers).toEqual([]);
    expect(service.get(job.id).status).toBe("waiting");
  });

  it("names a queued message on its notice, and records it under that id when its turn starts", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    expect(await service.send(job.id, msg("two"), sam)).toBe("queued");
    const all = () => events.read(job.id, 0, 1000).events;
    const queued = all().find((e) => e.kind === "notice" && e.data.code === "message_queued");
    const announced = queued?.kind === "notice" ? queued.data.queued : undefined;
    expect(announced).toEqual({ messageId: expect.any(String), text: "two" });
    harness.last.reply("ok");
    await settle();
    const users = all().flatMap((e) => (e.kind === "message.user" ? [e.data] : []));
    expect(users.map((u) => u.text)).toEqual(["one", "two"]);
    expect(users[1]?.messageId).toBe(announced?.messageId);
  });

  it("doesn't name a queued system note on its notice", async () => {
    const { service, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    await service.send(job.id, msg("[TurnPanel system note] Usage at 90%"), sam);
    const queued = events
      .read(job.id, 0, 1000)
      .events.find((e) => e.kind === "notice" && e.data.code === "message_queued");
    expect(queued?.kind === "notice" ? queued.data.queued : "missing").toBeUndefined();
  });

  it("tells the harness a message was spoken, without changing what the person said", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.reply("ok");
    await settle();
    expect(await service.send(job.id, msg("How is the deploy going?"), sam, { spoken: true })).toBe("turn");
    await settle();
    const sent = harness.last.sent.at(-1)?.message.text ?? "";
    expect(sent).toContain("How is the deploy going?");
    expect(service.isSpokenTurn(job.id)).toBe(true);
    expect(sent).toContain("said this aloud");
    expect(sent).toContain("Before your first tool call");
    expect(sent).toContain("one brief sentence");
    expect(sent).toContain("Never repeat that acknowledgement");
    expect(sent).toContain("without tools, skip the acknowledgement");
    expect(sent).toContain("same tools and permissions as in chat");
    expect(sent).toContain("jobs_respond with a reason");
    const recorded = events.read(job.id, 0, 1000).events;
    expect(recorded.filter((e) => e.kind === "message.user").at(-1)?.data).toMatchObject({
      text: "How is the deploy going?",
    });
    expect(recorded).toContainEqual(
      expect.objectContaining({
        kind: "system.note",
        data: expect.objectContaining({ kind: "voice.spoken", input: "context", summary: "Spoken message" }),
      }),
    );
    // A typed message carries no such note.
    harness.last.reply("fine");
    await settle();
    await service.send(job.id, msg("typed"), sam);
    await settle();
    expect(service.isSpokenTurn(job.id)).toBe(false);
    expect(harness.last.sent.at(-1)?.message.text).toBe("typed");

    db.close();
    const steering = setup({ harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }) });
    const job2 = await steering.service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    expect(await steering.service.send(job2.id, msg("and the tests?"), sam, { spoken: true })).toBe("steer");
    expect(steering.service.isSpokenTurn(job2.id)).toBe(true);
    expect(steering.harness.last.steered.at(-1)?.text).toContain("said this aloud");
  });

  it("queues messages for harnesses that can't steer, and steers those that can", async () => {
    const plain = setup();
    const job = await plain.service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    expect(await plain.service.send(job.id, msg("two"), sam)).toBe("queued");
    plain.harness.last.reply("ok");
    await settle();
    expect(plain.harness.last.sent.map((s) => s.message.text)).toEqual(["one", "two"]);

    db.close();
    const steering = setup({ harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }) });
    const job2 = await steering.service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    expect(await steering.service.send(job2.id, msg("also this"), sam)).toBe("steer");
    expect(steering.harness.last.steered.map((m) => m.text)).toEqual(["also this"]);
    expect(steering.kinds(job2.id)).toContain("steer.user");
  });

  it("records the files sent with a steered message, and still hands the harness the whole message", async () => {
    const steering = setup({ harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }) });
    const job = await steering.service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    const shot = {
      name: "shot.png",
      mime: "image/png",
      bytes: 2048,
      path: "/space/.jobs/uploads/u1/shot.png",
    };
    const message = { text: "Attached: shot.png", attachments: [shot] };
    expect(await steering.service.send(job.id, message, sam)).toBe("steer");
    expect(steering.harness.last.steered.map((m) => m.attachments)).toEqual([[shot]]);
    const steered = steering.events
      .read(job.id, 0, 1000)
      .events.flatMap((e) => (e.kind === "steer.user" ? [e.data] : []));
    expect(steered).toEqual([
      { messageId: expect.any(String), text: "Attached: shot.png", attachments: [shot] },
    ]);

    await steering.service.send(job.id, msg("no files"), sam);
    const plain = steering.events
      .read(job.id, 0, 1000)
      .events.flatMap((e) => (e.kind === "steer.user" && e.data.text === "no files" ? [e.data] : []));
    expect(plain[0]).not.toHaveProperty("attachments");
  });

  it("queues a message that arrives while the harness is starting instead of starting a second one", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.crash();
    await settle();
    // The next process takes a while to start, and a second message comes in meanwhile.
    let ready: () => void = () => {};
    const gate = new Promise<void>((r) => {
      ready = r;
    });
    const start = harness.start.bind(harness);
    harness.start = async (launch) => {
      await gate;
      return start(launch);
    };
    const first = service.send(job.id, msg("two"), sam);
    await settle();
    expect(await service.send(job.id, msg("three"), sam)).toBe("queued");
    ready();
    expect(await first).toBe("turn");
    expect(harness.sessions).toHaveLength(2);
    harness.last.reply("ok");
    await settle();
    expect(harness.last.sent.map((s) => s.message.text)).toEqual(["two", "three"]);
    expect(harness.sessions).toHaveLength(2);
  });

  /** Holds the harness's start until `ready()`, as a slow one does. */
  function slowStart(harness: FakeHarness) {
    let ready: () => void = () => {};
    const gate = new Promise<void>((r) => {
      ready = r;
    });
    const start = harness.start.bind(harness);
    harness.start = async (launch) => {
      await gate;
      return start(launch);
    };
    return () => ready();
  }

  it("records the message and answers before a slow harness has started, in the background", async () => {
    const { service, harness, kinds } = setup();
    const ready = slowStart(harness);
    const job = await service.start(
      { owner: "usr_sam", createdBy: sam, message: msg("Summarise the notes") },
      { background: true },
    );
    expect(service.get(job.id).status).toBe("starting");
    expect(kinds(job.id)).toEqual(["job.created", "turn.started", "message.user", "job.status"]);
    ready();
    await settle();
    expect(service.get(job.id).status).toBe("running");
    expect(harness.last.sent.map((s) => s.message.text)).toEqual(["Summarise the notes"]);
    // The message about to be sent isn't also handed over as history.
    expect(harness.last.launch.history).toBeUndefined();
  });

  it("ends the turn with the reason when the harness can't start, keeping the message", async () => {
    const { service, harness, events } = setup();
    harness.failNextStart = new Error("cursor-agent wasn't found.");
    const job = await service.start(
      { owner: "usr_sam", createdBy: sam, message: msg("Summarise the notes") },
      { background: true },
    );
    await settle();
    const recorded = events.read(job.id, 0, 1000).events;
    expect(recorded.find((e) => e.kind === "message.user")?.data).toMatchObject({
      text: "Summarise the notes",
    });
    expect(recorded.find((e) => e.kind === "turn.ended")?.data).toMatchObject({
      outcome: "failed",
      error: { message: "cursor-agent wasn't found." },
    });
    expect(service.get(job.id).status).toBe("idle");
  });

  it("ends the turn without sending it when stopped while the harness is starting, then sends what was queued", async () => {
    const { service, harness, events } = setup();
    const ready = slowStart(harness);
    const job = await service.start(
      { owner: "usr_sam", createdBy: sam, message: msg("one") },
      { background: true },
    );
    expect(await service.send(job.id, msg("two"), sam, { background: true })).toBe("queued");
    await service.stop(job.id);
    ready();
    await settle();
    expect(harness.last.sent.map((s) => s.message.text)).toEqual(["two"]);
    const ended = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "turn.ended");
    expect(ended.map((e) => e.data)).toEqual([{ outcome: "stopped" }]);
    expect(service.get(job.id).status).toBe("running");
  });

  it("sends a message queued behind a turn once a person stops that turn", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    expect(await service.send(job.id, msg("two"), sam)).toBe("queued");
    await service.stop(job.id);
    await settle();
    expect(harness.last.sent.map((s) => s.message.text)).toEqual(["one", "two"]);
    const ended = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "turn.ended");
    expect(ended.map((e) => e.data)).toEqual([{ outcome: "stopped" }]);
    expect(service.get(job.id).status).toBe("running");
    harness.last.reply("ok");
    await settle();
    expect(service.get(job.id).status).toBe("idle");
  });

  it("sends a queued message once a stopped turn's harness is closed for ignoring the stop", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.honoursStop = false;
    expect(await service.send(job.id, msg("two"), sam)).toBe("queued");
    await service.stop(job.id);
    // The test's stop grace is 50 ms; after it the process is closed and the turn ends stopped.
    await new Promise((r) => setTimeout(r, 120));
    await settle();
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.sent.map((s) => s.message.text)).toEqual(["two"]);
  });

  it("doesn't carry a stopped turn on with a note TurnPanel queued by itself", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    expect(await service.send(job.id, msg("[TurnPanel system note] Usage at 90%"), sam)).toBe("queued");
    await service.stop(job.id);
    await settle();
    expect(harness.last.sent.map((s) => s.message.text)).toEqual(["one"]);
    expect(service.get(job.id).status).toBe("idle");
  });

  it("resumes the harness session in a new process after a crash, and fails after three in a row", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("go") });
    harness.last.crash();
    await settle();
    expect(service.get(job.id).status).toBe("idle");
    await service.send(job.id, msg("again"), sam);
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.launch.resumeFrom).toBe(`session-${job.id}`);
    harness.last.crash();
    await settle();
    await service.send(job.id, msg("again"), sam);
    harness.last.crash();
    await settle();
    expect(service.get(job.id).status).toBe("failed");
  });

  it("ends what is left of a harness lost mid-turn before another one resumes its session", async () => {
    const log: string[] = [];
    let reachable = false;
    const { service, harness } = setup({
      endProcesses: async (job) => {
        if (!reachable) throw new ApiError("space_offline", "The space is not connected right now.");
        log.push(`ended ${job.id}`);
      },
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("go") });
    harness.last.crash();
    await settle();
    // The space can't be reached for the first try; the leftovers are still ended before the next harness after it.
    await service.send(job.id, msg("again"), sam);
    expect(log).toEqual([]);
    harness.last.crash();
    await settle();
    reachable = true;
    await service.send(job.id, msg("once more"), sam);
    expect(log).toEqual([`ended ${job.id}`]);
    expect(harness.sessions).toHaveLength(3);
    // A harness that ended cleanly leaves nothing behind to end.
    harness.last.reply("Done.");
    await settle();
    await service.send(job.id, msg("next"), sam);
    expect(log).toHaveLength(1);
  });

  it("ends whatever the job and its helpers left running in the space when it is archived (ticket #204)", async () => {
    const ended: string[] = [];
    const { service, harness } = setup({ endProcesses: async (job) => void ended.push(job.id) });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("start the server") });
    harness.last.reply("It runs in a terminal.");
    await settle();
    const helper = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      parentJobId: job.id,
      message: msg("watch the tests"),
    });
    harness.last.reply("Watching.");
    await settle();
    await service.archive(job.id, sam, false);
    expect(ended).toEqual([job.id, helper.id]);
    // A failure to reach the space doesn't stop the archive.
    const failing = setup({
      endProcesses: async () => {
        throw new ApiError("space_offline", "The space is not connected right now.");
      },
    });
    const lone = await failing.service.start({ owner: "usr_sam", createdBy: sam, message: msg("go") });
    failing.harness.last.reply("Done.");
    await settle();
    expect((await failing.service.archive(lone.id, sam, false)).archivedAt).toBeTruthy();
  });

  it("runs four of nine sub-jobs, queues five and admits them as slots free without blocking roots", async () => {
    const { service, harness, events } = setup({ limit: 0, subLimit: 4 });
    const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("root") });
    const children = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        service.start({
          owner: sam.id,
          createdBy: sam,
          parentJobId: root.id,
          message: msg(`child ${i}`),
        }),
      ),
    );
    expect(children.filter((j) => service.get(j.id).status === "running")).toHaveLength(4);
    expect(children.filter((j) => service.get(j.id).status === "queued")).toHaveLength(5);
    expect(service.runningSubagents(root.id)).toBe(4);
    expect(events.read(children[8]?.id ?? "", 0, 100).events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "notice",
          data: expect.objectContaining({ text: "Queued: waiting for a free slot" }),
        }),
      ]),
    );
    const unrelated = await service.start({ owner: sam.id, createdBy: sam, message: msg("unrelated") });
    expect(service.get(unrelated.id).status).toBe("running");
    for (let i = 0; i < 5; i++) {
      const child = children[i];
      harness.sessions.find((s) => s.launch.jobId === child?.id)?.reply("done");
      await settle();
      expect(service.get(children[i + 4]?.id ?? "").status).toBe("running");
      expect(service.runningSubagents(root.id)).toBe(4);
    }
    await service.closeAll();
  });

  it("defaults to unlimited sub-jobs and counts nested agents", async () => {
    const { service } = setup({ limit: 0 });
    const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("root") });
    const children = [];
    for (let i = 0; i < 9; i++)
      children.push(
        await service.start({ owner: sam.id, createdBy: sam, parentJobId: root.id, message: msg("child") }),
      );
    await service.start({
      owner: sam.id,
      createdBy: sam,
      parentJobId: children[0]?.id,
      message: msg("nested"),
    });
    expect(service.runningSubagents(root.id)).toBe(10);
    expect(children.every((j) => service.get(j.id).status === "running")).toBe(true);
    await service.closeAll();
  });

  it("warns the root UI and agent once per account limit window during fast burn", async () => {
    const harness = new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true });
    const { service, events } = setup({ harness, limit: 0 });
    const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("root") });
    for (let i = 0; i < 3; i++)
      await service.start({ owner: sam.id, createdBy: sam, parentJobId: root.id, message: msg("child") });
    const windows = [
      {
        id: "session",
        label: "Session",
        usedPercent: 60,
        resetsAt: "2099-11-05T15:00:00Z",
        minutesToLimit: 8,
      },
    ];
    service.warnUsage(sam.id, "fake", "account-a", windows);
    service.warnUsage(sam.id, "fake", "account-a", windows);
    expect(
      events
        .read(root.id, 0, 100)
        .events.filter((e) => e.kind === "notice" && e.data.code.startsWith("usage_limit_")),
    ).toHaveLength(1);
    expect(harness.sessions[0]?.steered).toEqual([
      expect.objectContaining({ text: expect.stringContaining("~8 min; 3 sub-agents running") }),
    ]);
    service.warnUsage("usr_priya", "fake", "account-a", windows);
    expect(harness.sessions[0]?.steered).toHaveLength(1);
    service.warnUsage(sam.id, "fake", "account-a", [
      {
        ...windows[0],
        id: "session",
        label: "Session",
        usedPercent: 60,
        minutesToLimit: 8,
        resetsAt: "2099-11-06T15:00:00Z",
      },
    ]);
    expect(harness.sessions[0]?.steered).toHaveLength(2);
    await service.closeAll();
  });

  it("checks burn without a widget while agents run, and stops checking on close", async () => {
    vi.useFakeTimers();
    const harness = new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true });
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    const check = vi.fn(async (job: Job) => {
      const at = Date.now();
      const windows = burn.read(
        "account-a",
        [
          {
            id: "session",
            label: "Session",
            usedPercent: 40 + check.mock.calls.length * 10,
            resetsAt: reset,
          },
        ],
        at,
        at,
      );
      service.warnUsage(sam.id, "fake", "account-a", windows);
      expect(job.ownerId).toBe(sam.id);
    });
    const burn = new UsageBurn();
    const { service } = setup({ harness, limit: 0, checkUsage: check });
    const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("root") });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 2; i++)
      await service.start({ owner: sam.id, createdBy: sam, parentJobId: root.id, message: msg("child") });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.sessions[0]?.steered).toHaveLength(1);
    await service.closeAll();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("monitors child harnesses and routes their account warning to a root on another harness", async () => {
    vi.useFakeTimers();
    const check = vi.fn(async (_job: Job) => {});
    const harness = new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true });
    const { service, events } = setup({ limit: 0, harness, checkUsage: check });
    const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("root") });
    // The root's running session remains steerable while its children use the fake harness account.
    db.run("update jobs set harness = 'pi' where id = ?", [root.id]);
    for (let i = 0; i < 2; i++)
      await service.start({ owner: sam.id, createdBy: sam, parentJobId: root.id, message: msg("child") });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check.mock.calls.map(([job]) => job.harness).sort()).toEqual(["fake", "pi"]);
    service.warnUsage(sam.id, "fake", "child-account", [
      {
        id: "session",
        label: "Session",
        usedPercent: 80,
        resetsAt: "2099-11-05T10:00:00Z",
        minutesToLimit: 2,
      },
    ]);
    expect(harness.sessions[0]?.steered).toHaveLength(1);
    expect(events.read(root.id, 0, 100).events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "notice",
          data: expect.objectContaining({ text: expect.stringContaining("~2 min; 2 sub-agents running") }),
        }),
      ]),
    );
    await service.closeAll();
  });

  it("holds jobs beyond the space's limit until a slot frees", async () => {
    const { service, harness } = setup({ limit: 1 });
    const a = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("a") });
    const b = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("b") });
    expect(service.get(b.id).status).toBe("queued");
    harness.sessions[0]?.reply("done a");
    await settle();
    await settle();
    expect(service.get(a.id).status).toBe("idle");
    expect(service.get(b.id).status).toBe("running");
  });

  it("runs every job at once when the limit is 0, never treating it as no jobs", async () => {
    const { service } = setup({ limit: 0 });
    const jobs = [];
    for (const name of ["a", "b", "c", "d", "e", "f"])
      jobs.push(await service.start({ owner: "usr_sam", createdBy: sam, message: msg(name) }));
    for (const job of jobs) expect(service.get(job.id).status).toBe("running");
  });

  it("recovers delegated work on a clean server restart without treating ordinary stops as interruptions", async () => {
    const first = setup();
    const input = {
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Check the release"),
      origin: { kind: "director", directorJobId: "job_director" },
    } as const;
    const interrupted = await first.service.start(input);
    const stopped = await first.service.start(input);
    await first.service.stop(stopped.id);
    await first.service.closeAll({ serverShutdown: true });
    const again = setup({ restart: true });
    expect(again.service.get(interrupted.id).status).toBe("interrupted");
    expect(again.kinds(interrupted.id).slice(-3)).toEqual(["turn.ended", "notice", "job.status"]);
    expect(again.service.get(stopped.id).status).toBe("idle");
  });

  it("after a restart, ends a cut-off turn as interrupted and a message continues the job, even one left queued", async () => {
    const first = setup({ limit: 1 });
    const a = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("a") });
    const b = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("b") });
    expect(first.service.get(a.id).status).toBe("running");
    expect(first.service.get(b.id).status).toBe("queued");
    // TurnPanel stops without a word: no process, no slot queue survive.
    const again = setup({ limit: 1, restart: true });
    expect(again.service.get(a.id).status).toBe("interrupted");
    expect(again.kinds(a.id).slice(-3)).toEqual(["turn.ended", "notice", "job.status"]);
    expect(again.service.get(b.id).status).toBe("idle");
    await expect(again.service.send(b.id, msg("continue"), sam)).resolves.toBe("turn");
    expect(again.service.get(b.id).status).toBe("running");
    expect(again.harness.sessions).toHaveLength(1);
  });

  describe("continuing by itself after a restart", () => {
    const eventually = (cond: () => boolean) =>
      vi.waitFor(
        () => {
          if (!cond()) throw new Error("not yet");
        },
        { timeout: 2_000, interval: 5 },
      );
    const noticeCodes = (kindsOf: { events: JobEventStore }, jobId: string) =>
      kindsOf.events
        .read(jobId, 0, 1000)
        .events.filter((e) => e.kind === "notice")
        .map((e) => (e.data as { code: string }).code);

    it("ends what the old server left running, then continues the cut-off turn as the one who started it", async () => {
      const first = setup({ limit: 1 });
      const a = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("a") });
      const b = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("b") });
      const ended: string[] = [];
      const again = setup({
        limit: 1,
        restart: true,
        resume: { endLeftovers: async (job) => void ended.push(job.id) },
      });
      expect(again.service.get(a.id).status).toBe("interrupted");
      await settle();
      await settle();
      expect(ended).toEqual([a.id]);
      expect(again.service.get(a.id).status).toBe("running");
      expect(readSystemNote(again.harness.last.sent.at(-1)?.message.text ?? "")?.agentText).toBe(
        CONTINUE_AFTER_RESTART,
      );
      expect(noticeCodes(again, a.id).slice(-2)).toEqual(["turn_interrupted", "continuing_after_restart"]);
      // The queued job had no turn under way: it waits for a message as before.
      expect(again.service.get(b.id).status).toBe("idle");
      expect(again.harness.sessions).toHaveLength(1);
    });

    it("waits for the space to be reachable before continuing", async () => {
      const first = setup();
      const a = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("a") });
      let tries = 0;
      const again = setup({
        restart: true,
        resume: {
          endLeftovers: async () => {
            if (++tries < 3) throw new ApiError("space_offline", "The space is not connected right now.");
          },
          retryMs: 5,
        },
      });
      await eventually(() => again.service.get(a.id).status === "running");
      expect(tries).toBe(3);
    });

    it("leaves a continuation that was cut off too, and a space that never comes back, for a person", async () => {
      const first = setup();
      const a = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("a") });
      const second = setup({ restart: true, resume: { endLeftovers: async () => {} } });
      await eventually(() => second.service.get(a.id).status === "running");
      // TurnPanel goes down again during the continued turn: the next start doesn't try a third time.
      const third = setup({ restart: true, resume: { endLeftovers: async () => {} } });
      await settle();
      await settle();
      expect(third.service.get(a.id).status).toBe("interrupted");
      expect(third.harness.sessions).toHaveLength(0);

      const b = await third.service.start({ owner: "usr_sam", createdBy: sam, message: msg("b") });
      const offline = setup({
        restart: true,
        resume: {
          endLeftovers: async () => {
            throw new ApiError("space_offline", "The space is not connected right now.");
          },
          waitMs: 20,
          retryMs: 5,
        },
      });
      await eventually(() => noticeCodes(offline, b.id).includes("resume_failed"));
      expect(offline.service.get(b.id).status).toBe("interrupted");
    });
  });

  it("records the person as signed out when the harness fails a turn for want of a sign-in", async () => {
    const out: string[] = [];
    const { service, harness } = setup({ signedOut: (p, h) => out.push(`${p}/${h}`) });
    await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    harness.last.emit({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "auth_required", message: "Sign in.", retryable: false } },
    });
    await settle();
    expect(out).toEqual(["usr_sam/fake"]);
  });

  it("starts a fresh process for the next message after a refused sign-in, so signing in again works in the same job", async () => {
    // A process keeps the token it started with, as Claude Code does with its sign-in in the environment.
    let kept = "token-old";
    const tokens = new Map<object, string>();
    const harness = new (class extends FakeHarness {
      override async start(launch: JobLaunch): Promise<HarnessSession> {
        const session = await super.start(launch);
        tokens.set(session, kept);
        return session;
      }
    })();
    const { service, events } = setup({ harness, idleMs: 60_000 });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    const first = harness.last;
    // The token is revoked: the harness refuses the turn.
    first.emit({
      kind: "turn.ended",
      data: {
        outcome: "failed",
        error: { code: "auth_required", message: "OAuth token revoked", retryable: false },
      },
    });
    await settle();
    expect(first.closed).toBe(true);
    expect(service.get(job.id).status).toBe("failed");

    // The person signs in again; the next message in the same job runs on a fresh process with the new token.
    kept = "token-new";
    await expect(service.send(job.id, msg("again"), sam)).resolves.toBe("turn");
    expect(harness.sessions).toHaveLength(2);
    const second = harness.last;
    expect(second).not.toBe(first);
    expect(tokens.get(second)).toBe("token-new");
    expect(second.sent.map((s) => s.message.text)).toEqual(["again"]);
    second.reply("done");
    await settle();
    expect(service.get(job.id).status).toBe("idle");
    const ended = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "turn.ended");
    expect(ended.at(-1)?.data).toEqual({ outcome: "done" });
  });

  it("records the sign-out when the harness refuses to start for want of a sign-in, and fails as auth_required", async () => {
    const out: string[] = [];
    const { service, harness, events } = setup({ signedOut: (p, h) => out.push(`${p}/${h}`) });
    // What the ACP adapter throws when Cursor's session/new asks for a sign-in.
    harness.failNextStart = new ApiError("unavailable", "Cursor isn't signed in for you in this space.", {
      reason: "auth_required",
    });
    const job = await service.start(
      { owner: "usr_sam", createdBy: sam, message: msg("hello") },
      { background: true },
    );
    await settle();
    expect(events.read(job.id, 0, 1000).events.find((e) => e.kind === "turn.ended")?.data).toMatchObject({
      outcome: "failed",
      error: { code: "auth_required", retryable: false },
    });
    expect(out).toEqual(["usr_sam/fake"]);
  });

  it("ends a sandbox configuration failure once and leaves harness health alone", async () => {
    const seen: (string | null)[] = [];
    const { service, harness, events } = setup({ harnessStarted: (_, problem) => seen.push(problem) });
    const message = "Codex could not create the user namespace its sandbox needs in this space.";
    harness.failNextStart = new ApiError("unavailable", message, { reason: "space_sandbox_unavailable" });
    const job = await service.start(
      { owner: "usr_sam", createdBy: sam, message: msg("hello") },
      { background: true },
    );
    await settle();

    expect(service.get(job.id).status).toBe("failed");
    const recorded = events.read(job.id, 0, 1000).events;
    expect(recorded.filter((event) => event.kind === "turn.ended").map((event) => event.data)).toEqual([
      {
        outcome: "failed",
        error: { code: "space_sandbox_unavailable", message, retryable: false },
      },
    ]);
    expect(recorded.filter((event) => event.kind === "notice" || event.kind === "error")).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("reports whether the harness started, and points a failed start at the Tools page", async () => {
    const seen: string[] = [];
    const { service, harness, events } = setup({
      harnessStarted: (h, problem) => seen.push(`${h}: ${problem ?? "ok"}`),
    });
    harness.failNextStart = new ApiError("unavailable", "Fake didn't start: ERR_MODULE_NOT_FOUND");
    const failed = await service.start(
      { owner: "usr_sam", createdBy: sam, message: msg("hello") },
      { background: true },
    );
    await settle();
    const notice = events.read(failed.id, 0, 1000).events.find((e) => e.kind === "notice");
    expect(notice?.data).toMatchObject({
      code: "harness_start_failed",
      text: expect.stringContaining("Tools page"),
    });
    await service.start({ owner: "usr_sam", createdBy: sam, message: msg("again") });
    expect(seen).toEqual(["fake: Fake didn't start: ERR_MODULE_NOT_FOUND", "fake: ok"]);
  });

  it("doesn't count a start refused for want of a sign-in against the install", async () => {
    const seen: string[] = [];
    const { service, harness } = setup({
      harnessStarted: (h, problem) => seen.push(`${h}: ${problem ?? "ok"}`),
    });
    harness.failNextStart = new ApiError("unavailable", "Sign in.", { reason: "auth_required" });
    await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") }, { background: true });
    await settle();
    expect(seen).toEqual([]);
  });

  it("starts a job left marked queued with nothing waiting for it instead of dropping the message", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.reply("done");
    await settle();
    db.run("update jobs set status = 'queued' where id = ?", [job.id]);
    await expect(service.send(job.id, msg("continue"), sam)).resolves.toBe("turn");
    expect(service.get(job.id).status).toBe("running");
  });

  it("kills a harness that ignores a stop request after the grace period", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("long task") });
    harness.last.honoursStop = false;
    await service.stop(job.id);
    expect(harness.last.stopped).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    await settle();
    expect(harness.last.closed).toBe(true);
    expect(service.get(job.id).status).toBe("idle");
  });

  it("steers a GitHub system note without treating it as an answer to a pending question", async () => {
    const { service, harness } = setup({
      harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }),
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("work") });
    harness.last.emit({
      kind: "question.asked",
      data: {
        questionId: "apr_framework",
        text: "Which framework?",
        choices: ["A", "B"],
        allowFreeText: true,
      },
    });
    await settle();
    service.githubChanged("usr_sam");
    await settle();
    expect(harness.last.steered.at(-1)?.text).toContain("GitHub connection changed");
    expect(harness.last.answers).toEqual([]);
    expect(harness.last.declined).toEqual([]);
    expect(service.get(job.id).status).toBe("waiting");
    expect(harness.last.closed).toBe(false);
  });

  it("notifies only the member's live jobs of GitHub changes without restarting them", async () => {
    const { service, harness, events } = setup();
    const own = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("waiting for GitHub") });
    const ownSession = harness.last;
    const other = await service.start({ owner: "usr_priya", createdBy: priya, message: msg("other work") });
    service.githubChanged("usr_sam");
    await settle();
    expect(ownSession.closed).toBe(false);
    expect(
      events
        .read(own.id, 0, 100)
        .events.some((e) => e.kind === "system.note" && e.data.kind === "github.changed"),
    ).toBe(true);
    expect(
      events
        .read(other.id, 0, 100)
        .events.some((e) => e.kind === "system.note" && e.data.kind === "github.changed"),
    ).toBe(false);
  });

  it("starts a new process when what its jobs get changes, after the turn, and resumes the session in it", async () => {
    const { service, harness } = setup();
    const idle = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.reply("done");
    await settle();
    const busy = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("two") });
    const others = await service.start({ owner: "usr_priya", createdBy: priya, message: msg("three") });
    const [idleSession, busySession, othersSession] = harness.sessions;

    // Only Sam's personal variable changed: Priya's job keeps its process.
    service.deliveryChanged("usr_sam");
    await settle();
    expect(idleSession?.closed).toBe(true);
    expect(busySession?.closed).toBe(false);
    expect(othersSession?.closed).toBe(false);

    // The running turn finishes in the process it started in; the next one gets a new process.
    busySession?.reply("done");
    await settle();
    expect(busySession?.closed).toBe(true);
    await service.send(busy.id, msg("again"), sam);
    expect(harness.last.launch.jobId).toBe(busy.id);
    expect(harness.last.launch.resumeFrom).toBe(`session-${busy.id}`);
    await service.send(idle.id, msg("again"), sam);
    expect(harness.last.launch.resumeFrom).toBe(`session-${idle.id}`);

    // A change for the whole space reaches every job.
    service.deliveryChanged();
    othersSession?.reply("done");
    await settle();
    expect(othersSession?.closed).toBe(true);
    expect(service.get(others.id).status).toBe("idle");
  });

  it("starts a new process after a turn the harness refused for want of a sign-in, so a new sign-in is used", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    const stale = harness.last;
    stale.emit({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "auth_required", message: "Sign in.", retryable: false } },
    });
    await settle();
    // The process holds the revoked token it started with: it is ended, not kept for the next message.
    expect(stale.closed).toBe(true);
    await service.send(job.id, msg("again"), sam);
    expect(harness.last).not.toBe(stale);
    expect(harness.last.launch.resumeFrom).toBe(`session-${job.id}`);
  });

  it("restarts after a refused sign-in once, so a sign-in that stays bad doesn't loop through restarts", async () => {
    const { service, harness } = setup();
    const refused = {
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "auth_required", message: "Sign in.", retryable: false } },
    } as const;
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.emit(refused);
    await settle();
    await service.send(job.id, msg("two"), sam);
    const second = harness.last;
    expect(harness.sessions).toHaveLength(2);
    second.emit(refused);
    await settle();
    // Refused again by a process that started after the first refusal: the sign-in itself is bad.
    expect(second.closed).toBe(false);
    // A new sign-in clears that: the idle process is replaced.
    service.harnessSignedIn("usr_sam", "fake");
    await settle();
    expect(second.closed).toBe(true);
  });

  it("lets a job be restarted again after a new sign-in, even one made while it had no process", async () => {
    const { service, harness } = setup({ idleMs: 20 });
    const refused = {
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "auth_required", message: "Sign in.", retryable: false } },
    } as const;
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.emit(refused);
    await settle();
    await service.send(job.id, msg("two"), sam);
    harness.last.reply("done");
    await settle();
    // The idle release ends the process; the sign-in then finds none to restart.
    await new Promise((r) => setTimeout(r, 70));
    expect(harness.last.closed).toBe(true);
    service.harnessSignedIn("usr_sam", "fake");
    await service.send(job.id, msg("three"), sam);
    const fresh = harness.last;
    fresh.emit(refused);
    await settle();
    // A refusal after the new sign-in restarts again: the earlier one no longer counts against it.
    expect(fresh.closed).toBe(true);
  });

  it("starts a new process for a person's jobs on a harness when they sign in to it again", async () => {
    const { service, harness } = setup();
    const idle = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.reply("done");
    await settle();
    const busy = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("two") });
    const others = await service.start({ owner: "usr_priya", createdBy: priya, message: msg("three") });
    const [idleSession, busySession, othersSession] = harness.sessions;

    service.harnessSignedIn("usr_sam", "other-harness");
    await settle();
    expect(idleSession?.closed).toBe(false);

    service.harnessSignedIn("usr_sam", "fake");
    await settle();
    expect(idleSession?.closed).toBe(true);
    expect(busySession?.closed).toBe(false);
    expect(othersSession?.closed).toBe(false);

    busySession?.reply("done");
    await settle();
    expect(busySession?.closed).toBe(true);
    await service.send(idle.id, msg("again"), sam);
    expect(harness.last.launch.resumeFrom).toBe(`session-${idle.id}`);
    expect(service.get(busy.id).status).toBe("idle");
    expect(service.get(others.id).status).not.toBe("failed");
  });

  it("restarts a job for its owner's sign-in, not for the sign-in of whoever sends its messages", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.reply("done");
    await settle();
    await service.send(job.id, msg("from priya"), priya);
    harness.last.reply("done");
    await settle();
    const session = harness.last;

    service.harnessSignedIn("usr_priya", "fake");
    await settle();
    expect(session.closed).toBe(false);

    service.harnessSignedIn("usr_sam", "fake");
    await settle();
    expect(session.closed).toBe(true);
  });

  it("keeps the process of a harness that can't resume when what its jobs get changes", async () => {
    const { service, harness } = setup({
      harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, resume: false }),
    });
    await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.reply("done");
    await settle();
    service.deliveryChanged();
    await settle();
    expect(harness.last.closed).toBe(false);
  });

  it("stops idle harness processes and resumes them on the next message", async () => {
    const { service, harness } = setup({ idleMs: 20 });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    harness.last.reply("hi");
    await new Promise((r) => setTimeout(r, 50));
    expect(harness.last.closed).toBe(true);
    expect(service.isRunning(job.id)).toBe(false);
    await service.send(job.id, msg("still there?"), sam);
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.launch.resumeFrom).toBe(`session-${job.id}`);
  });

  it("keeps the saved Codex model after a space default change and records a deliberate switch once", async () => {
    const byDefault = { harness: "codex", model: "gpt-old" };
    const { service, harness, events } = setup({ byDefault, harness: new FakeHarness("codex") });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    harness.last.reply("hi");
    await settle();
    service.deliveryChanged();
    await vi.waitFor(() => expect(harness.last.closed).toBe(true));

    byDefault.model = "gpt-new";
    await service.send(job.id, msg("continue"), sam);
    expect(harness.last.launch).toMatchObject({ model: "gpt-old", resumeFrom: `session-${job.id}` });
    await service.setModel(job.id, "gpt-new", sam);
    await service.setModel(job.id, "gpt-new", sam);
    expect(service.get(job.id).model).toBe("gpt-new");
    expect(
      events
        .read(job.id, 0, 1000)
        .events.filter((e) => e.kind === "notice" && e.data.code === "codex_model_changed"),
    ).toHaveLength(1);
  });

  it("marks running turns interrupted before a VM restart", async () => {
    const { service, kinds } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("work") });
    await service.interruptAll();
    expect(service.get(job.id).status).toBe("interrupted");
    expect(kinds(job.id)).toContain("notice");
  });

  it("deletes a job with its events", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("x") });
    harness.last.reply("y");
    await settle();
    await service.delete(job.id);
    expect(() => service.get(job.id)).toThrow();
    expect(events.read(job.id, 0, 10).events).toEqual([]);
  });

  it("keeps the model options a job starts with, and hands new ones to the running harness", async () => {
    const { service, harness, events } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Plan the release"),
      model: "claude-opus-5-5",
      modelOptions: { effort: "high" },
    });
    expect(service.get(job.id)).toMatchObject({ model: "claude-opus-5-5", modelOptions: { effort: "high" } });
    await service.setModel(job.id, "claude-opus-5-5", sam, { effort: "low", fastMode: true });
    expect(harness.last.models).toEqual(["claude-opus-5-5"]);
    expect(harness.last.modelOptions).toEqual([{ effort: "low", fastMode: true }]);
    expect(service.get(job.id).modelOptions).toEqual({ effort: "low", fastMode: true });
    const changed = events.read(job.id, 0, 100).events.find((e) => e.kind === "job.model");
    expect(changed?.data).toMatchObject({
      to: "claude-opus-5-5",
      options: { effort: "low", fastMode: true },
    });
    // The same model and options again changes nothing.
    await service.setModel(job.id, "claude-opus-5-5", sam, { fastMode: true, effort: "low" });
    expect(harness.last.models).toHaveLength(1);
    await service.setModel(job.id, "claude-sonnet-5-5", sam);
    expect(service.get(job.id).modelOptions).toBeUndefined();
  });

  it("starts a new process on a model the running harness can't switch to, after the turn, resuming the session", async () => {
    const { service, harness } = setup();
    const idle = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.reply("done");
    await settle();
    const busy = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("two") });
    const [idleSession, busySession] = harness.sessions;
    if (idleSession) idleSession.modelSwitch = "restart";
    if (busySession) busySession.modelSwitch = "restart";

    await service.setModel(idle.id, "claude-fable-5-2", sam, { effort: "high" });
    await service.setModel(busy.id, "claude-fable-5-2", sam);
    await settle();
    expect(idleSession?.closed).toBe(true);
    // The running turn finishes in the process it started in.
    expect(busySession?.closed).toBe(false);
    busySession?.reply("done");
    await settle();
    expect(busySession?.closed).toBe(true);

    await service.send(idle.id, msg("again"), sam);
    expect(harness.last.launch).toMatchObject({
      jobId: idle.id,
      model: "claude-fable-5-2",
      resumeFrom: `session-${idle.id}`,
    });
    expect(service.get(idle.id).modelOptions).toEqual({ effort: "high" });
  });

  it("refuses harnesses that aren't installed", async () => {
    const { service } = setup();
    await expect(
      service.start({ owner: "usr_sam", createdBy: sam, message: msg("x"), harness: "codex" }),
    ).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

describe("job titles", () => {
  const titleOf = (id: string) =>
    db.get<{ title: string }>("select title from jobs where id = ?", [id])?.title;
  const modelSaying = (...replies: (string | Error)[]) => {
    const prompts: string[] = [];
    const model: BackgroundModel = {
      complete: async (prompt) => {
        prompts.push(prompt);
        const r = replies.shift() ?? "";
        if (r instanceof Error) throw r;
        return r;
      },
    };
    return { model, prompts };
  };

  it("starts from a trimmed first line cut at a boundary", async () => {
    const { service } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg(
        "  Please   migrate the billing tables to the new schema. Then check the nightly report job.\nMore",
      ),
    });
    expect(job.title).toBe("Please migrate the billing tables to the new schema.");
  });

  it("asks the background model once, after the first turn, and publishes job.title", async () => {
    const { model, prompts } = modelSaying('"🛠️ Migrate Billing Tables"', "🧪 Second");
    const { service, harness, events } = setup({ titleModel: () => model });
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("fix the billing migration"),
    });
    harness.last.reply("Migrated.");
    await settle();
    await settle();
    expect(titleOf(job.id)).toBe("🛠️ Migrate Billing Tables");
    expect(prompts[0]).toContain("fix the billing migration");
    expect(prompts[0]).toContain("Migrated.");
    expect(events.read(job.id, 0, 1000).events.some((e) => e.kind === "job.title")).toBe(true);
    await service.send(job.id, msg("and again"), sam);
    harness.last.reply("Done again.");
    await settle();
    await settle();
    expect(prompts).toHaveLength(1);
    expect(titleOf(job.id)).toBe("🛠️ Migrate Billing Tables");
  });

  it("never replaces a title a person set", async () => {
    const { model, prompts } = modelSaying("🛠️ Generated");
    const { service, harness } = setup({ titleModel: () => model });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("fix it") });
    service.rename(job.id, "My title");
    harness.last.reply("ok");
    await settle();
    await settle();
    expect(prompts).toHaveLength(0);
    expect(titleOf(job.id)).toBe("My title");
  });

  it("keeps the first-line title when the model fails or rambles", async () => {
    for (const reply of [new Error("down"), "Here is a title for that.", `🛠️ ${"x".repeat(100)}`]) {
      const { model } = modelSaying(reply);
      const { service, harness } = setup({ titleModel: () => model });
      const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("fix it") });
      harness.last.reply("ok");
      await settle();
      await settle();
      expect(titleOf(job.id)).toBe("fix it");
      db.close();
    }
  });

  it("asks a job to name itself while its title is a placeholder, keeps its name, and never overrides a person's", async () => {
    const { model, prompts } = modelSaying("🛠️ Generated");
    const { service, harness } = setup({ titleModel: () => model });
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("fix the nightly report"),
    });
    expect(harness.last.launch.guidance?.join(" ")).toContain("jobs_setTitle");
    expect(service.setTitleByAgent(job.id, "  📊 Fix the nightly report  ")).toMatchObject({
      title: "📊 Fix the nightly report",
      changed: true,
      jobId: job.id,
    });
    harness.last.reply("Fixed.");
    await settle();
    await settle();
    // The job's own name stands: the background model isn't asked.
    expect(prompts).toHaveLength(0);
    expect(titleOf(job.id)).toBe("📊 Fix the nightly report");
    service.rename(job.id, "Report work");
    expect(service.setTitleByAgent(job.id, "🧪 Something else")).toMatchObject({
      title: "Report work",
      changed: false,
    });
    expect(titleOf(job.id)).toBe("Report work");
  });

  it("tells every harness to save skills in the space's skills, not its own folders", async () => {
    const { service, harness } = setup();
    await service.start({ owner: "usr_sam", createdBy: sam, message: msg("make a skill for invoices") });
    const guidance = harness.last.launch.guidance?.join(" ") ?? "";
    expect(guidance).toContain("skills_edit");
    expect(guidance).toContain("/space/skills/<name>/");
    expect(guidance).toContain("~/.claude/skills");
  });

  it("tells every harness to start sub-agents with jobs_start on the model the person names", async () => {
    const { service, harness } = setup();
    await service.start({ owner: "usr_sam", createdBy: sam, message: msg("ask a Fable 5.2 subagent") });
    const guidance = harness.last.launch.guidance?.join(" ") ?? "";
    expect(guidance).toContain("always pass that model");
    expect(guidance).toContain("instead of your harness's own sub-agent tools");
  });

  it("tells every harness at start to close the terminals and tabs it opened before its final reply", async () => {
    const { service, harness } = setup();
    await service.start({ owner: "usr_sam", createdBy: sam, message: msg("start the dev server") });
    const guidance = harness.last.launch.guidance?.join(" ") ?? "";
    expect(guidance).toContain("before your final reply to a request, stop every terminal you started");
    expect(guidance).toContain("say what you kept open and why");
  });

  it("keeps asking a job it named itself to keep its title current, and stops once a person names it", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("fix the report") });
    service.setTitleByAgent(job.id, "📊 Fix the report");
    harness.last.crash();
    await settle();
    await service.send(job.id, msg("now the invoices"), sam);
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.launch.guidance?.join(" ")).toContain("jobs_setTitle");
    expect(service.setTitleByAgent(job.id, "🧾 Fix the invoices")).toMatchObject({
      title: "🧾 Fix the invoices",
      changed: true,
      jobId: job.id,
    });
    service.rename(job.id, "Billing");
    harness.last.crash();
    await settle();
    await service.send(job.id, msg("and the totals"), sam);
    expect(harness.sessions).toHaveLength(3);
    expect(harness.last.launch.guidance?.join(" ")).not.toContain("jobs_setTitle");
    expect(harness.last.launch.guidance?.join(" ")).toContain("Answer normally in text or Markdown");
  });

  it("takes the harness's own title unless the job was renamed", async () => {
    const { service, harness } = setup();
    const a = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
    harness.last.emit({ kind: "job.title", data: { title: "Harness name" } });
    await settle();
    expect(titleOf(a.id)).toBe("Harness name");
    service.rename(a.id, "Mine");
    harness.last.emit({ kind: "job.title", data: { title: "Harness again" } });
    await settle();
    expect(titleOf(a.id)).toBe("Mine");
  });
});

describe("jobs carried over without a harness session (imported from v1)", () => {
  /** An idle job as the v1 importer leaves it: a transcript, a v1 model id, no permission mode, no session. */
  function imported(events: JobEventStore, model: string | null) {
    db.run(
      `insert into jobs (id, title, title_source, harness, model, owner_id, created_by, status, workdir, permission_mode, created_at, updated_at)
       values ('job_v1', 'Plan a weekend in Porto', 'manual', 'fake', ?, 'usr_sam', ?, 'idle', '/work', null, '2026-03-07T10:00:00Z', '2026-03-07T10:06:00Z')`,
      [model, JSON.stringify(sam)],
    );
    const turn = (n: number, question: string, steps: string[], answer: string) => [
      { kind: "turn.started" as const, turnId: `t${n}`, data: { by: sam, messageId: `u${n}` } },
      {
        kind: "message.user" as const,
        turnId: `t${n}`,
        data: { messageId: `u${n}`, text: question, attachments: [] },
      },
      ...steps.map((title, i) => ({
        kind: "tool.started" as const,
        turnId: `t${n}`,
        data: { callId: `c${n}_${i}`, name: "file", title, category: "read" as const, input: {} },
      })),
      {
        kind: "thinking" as const,
        turnId: `t${n}`,
        data: { messageId: `a${n}`, text: "Private reasoning." },
      },
      { kind: "message.assistant" as const, turnId: `t${n}`, data: { messageId: `a${n}`, text: answer } },
      { kind: "turn.ended" as const, turnId: `t${n}`, data: { outcome: "done" as const } },
    ];
    events.append("job_v1", [
      { kind: "job.created", data: { harness: "fake", createdBy: sam, title: "Plan a weekend in Porto" } },
      ...turn(
        1,
        "Plan a weekend in Porto from my notes.",
        ["trips/porto.md", "trips/trains.md"],
        "Friday train, Saturday in the Douro valley.",
      ),
      ...turn(
        2,
        "Which train should I take?",
        [],
        "<think>The 09:00 is fastest.</think>Take the 09:00 Alfa Pendular.",
      ),
      {
        kind: "notice",
        data: { level: "info", code: "imported_v1", text: "Imported from TurnPanel v1." },
      },
    ]);
  }

  it("hands the harness the conversation so far, says so once, and resumes its own session after", async () => {
    const { service, harness, events, kinds } = setup();
    imported(events, null);
    // A job from before permission modes is in the space's default.
    expect(service.get("job_v1").permissionMode).toBe("ask");
    await service.send("job_v1", msg("And what should I pack?"), sam);
    const launch = harness.last.launch;
    expect(launch.permissionMode).toBe("ask");
    expect(launch.resumeFrom).toBeUndefined();
    expect(launch.history?.map((m) => [m.role, m.text])).toEqual([
      ["user", "Plan a weekend in Porto from my notes."],
      [
        "assistant",
        "[Steps taken: trips/porto.md; trips/trains.md]\n\nFriday train, Saturday in the Douro valley.",
      ],
      ["user", "Which train should I take?"],
      ["assistant", "Take the 09:00 Alfa Pendular."],
    ]);
    expect(harness.last.sent[0]?.message.text).toBe("And what should I pack?");
    const notice = events
      .read("job_v1", 0, 1000)
      .events.find((e) => e.kind === "notice" && e.data.code === "continued_from_transcript");
    expect(notice?.data).toMatchObject({ level: "info" });
    expect(notice && "text" in notice.data ? notice.data.text : "").toContain("the last 4 messages");

    harness.last.reply("Pack a light jacket.");
    await settle();
    // The next process resumes the harness's own session and gets no transcript.
    await service.archive("job_v1", sam, false);
    await service.archive("job_v1", sam, true);
    await service.send("job_v1", msg("Thanks."), sam);
    expect(harness.last.launch.resumeFrom).toBe("session-job_v1");
    expect(harness.last.launch.history).toBeUndefined();
    expect(kinds("job_v1").filter((k) => k === "notice")).toHaveLength(2);
  });

  it("keeps only the last messages within a budget, starting at a person's message", async () => {
    const { service, harness, events } = setup();
    imported(events, null);
    events.append("job_v1", [
      { kind: "message.assistant", data: { messageId: "x", text: "y".repeat(70_000) } },
    ]);
    await service.send("job_v1", msg("Next"), sam);
    const history = harness.last.launch.history ?? [];
    expect(history[0]?.role).toBe("user");
    expect(history.reduce((n, m) => n + m.text.length, 0)).toBeLessThan(70_000);
  });

  it("continues a v1 model id on the same model here, with a notice", async () => {
    const items = [
      { id: "local/tiny-chat", kind: "local" as const },
      { id: "openrouter/openai/gpt-6-sol", kind: "provider" as const },
    ];
    const { service, harness, events } = setup({
      chooseModel: async (job) => chooseJobModel(job.model, items, null),
    });
    imported(events, "openai/gpt-6-sol");
    await service.send("job_v1", msg("Go on"), sam);
    expect(harness.last.launch.model).toBe("openrouter/openai/gpt-6-sol");
    expect(service.get("job_v1").model).toBe("openrouter/openai/gpt-6-sol");
    const recorded = events.read("job_v1", 0, 1000).events;
    expect(recorded.find((e) => e.kind === "job.model")?.data).toMatchObject({
      from: "openai/gpt-6-sol",
      to: "openrouter/openai/gpt-6-sol",
      by: sam,
    });
    expect(recorded.some((e) => e.kind === "notice" && e.data.code === "model_renamed")).toBe(true);
  });

  it("falls back to the space's default model when the v1 model isn't set up, and says so", async () => {
    const items = [{ id: "local/tiny-chat", kind: "local" as const }];
    const { service, harness, events } = setup({
      chooseModel: async (job) => chooseJobModel(job.model, items, "local/tiny-chat"),
    });
    imported(events, "gpt-6-sol");
    await service.send("job_v1", msg("Go on"), sam);
    expect(harness.last.launch.model).toBe("local/tiny-chat");
    const notice = events
      .read("job_v1", 0, 1000)
      .events.find((e) => e.kind === "notice" && e.data.code === "model_fallback");
    expect(notice && "text" in notice.data ? notice.data.text : "").toBe(
      "This job used gpt-6-sol, which isn't set up here; continuing with local/tiny-chat.",
    );
  });

  it("asks for a model, and starts nothing, when the v1 model isn't set up and there is no default", async () => {
    const items: { id: string; kind: "local" }[] = [];
    const { service, harness, events } = setup({
      chooseModel: async (job) => chooseJobModel(job.model, items, null),
    });
    imported(events, "turnpanel-free");
    for (let i = 0; i < 3; i++) {
      await expect(service.send("job_v1", msg("Go on"), sam)).rejects.toThrow(
        "This job used turnpanel-free, which isn't set up here. Choose a model in the model picker, then send your message again.",
      );
    }
    expect(harness.sessions).toHaveLength(0);
    // Not counted as a crash. Each message stays in the transcript, its turn ended with the notice under it.
    expect(service.get("job_v1").status).toBe("failed");
    const recorded = events.read("job_v1", 0, 1000).events;
    const notices = recorded.filter((e) => e.kind === "notice" && e.data.code === "model_unavailable");
    expect(notices).toHaveLength(3);
    expect(recorded.filter((e) => e.kind === "message.user" && e.data.text === "Go on")).toHaveLength(3);
    expect(
      recorded
        .filter((e) => e.kind === "turn.ended")
        .map((e) => e.data)
        .slice(-3),
    ).toEqual([{ outcome: "failed" }, { outcome: "failed" }, { outcome: "failed" }]);
    // Once the person picks a model, the next message goes through on it.
    items.push({ id: "local/tiny-chat", kind: "local" });
    await service.setModel("job_v1", "local/tiny-chat", sam);
    await service.send("job_v1", msg("Go on"), sam);
    expect(harness.last.launch.model).toBe("local/tiny-chat");
  });
});

describe("switching accounts when one runs out (harnesses.md §6, Several accounts)", () => {
  const limitReached = {
    kind: "turn.ended" as const,
    data: {
      outcome: "failed" as const,
      error: {
        code: "rate_limited",
        message: "Claude Code is rate limited. Try again in a few minutes. Claude AI usage limit reached",
        retryable: true,
      },
    },
  };
  /** Two accounts, in the order given; each limit moves on, the last one says every account is out. */
  function accounts(opts: { on: boolean; names?: string[] }) {
    const names = opts.names ?? ["Work", "Personal"];
    let at = 0;
    const calls: string[] = [];
    const hooks: JobAccounts = {
      rotates: () => opts.on,
      limited: async (_job, service): Promise<AccountSwitch> => {
        calls.push(`limited:${service}`);
        if (at + 1 >= names.length) return { kind: "exhausted", label: "Claude Code", accounts: names };
        at += 1;
        return { kind: "switched", label: "Claude Code", from: names[at - 1] ?? "", to: names[at] ?? "" };
      },
      starting: async () => {
        calls.push("starting");
        return [];
      },
    };
    return { hooks, calls };
  }
  const notices = (events: JobEventStore, jobId: string) =>
    events
      .read(jobId, 0, 1000)
      .events.filter((e) => e.kind === "notice")
      .map((e) => (e.data as { code: string; text: string }).code);

  it("with switching off, a usage limit pauses until reset without rotating", async () => {
    const { hooks, calls } = accounts({ on: false });
    const { service, harness, events } = setup({ accounts: hooks });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    harness.last.emit(limitReached);
    await settle();
    expect(calls).toEqual(["starting"]);
    expect(notices(events, job.id)).toEqual([]);
    expect(harness.sessions).toHaveLength(1);
    expect(harness.last.closed).toBe(true);
    expect(service.get(job.id).status).toBe("paused_usage_limit");
    expect(service.continuesByItself(job.id)).toBe(true);
  });

  it("with it on, moves to the next account, says so, and sends a turn that did nothing again", async () => {
    const { hooks, calls } = accounts({ on: true });
    const { service, harness, events } = setup({ accounts: hooks });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    const first = harness.last;
    first.emit(limitReached);
    await settle();
    expect(calls).toEqual(["starting", "limited:harness", "starting"]);
    // The old process ends: the next one starts with the account now in use.
    expect(first.closed).toBe(true);
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.sent.map((s) => s.message.text)).toEqual(["hello"]);
    const notice = events
      .read(job.id, 0, 1000)
      .events.find((e) => e.kind === "notice" && (e.data as { code: string }).code === "account_switched");
    expect((notice?.data as { text: string } | undefined)?.text).toBe(
      "Switched Claude Code from Work to Personal: Work ran out of usage or hit a rate limit. Sending your message again.",
    );
    harness.last.reply("Done.");
    await settle();
    expect(service.get(job.id).status).toBe("idle");
  });

  it("doesn't send a turn again that already ran a tool; the next message uses the new account", async () => {
    const { hooks } = accounts({ on: true });
    const { service, harness, events } = setup({ accounts: hooks });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("deploy it") });
    harness.last.emit({
      kind: "tool.started",
      data: { callId: "c1", name: "Bash", title: "Run the deploy", category: "execute", input: {} },
    });
    harness.last.emit(limitReached);
    await settle();
    expect(harness.sessions).toHaveLength(1);
    expect(harness.last.closed).toBe(true);
    const text = events
      .read(job.id, 0, 1000)
      .events.filter((e) => e.kind === "notice")
      .map((e) => (e.data as { text: string }).text)
      .at(-1);
    expect(text).toContain("Send your message again to continue.");
    await service.send(job.id, msg("go on"), sam);
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.sent.map((s) => s.message.text)).toEqual(["go on"]);
  });

  it("when every account is out, pauses with a clear message and waits for reset", async () => {
    const { hooks, calls } = accounts({ on: true, names: ["Work"] });
    const { service, harness, events } = setup({ accounts: hooks });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    harness.last.emit(limitReached);
    await settle();
    expect(calls).toEqual(["starting", "limited:harness"]);
    expect(harness.sessions).toHaveLength(1);
    expect(notices(events, job.id)).toEqual(["accounts_exhausted"]);
    const text = events
      .read(job.id, 0, 1000)
      .events.filter((e) => e.kind === "notice")
      .map((e) => (e.data as { text: string }).text);
    expect(text[0]).toContain("Every Claude Code account TurnPanel switches between is out of usage");
    expect(text[0]).toContain("waits for usage");
    expect(service.get(job.id).status).toBe("paused_usage_limit");
  });

  it("when every account is out, messages queued behind the turn aren't sent, and say so", async () => {
    const { hooks } = accounts({ on: true, names: ["Work"] });
    const harness = new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: false });
    const { service, events } = setup({ accounts: hooks, harness });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    await service.send(job.id, msg("and this"), sam);
    harness.last.emit(limitReached);
    await settle();
    expect(harness.sessions).toHaveLength(1);
    expect(harness.last.sent.map((m) => m.message.text)).toEqual(["hello"]);
    expect(notices(events, job.id)).toEqual(["message_queued", "accounts_exhausted", "queued_not_sent"]);
  });

  it("a job stopped while the account switches isn't sent again", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { service, harness } = setup({
      accounts: {
        rotates: () => true,
        limited: async () => {
          await gate;
          return { kind: "switched", label: "Claude Code", from: "Work", to: "Personal" };
        },
        starting: async () => [],
      },
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    harness.last.emit(limitReached);
    await settle();
    await service.stop(job.id);
    release();
    await settle();
    expect(harness.sessions).toHaveLength(1);
    // The next message isn't stopped by the stop that came before it.
    await service.send(job.id, msg("go on"), sam);
    await settle();
    expect(harness.last.sent.map((m) => m.message.text)).toEqual(["go on"]);
  });

  it("puts GitHub's rate limit in a tool's output down to the GitHub account, and restarts after the turn", async () => {
    const { hooks, calls } = accounts({ on: true });
    const { service, harness, events } = setup({ accounts: hooks });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("open a PR") });
    const first = harness.last;
    // A file that only mentions the words, read by a call that worked, doesn't count.
    first.emit({
      kind: "tool.output",
      data: { callId: "c0", text: "docs: API rate limit exceeded means..." },
    });
    first.emit({ kind: "tool.ended", data: { callId: "c0", status: "ok" } });
    await settle();
    expect(calls).toEqual(["starting"]);
    for (const callId of ["c1", "c2"]) {
      first.emit({
        kind: "tool.output",
        data: { callId, text: "HTTP 403: API rate limit exceeded for user ID 101." },
      });
      first.emit({ kind: "tool.ended", data: { callId, status: "error" } });
    }
    await settle();
    // Once per process, and the running turn goes on.
    expect(calls).toEqual(["starting", "limited:github"]);
    expect(first.closed).toBe(false);
    expect(notices(events, job.id)).toEqual(["account_switched"]);
    first.reply("Done.");
    await settle();
    // Its turn over, the process ends, and the next message starts one with the new token.
    expect(first.closed).toBe(true);
    await service.send(job.id, msg("try again"), sam);
    expect(harness.sessions).toHaveLength(2);
  });

  it("notes a switch made as a process starts", async () => {
    const { service, events } = setup({
      accounts: {
        rotates: () => true,
        limited: async () => undefined,
        starting: async () => [{ kind: "switched", label: "Claude Code", from: "Work", to: "Personal" }],
      },
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    const notice = events.read(job.id, 0, 1000).events.find((e) => e.kind === "notice");
    expect((notice?.data as { text: string } | undefined)?.text).toBe(
      "Switched Claude Code from Work to Personal, because Work ran out of usage.",
    );
  });
});

describe("continuing by itself after a usage limit (harnesses.md §6, Continuing by itself)", () => {
  const limitReached = (resetsAt?: string) => ({
    kind: "turn.ended" as const,
    data: {
      outcome: "failed" as const,
      error: {
        code: "rate_limited",
        message: "Claude Code is rate limited. Try again in a few minutes. Claude AI usage limit reached",
        retryable: true,
        ...(resetsAt ? { resetsAt } : {}),
      },
    },
  });
  const ranATool = {
    kind: "tool.started" as const,
    data: { callId: "c1", name: "Bash", title: "Run the migration", category: "execute" as const, input: {} },
  };
  const on = { enabled: true, limit: 5 };

  /**
   * A person's accounts, in order: each limit moves to the next; past the last, every one is out until `freeAt`
   * (then `nextFree` says the job may go on).
   */
  function accounts(names = ["Work", "Personal"]) {
    let at = 0;
    const state = { freeAt: null as string | null, now: () => Date.now() };
    const calls: { service: string; resetsAt?: string | undefined; continuing?: boolean | undefined }[] = [];
    const listeners: ((personId: string, service: string) => void)[] = [];
    const billed: string[] = [];
    const hooks: JobAccounts = {
      rotates: () => true,
      limited: async (_job, service, opts): Promise<AccountSwitch> => {
        calls.push({ service, resetsAt: opts?.resetsAt, continuing: opts?.continuing });
        if (at + 1 >= names.length)
          return { kind: "exhausted", label: "Claude Code", accounts: names, resumeAt: state.freeAt };
        at += 1;
        return { kind: "switched", label: "Claude Code", from: names[at - 1] ?? "", to: names[at] ?? "" };
      },
      starting: async () => [],
      nextFree: () => {
        const now = state.now();
        return state.freeAt && Date.parse(state.freeAt) > now ? state.freeAt : null;
      },
      billsExtra: (job) => void billed.push(job.id),
      onChange: (listener) => {
        listeners.push(listener);
        return () => {};
      },
    };
    const changed = (personId: string, service: string) => {
      for (const l of listeners) l(personId, service);
    };
    return { hooks, calls, state, billed, changed };
  }
  const notices = (events: JobEventStore, jobId: string) =>
    events
      .read(jobId, 0, 1000)
      .events.filter((e) => e.kind === "notice")
      .map((e) => e.data as { code: string; text: string });
  const usageTask = (service: JobService, jobId: string) =>
    service.get(jobId).tasks?.find((t) => t.taskId === "usage-wait");

  it("tells usage and rate limits apart from other failures, by the harness's code", () => {
    expect(isUsageLimit({ code: "rate_limited", message: "x" })).toBe(true);
    expect(isUsageLimit({ code: "billing_error", message: "x" })).toBe(true);
    for (const code of [
      "auth_required",
      "provider_error",
      "invalid_request",
      "harness_error",
      "context_exceeded",
    ])
      expect(isUsageLimit({ code, message: "You've hit your usage limit (rate limit)" })).toBe(false);
  });

  it("switches account, resumes the same session and continues the work, and the chat says so", async () => {
    const { hooks, calls } = accounts();
    const { service, harness, events } = setup({ accounts: hooks, autoContinue: on });
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("migrate the database"),
    });
    const first = harness.last;
    first.emit(ranATool);
    first.emit(limitReached("2026-11-03T15:00:00.000Z"));
    await settle();
    expect(calls).toEqual([{ service: "harness", resetsAt: "2026-11-03T15:00:00.000Z", continuing: true }]);
    expect(first.closed).toBe(true);
    // The same conversation: the new process resumes the harness's session on the account now in use.
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.launch.resumeFrom).toBe(first.resumeRef);
    expect(harness.last.sent.map((m) => readSystemNote(m.message.text)?.agentText ?? m.message.text)).toEqual(
      [CONTINUE_AFTER_LIMIT],
    );
    expect(CONTINUE_AFTER_LIMIT).toContain("may not have finished");
    expect(notices(events, job.id).map((n) => n.text)).toContain(
      "Usage limit reached on Work. Switched Claude Code to Personal and continued.",
    );
    // The continue is sent as whoever started the interrupted turn.
    const started = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "turn.started");
    expect(started.at(-1)?.data).toMatchObject({ by: sam });
    harness.last.reply("Migrated.");
    await settle();
    expect(service.get(job.id).status).toBe("idle");
  });

  it("sends a turn that did nothing again rather than a continue", async () => {
    const { hooks } = accounts();
    const { service, harness, events } = setup({ accounts: hooks, autoContinue: on });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    harness.last.emit(limitReached());
    await settle();
    expect(harness.last.sent.map((m) => m.message.text)).toEqual(["hello"]);
    expect(notices(events, job.id).map((n) => n.code)).toEqual(["account_switched"]);
  });

  it.each([
    { code: "auth_required", restarts: true },
    { code: "provider_error", restarts: false },
    { code: "harness_error", restarts: false },
  ])("doesn't switch accounts or automatically continue after $code", async ({ code, restarts }) => {
    const { hooks, calls } = accounts();
    const { service, harness } = setup({ accounts: hooks, autoContinue: on });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("hello") });
    const first = harness.last;
    first.emit({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code, message: "rate limit? network down", retryable: true } },
    });
    await settle();
    expect(calls).toEqual([]);
    expect(harness.sessions).toHaveLength(1);
    expect(first.sent.map((turn) => turn.message.text)).toEqual(["hello"]);
    expect(first.closed).toBe(restarts);
    await expect(service.send(job.id, msg("again"), sam)).resolves.toBe("turn");
    expect(harness.sessions).toHaveLength(restarts ? 2 : 1);
  });

  it("with the setting off, a job that ran a tool waits for a message as before", async () => {
    const { hooks, calls } = accounts();
    const { service, harness, events } = setup({
      accounts: hooks,
      autoContinue: { enabled: false, limit: 5 },
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("deploy") });
    harness.last.emit(ranATool);
    harness.last.emit(limitReached());
    await settle();
    expect(calls[0]?.continuing).toBe(false);
    expect(harness.sessions).toHaveLength(1);
    expect(notices(events, job.id).at(-1)?.text).toContain("Send your message again to continue.");
    expect(usageTask(service, job.id)).toBeUndefined();
  });

  it("continues by itself only so many times in a row, then waits for a person", async () => {
    const { hooks } = accounts(["A", "B", "C", "D", "E", "F"]);
    const { service, harness, events } = setup({
      accounts: hooks,
      autoContinue: { enabled: true, limit: 2 },
    });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("long task") });
    for (let i = 0; i < 3; i += 1) {
      harness.last.emit(ranATool);
      harness.last.emit(limitReached());
      await settle();
    }
    expect(harness.sessions).toHaveLength(3);
    const last = notices(events, job.id).at(-1);
    expect(last?.code).toBe("auto_continue_stopped");
    expect(last?.text).toContain("2 times in a row");
    // A turn that ends well clears the count.
    await service.send(job.id, msg("go on"), sam);
    harness.last.reply("Done.");
    await settle();
    await service.send(job.id, msg("next step"), sam);
    harness.last.emit(ranATool);
    harness.last.emit(limitReached());
    await settle();
    expect(readSystemNote(harness.last.sent.at(-1)?.message.text ?? "")?.agentText).toBe(
      CONTINUE_AFTER_LIMIT,
    );
  });

  it("doesn't continue by itself on an account that bills extra usage, and marks one that does", async () => {
    const { hooks, billed } = accounts();
    const limited = hooks.limited;
    hooks.limited = async (job, service, opts) => {
      const outcome = await limited(job, service, opts);
      return outcome?.kind === "switched" ? { ...outcome, billsExtra: true } : outcome;
    };
    const { service, harness, events } = setup({ accounts: hooks, autoContinue: on });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("work") });
    harness.last.emit({
      kind: "notice",
      data: { level: "info", code: "bills_extra", text: "Claude Code is using this account's extra usage." },
    });
    await settle();
    expect(billed).toEqual([job.id]);
    harness.last.emit(ranATool);
    harness.last.emit(limitReached());
    await settle();
    expect(harness.sessions).toHaveLength(1);
    expect(notices(events, job.id).at(-1)?.text).toContain("bills extra usage");
  });

  describe("when every account is out", () => {
    afterEach(() => vi.useRealTimers());
    const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

    it("waits for usage until the reset, then continues by itself", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: new Date("2026-11-03T12:00:00Z"),
      });
      const { hooks, state } = accounts(["Work"]);
      state.freeAt = "2026-11-03T14:00:00.000Z";
      const { service, harness, events } = setup({ accounts: hooks, autoContinue: on });
      const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("refactor") });
      harness.last.emit(ranATool);
      harness.last.emit(limitReached("2026-11-03T14:00:00.000Z"));
      await tick();
      expect(harness.sessions).toHaveLength(1);
      expect(service.get(job.id).status).toBe("paused_usage_limit");
      expect(service.continuesByItself(job.id)).toBe(true);
      expect(usageTask(service, job.id)).toMatchObject({
        kind: "wakeup",
        title: "Waiting for usage",
        status: "running",
        dueAt: "2026-11-03T14:00:00.000Z",
      });
      expect(notices(events, job.id).at(-1)?.text).toContain("continues by itself once one resets");
      // Nothing is tried before then.
      await tick(60 * 60_000);
      expect(harness.sessions).toHaveLength(1);
      await tick(61 * 60_000);
      expect(harness.sessions).toHaveLength(2);
      expect(harness.last.sent).toHaveLength(1);
      expect(readSystemNote(harness.last.sent[0]?.message.text ?? "")?.agentText).toBe(
        `${CONTINUE_AFTER_LIMIT}\n\n[System: helper status]\nPaused: usage limit, resumes 2026-11-03T14:00:00.000Z.`,
      );
      // The wait ended, and the new turn cleared it from the job's tasks.
      expect(usageTask(service, job.id)).toBeUndefined();
      expect(service.continuesByItself(job.id)).toBe(false);
      expect(notices(events, job.id).map((n) => n.code)).toContain("continuing_after_limit");
    });

    it("backs off while usage remains unavailable and keeps the job paused", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: new Date("2026-11-03T12:00:00Z"),
      });
      const { hooks, state } = accounts(["Work"]);
      // Usage never comes back: each check says it is still out for another minute.
      state.freeAt = "2026-11-03T12:01:00.000Z";
      state.now = () => {
        state.freeAt = new Date(Date.now() + 60_000).toISOString();
        return Date.now();
      };
      const { service, harness, events } = setup({ accounts: hooks, autoContinue: on });
      const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("refactor") });
      harness.last.emit(ranATool);
      harness.last.emit(limitReached());
      await tick();
      const dues: string[] = [];
      for (let i = 0; i < 10 && usageTask(service, job.id)?.status === "running"; i += 1) {
        const due = usageTask(service, job.id)?.dueAt ?? "";
        dues.push(due);
        await tick(Date.parse(due) - Date.now() + 1);
      }
      const gaps = dues.slice(1).map((d, i) => Date.parse(d) - Date.parse(dues[i] ?? ""));
      // Backoff grows to its cap; reaching the cap must not abandon paused work.
      expect(dues).toHaveLength(10);
      for (let i = 1; i < gaps.length; i += 1) expect(gaps[i] ?? 0).toBeGreaterThanOrEqual(gaps[i - 1] ?? 0);
      expect(harness.sessions).toHaveLength(1);
      expect(usageTask(service, job.id)?.status).toBe("running");
      expect(notices(events, job.id).some((n) => n.code === "usage_wait_ended")).toBe(false);
      expect(service.continuesByItself(job.id)).toBe(true);
    });

    it("goes on at once when the person's accounts change and one has usage", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: new Date("2026-11-03T12:00:00Z"),
      });
      const { hooks, state, changed } = accounts(["Work"]);
      state.freeAt = "2026-11-03T17:00:00.000Z";
      const { service, harness } = setup({ accounts: hooks, autoContinue: on });
      await service.start({ owner: "usr_sam", createdBy: sam, message: msg("refactor") });
      harness.last.emit(ranATool);
      harness.last.emit(limitReached());
      await tick();
      // A change that frees nothing changes nothing.
      changed("usr_sam", "fake");
      await tick();
      expect(harness.sessions).toHaveLength(1);
      // The person adds an account.
      state.freeAt = null;
      changed("usr_priya", "fake");
      await tick();
      expect(harness.sessions).toHaveLength(1);
      changed("usr_sam", "fake");
      await tick();
      expect(harness.sessions).toHaveLength(2);
      expect(
        harness.last.sent.map((m) => readSystemNote(m.message.text)?.agentText ?? m.message.text),
      ).toEqual([CONTINUE_AFTER_LIMIT]);
    });

    it("a message, or stopping the job, ends the wait", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: new Date("2026-11-03T12:00:00Z"),
      });
      const { hooks, state } = accounts(["Work"]);
      state.freeAt = "2026-11-03T13:00:00.000Z";
      const { service, harness } = setup({ accounts: hooks, autoContinue: on });
      const one = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
      harness.last.emit(ranATool);
      harness.last.emit(limitReached());
      await tick();
      await service.send(one.id, msg("do this instead"), sam);
      expect(usageTask(service, one.id)).toBeUndefined();
      expect(harness.last.sent.map((m) => m.message.text)).toEqual(["do this instead"]);
      harness.last.emit(ranATool);
      harness.last.emit(limitReached());
      await tick();
      expect(usageTask(service, one.id)?.status).toBe("running");
      await service.stop(one.id);
      expect(usageTask(service, one.id)?.status).toBe("stopped");
      const sessions = harness.sessions.length;
      await tick(3 * 60 * 60_000);
      expect(harness.sessions).toHaveLength(sessions);
    });

    it("waits again after TurnPanel restarts, until the same time", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: new Date("2026-11-03T12:00:00Z"),
      });
      const { hooks, state } = accounts(["Work"]);
      state.freeAt = "2026-11-03T13:00:00.000Z";
      const first = setup({ accounts: hooks, autoContinue: on });
      const job = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("one") });
      first.harness.last.emit(ranATool);
      first.harness.last.emit(limitReached("2026-11-03T13:00:00.000Z"));
      await tick();
      const due = usageTask(first.service, job.id)?.dueAt;
      const again = setup({ accounts: hooks, autoContinue: on, restart: true });
      expect(usageTask(again.service, job.id)).toMatchObject({ status: "running", dueAt: due });
      expect(again.service.continuesByItself(job.id)).toBe(true);
      await tick(61 * 60_000);
      expect(again.harness.sessions).toHaveLength(1);
      expect(
        again.harness.last.sent.map((m) => readSystemNote(m.message.text)?.agentText ?? m.message.text),
      ).toEqual([CONTINUE_AFTER_LIMIT]);
    });

    it("a temporary job isn't archived while it waits", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: new Date("2026-11-03T12:00:00Z"),
      });
      const { hooks, state } = accounts(["Work"]);
      state.freeAt = "2026-11-03T13:00:00.000Z";
      const { service, harness } = setup({ accounts: hooks, autoContinue: on });
      const job = await service.start({
        owner: "usr_sam",
        createdBy: sam,
        message: msg("one"),
        temporary: true,
      });
      harness.last.emit(ranATool);
      harness.last.emit(limitReached());
      await tick();
      expect(service.get(job.id).archivedAt).toBeNull();
      await tick(61 * 60_000);
      harness.last.reply("Done.");
      await tick();
      expect(service.get(job.id).archivedAt).not.toBeNull();
    });
  });
});

describe("account allowance warnings", () => {
  it("requires high active-account session/weekly usage, then updates one root notice per window", async () => {
    const harness = new FakeHarness("claude-code", { ...FAKE_CAPABILITIES, steering: true });
    const { service, events } = setup({
      harness,
      limit: 0,
      byDefault: { harness: "claude-code", model: null },
    });
    const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("root") });
    const window = { id: "five_hour", label: "Session", usedPercent: 92, resetsAt: "2099-11-05T21:00:00Z" };
    const warn = (w = window, person = sam.id, account = "active-account") =>
      service.warnUsage(person, "claude-code", account, [w]);
    const notices = () =>
      events
        .read(root.id, 0, 100)
        .events.filter((e) => e.kind === "notice" && e.data.code.startsWith("usage_limit_"));
    for (const usedPercent of [0, 16, 89.99, NaN, Infinity, 120]) warn({ ...window, usedPercent });
    for (const id of ["seven_day_opus", "requests_per_minute", "unknown"]) warn({ ...window, id });
    for (const resetsAt of ["", "invalid", "2000-01-01T00:00:00Z"]) warn({ ...window, resetsAt });
    warn(window, "usr_other");
    expect(notices()).toHaveLength(0);
    // A root with no sub-agents must still see a real high-usage reading.
    warn({ ...window, usedPercent: 90 });
    expect(notices()).toHaveLength(1);
    for (let i = 0; i < 3; i++)
      await service.start({ owner: sam.id, createdBy: sam, parentJobId: root.id, message: msg("child") });
    for (let i = 0; i < 20; i++) warn();
    expect(notices()).toHaveLength(2); // immutable update, rendered in the existing row
    expect(notices().at(-1)?.data).toMatchObject({
      text: "Session usage at 92%, resets 2099-11-05T21:00:00Z",
    });
    expect(harness.sessions[0]?.steered).toHaveLength(1);
    for (const child of harness.sessions.slice(1)) expect(child.steered).toHaveLength(0);
    warn({ ...window, id: "seven_day", label: "Weekly" });
    warn({ ...window, resetsAt: "2099-11-06T21:00:00Z" });
    warn(window, sam.id, "another-account");
    expect(notices()).toHaveLength(5);
    await service.closeAll();
  });
});

describe("GitHub device requests in a job", () => {
  function signIn() {
    const state = {
      id: "req_github",
      userCode: "ABCD-EFGH",
      verificationUri: "https://github.com/login/device",
      expiresAt: "2099-01-01T00:00:00Z",
      interval: 5,
      status: "pending" as const,
      message: null,
      login: null,
    };
    let finish = () => {};
    const unsubscribe = vi.fn();
    const cancel = vi.fn();
    const flow: Pick<GithubDeviceFlow, "onFinished" | "cancel"> = {
      onFinished: (_person, _space, _id, listener) => {
        finish = listener;
        return unsubscribe;
      },
      cancel,
    };
    return { state, flow, cancel, unsubscribe, complete: () => finish() };
  }
  it("does not cancel sign-in when the agent finishes its normal turn", async () => {
    const { service, harness } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Connect GitHub") });
    const attempt = signIn();
    const request = requestGithubSignIn({
      personId: "usr_sam",
      spaceId: "spc_alpha",
      jobId: job.id,
      jobs: service,
      ...attempt,
    });
    await settle();
    expect(service.get(job.id).status).toBe("waiting");
    harness.last.reply("Enter the code on GitHub. I will continue when you approve.");
    await settle();
    await request;
    expect(attempt.cancel).not.toHaveBeenCalled();
    expect(attempt.unsubscribe).toHaveBeenCalledOnce();
    expect(service.get(job.id).status).toBe("idle");
  });
  it.each(["approved", "denied", "expired", "cancelled"])(
    "closes the URL request when the independent attempt is %s",
    async () => {
      const { service, events } = setup();
      const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Connect GitHub") });
      const attempt = signIn();
      const request = requestGithubSignIn({
        personId: "usr_sam",
        spaceId: "spc_alpha",
        jobId: job.id,
        jobs: service,
        ...attempt,
      });
      await settle();
      expect(service.get(job.id).status).toBe("waiting");
      attempt.complete();
      await request;
      expect(service.get(job.id).status).toBe("running");
      const resolved = events.read(job.id, 0, 1000).events.filter((e) => e.kind === "elicitation.resolved");
      expect(resolved).toHaveLength(1);
      expect(attempt.cancel).not.toHaveBeenCalled();
    },
  );
  it("cancels the sign-in only when the person explicitly declines the request", async () => {
    const { service, events } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Connect GitHub") });
    const attempt = signIn();
    const request = requestGithubSignIn({
      personId: "usr_sam",
      spaceId: "spc_alpha",
      jobId: job.id,
      jobs: service,
      ...attempt,
    });
    await settle();
    const asked = events.read(job.id, 0, 1000).events.find((e) => e.kind === "elicitation.requested");
    if (asked?.kind !== "elicitation.requested") throw Error("Missing request");
    await service.respond(job.id, asked.data.elicitationId, { kind: "elicitation", action: "decline" }, sam);
    await request;
    expect(attempt.cancel).toHaveBeenCalledWith("usr_sam", "spc_alpha", attempt.state.id);
  });
});

it("delivers a queued GitHub note as a stable text envelope with one canonical system event", async () => {
  const { service, harness, events } = setup({
    harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: false }),
  });
  const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Check the repository") });
  service.githubChanged("usr_sam");
  await settle();
  harness.last.reply("Waiting");
  await settle();
  const injected = harness.last.sent.at(-1)?.message.text ?? "";
  const note = readSystemNote(injected);
  expect(note).toMatchObject({ kind: "github.changed", summary: "GitHub connection updated" });
  expect(note?.agentText).toContain("github_status");
  harness.last.emit({ kind: "message.user", data: { messageId: "echo", text: injected, attachments: [] } });
  await settle();
  const stored = events.read(job.id, 0, 100).events;
  expect(stored.filter((e) => e.kind === "system.note" && !e.data.input)).toHaveLength(1);
  expect(stored.filter((e) => e.kind === "system.note" && e.data.input === "turn")).toHaveLength(1);
  expect(stored.filter((e) => e.kind === "message.user")).toHaveLength(1);
});

it.each([false, true])(
  "records usage guidance after the person's message and delivers it on turn or steer (steer=%s)",
  async (steer) => {
    const { service, harness, events } = setup({
      harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }),
    });
    const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("First task") });
    harness.last.emit({
      kind: "message.user",
      data: { messageId: "child_prompt", text: "Check invoices", attachments: [] },
      subagent: { key: "child", title: "Check invoices", agentId: "agent_invoice" },
    });
    await settle();
    if (!steer) {
      harness.last.reply("Waiting");
      await settle();
    }
    db.run("update jobs set status = 'paused_usage_limit' where id = ? or parent_job_id = ?", [
      job.id,
      job.id,
    ]);
    const before = events.lastSeq(job.id);
    if (!steer) {
      service.pause();
      await expect(service.send(job.id, msg("Continue with helpers"), sam)).rejects.toThrow();
      expect(events.lastSeq(job.id)).toBe(before);
      service.resume();
    }
    await service.send(job.id, msg("Continue with helpers"), sam);
    await settle();
    const recorded = events.read(job.id, before, 100).events;
    const person = recorded.find(
      (e) =>
        (e.kind === "message.user" || e.kind === "steer.user") && e.data.text === "Continue with helpers",
    );
    const context = recorded.find(
      (e) => e.kind === "system.note" && e.data.input === "context" && e.data.kind === "usage.resumed",
    );
    expect(person).toBeDefined();
    expect(context?.seq).toBeGreaterThan(person?.seq ?? 0);
    expect(context?.turnId).toBe(person?.turnId);
    const delivered = steer ? harness.last.steered.at(-1)?.text : harness.last.sent.at(-1)?.message.text;
    expect(delivered).toContain("Continue with helpers\n\n<turnpanel-system-note");
    expect(delivered).toContain("agent_invoice");
  },
);

it.each([false, true])(
  "resends an untouched GitHub system turn after an account switch (autoContinue=%s)",
  async (enabled) => {
    const hooks: JobAccounts = {
      rotates: () => true,
      starting: async () => [],
      limited: async () => ({ kind: "switched", label: "Claude Code", from: "Account A", to: "Account B" }),
    };
    const { service, harness } = setup({ accounts: hooks, autoContinue: { enabled, limit: 5 } });
    const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("First task") });
    harness.last.reply("Done");
    await settle();
    service.githubChanged(sam.id);
    await settle();
    const original = readSystemNote(harness.last.sent.at(-1)?.message.text ?? "");
    expect(original?.kind).toBe("github.changed");
    harness.last.emit({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "rate_limited", message: "Usage limit", retryable: true } },
    });
    await settle();
    const retry = readSystemNote(harness.last.sent[0]?.message.text ?? "");
    expect(harness.sessions).toHaveLength(2);
    expect(retry).toMatchObject({ kind: "github.changed", agentText: original?.agentText });
    expect(retry?.noteId).not.toBe(original?.noteId);
    expect(service.get(job.id).status).toBe("running");
  },
);

it("keeps delivered helper context when resending a person turn on another account", async () => {
  const hooks: JobAccounts = {
    rotates: () => true,
    starting: async () => [],
    limited: async () => ({ kind: "switched", label: "Claude Code", from: "Account A", to: "Account B" }),
  };
  const { service, harness, events } = setup({
    accounts: hooks,
    harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: false }),
  });
  const parent = await service.start({ owner: sam.id, createdBy: sam, message: msg("Research invoices") });
  const parentSession = harness.last;
  const helper = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: parent.id,
    wakeParent: false,
    message: msg("Find invoice terms"),
  });
  harness.last.reply("Invoices are due in 30 days.");
  await settle();
  parentSession.reply("Waiting for your next step.");
  await settle();
  await service.send(parent.id, msg("Use the findings"), sam);
  expect(parentSession.sent.at(-1)?.message.text).toContain("Invoices are due in 30 days.");
  parentSession.emit({
    kind: "turn.ended",
    data: { outcome: "failed", error: { code: "rate_limited", message: "Usage limit", retryable: true } },
  });
  await settle();
  expect(harness.last.sent[0]?.message.text).toContain("Use the findings");
  expect(harness.last.sent[0]?.message.text).toContain("Invoices are due in 30 days.");
  expect(harness.last.sent[0]?.message.text).toContain(helper.id);
  const people = events.read(parent.id, 0, 1000).events.filter((e) => e.kind === "message.user");
  expect(people.at(-1)?.data.text).toBe("Use the findings");
});

it("does not count a rejected GitHub steer as a delivered harness input", async () => {
  const { service, harness, events } = setup({
    harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }),
  });
  const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("First task") });
  harness.last.steer = async () => {
    throw new Error("Closed turn");
  };
  service.githubChanged(sam.id);
  await settle();
  const notes = events.read(job.id, 0, 100).events.filter((e) => e.kind === "system.note");
  expect(notes).toHaveLength(1);
  expect(notes[0]?.data.input).toBeUndefined();
});

it("keeps sub-agent guidance when a typed system message is rewrapped on a paused job", async () => {
  const { service, harness } = setup({
    harness: new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: true }),
  });
  const job = await service.start({ owner: sam.id, createdBy: sam, message: msg("First task") });
  harness.last.emit({
    kind: "message.user",
    data: { messageId: "native_prompt", text: "Check invoices", attachments: [] },
    subagent: { key: "native", title: "Check invoices", agentId: "invoice_agent" },
  });
  await settle();
  harness.last.reply("Waiting");
  await settle();
  db.run("update jobs set status = 'paused_usage_limit' where id = ? or parent_job_id = ?", [job.id, job.id]);
  service.githubChanged(sam.id);
  await settle();
  const note = readSystemNote(harness.last.sent.at(-1)?.message.text ?? "");
  expect(note?.kind).toBe("github.changed");
  expect(note?.agentText).toContain("github_status");
  expect(note?.agentText).toContain("invoice_agent");
});
