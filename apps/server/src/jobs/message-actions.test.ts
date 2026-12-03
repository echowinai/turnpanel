import { ApiError, type JobEvent, TOOLS } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FAKE_CAPABILITIES, FakeHarness, settle } from "../testing/fake-harness.js";
import { apiKey, FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { effectiveEvents, JobEventStore, transcript } from "./event-store.js";
import { JobService } from "./job-service.js";
import { registerJobTools } from "./tools.js";

const SPACE = "spc_alpha";
const sam = { type: "person", id: "usr_sam" } as const;
const msg = (text: string) => ({ text, attachments: [] });

let db: Database;
afterEach(() => db?.close());

function setup(harness = new FakeHarness("pi")) {
  db = Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, SPACE, hub);
  const jobs = new JobService({
    spaceId: SPACE,
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: harness.id, model: null }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
    },
    adapter: (id) => (id === harness.id ? harness : undefined),
    launchFor: async (job) => ({
      spaceId: SPACE,
      jobId: job.id,
      user: "m-sam",
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp", token: "tp_job_x" },
      launcher: { start: async () => Promise.reject(new Error("unused")), writeFile: async () => {} },
      home: "/home/m-sam",
    }),
    isSpaceAdmin: () => false,
    stopGraceMs: 50,
  });
  const audit = new MemoryAudit();
  const facts = new FakeFacts().person("usr_sam", "member").space(SPACE).member("usr_sam", SPACE, "member");
  const registry = new ToolRegistry(new Broker(facts), audit, TOOLS);
  registerJobTools(registry, { space: () => ({ jobs, events }), mayChangePermissionMode: () => false });
  const all = (jobId: string): JobEvent[] => events.read(jobId, 0, 1000).events;
  return { jobs, harness, events, registry, audit, all };
}

/** A job with two finished turns. */
async function twoTurns(ctx: ReturnType<typeof setup>) {
  const job = await ctx.jobs.start({ owner: "usr_sam", createdBy: sam, message: msg("first question") });
  ctx.harness.last.reply("first answer");
  await settle();
  await ctx.jobs.send(job.id, msg("second question"), sam);
  ctx.harness.last.reply("second answer");
  await settle();
  const users = ctx.all(job.id).flatMap((e) => (e.kind === "message.user" ? [e.data.messageId] : []));
  const assistants = ctx
    .all(job.id)
    .flatMap((e) => (e.kind === "message.assistant" ? [e.data.messageId] : []));
  return { job, users, assistants };
}

describe("edit and retry", () => {
  it("supersedes the turn, rewinds the harness, and starts a new turn", async () => {
    const ctx = setup();
    const { job, users } = await twoTurns(ctx);
    const before = ctx.all(job.id).length;
    await ctx.jobs.edit(job.id, users[1] as string, msg("second, reworded"), sam);
    // A fresh process was opened and told to drop user message 1 and what follows.
    expect(ctx.harness.sessions).toHaveLength(2);
    expect(ctx.harness.last.launch.rewindTo).toBe(1);
    expect(ctx.harness.last.sent.map((s) => s.message.text)).toEqual(["second, reworded"]);
    const all = ctx.all(job.id);
    // Nothing was removed or edited in place.
    expect(all.length).toBeGreaterThan(before);
    const rewound = all.find((e) => e.kind === "history.rewound");
    expect(rewound?.data).toEqual({ fromMessageId: users[1], reason: "edit", by: sam });
    // The transcript shows the first turn and the new one only.
    const shown = transcript(all).flatMap((e) => (e.kind === "message.user" ? [e.data.text] : []));
    expect(shown).toEqual(["first question", "second, reworded"]);
    ctx.harness.last.reply("new answer");
    await settle();
    expect(ctx.jobs.get(job.id).status).toBe("idle");
  });

  it("retries the latest message with its own text when no messageId is given", async () => {
    const ctx = setup();
    const { job } = await twoTurns(ctx);
    await ctx.jobs.retry(job.id, undefined, sam);
    expect(ctx.harness.last.launch.rewindTo).toBe(1);
    expect(ctx.harness.last.sent.map((s) => s.message.text)).toEqual(["second question"]);
    const retried = effectiveEvents(ctx.all(job.id)).filter((e) => e.kind === "message.user");
    expect(retried).toHaveLength(2);
  });

  it("deletes a message and what follows, leaving the job idle", async () => {
    const ctx = setup();
    const { job, users } = await twoTurns(ctx);
    await ctx.jobs.deleteMessage(job.id, users[0] as string, sam);
    expect(ctx.harness.last.launch.rewindTo).toBe(0);
    expect(transcript(ctx.all(job.id)).some((e) => e.kind === "message.user")).toBe(false);
    expect(ctx.jobs.get(job.id).status).toBe("idle");
    expect(ctx.harness.last.sent).toEqual([]);
  });

  it("keeps superseded messages out of search", async () => {
    const ctx = setup();
    const { job, users } = await twoTurns(ctx);
    expect(ctx.jobs.search("second", 10)).toHaveLength(1);
    await ctx.jobs.deleteMessage(job.id, users[1] as string, sam);
    expect(ctx.jobs.search("second", 10)).toEqual([]);
    expect(ctx.jobs.search("first", 10)).toHaveLength(1);
  });

  it("counts steered messages when it works out which message to rewind to", async () => {
    const harness = new FakeHarness("pi", { ...FAKE_CAPABILITIES, steering: true });
    const ctx = setup(harness);
    const job = await ctx.jobs.start({ owner: "usr_sam", createdBy: sam, message: msg("first") });
    await ctx.jobs.send(job.id, msg("steer it"), sam);
    harness.last.reply("done");
    await settle();
    await ctx.jobs.send(job.id, msg("next"), sam);
    harness.last.reply("done again");
    await settle();
    const users = ctx.all(job.id).flatMap((e) => (e.kind === "message.user" ? [e.data.messageId] : []));
    await ctx.jobs.retry(job.id, users[1], sam);
    expect(harness.last.launch.rewindTo).toBe(2);
  });

  it("refuses while a turn is running, with a way forward", async () => {
    const ctx = setup();
    const job = await ctx.jobs.start({ owner: "usr_sam", createdBy: sam, message: msg("working") });
    const id = ctx.all(job.id).flatMap((e) => (e.kind === "message.user" ? [e.data.messageId] : []))[0];
    await expect(ctx.jobs.retry(job.id, id, sam)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Stop it first"),
    });
  });

  it("refuses an unknown or non-user message, and an archived job", async () => {
    const ctx = setup();
    const { job, assistants } = await twoTurns(ctx);
    await expect(ctx.jobs.retry(job.id, "message_nope", sam)).rejects.toMatchObject({ code: "not_found" });
    await expect(ctx.jobs.edit(job.id, assistants[0] as string, msg("x"), sam)).rejects.toMatchObject({
      code: "not_found",
    });
    await ctx.jobs.archive(job.id, sam, false);
    await expect(ctx.jobs.retry(job.id, undefined, sam)).rejects.toMatchObject({ code: "conflict" });
  });

  it("is refused for a harness that can't continue from an earlier point", async () => {
    const ctx = setup(new FakeHarness("pi", { ...FAKE_CAPABILITIES, rewind: false }));
    const { job, users } = await twoTurns(ctx);
    await expect(ctx.jobs.edit(job.id, users[0] as string, msg("x"), sam)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Start a new job"),
    });
    await expect(ctx.jobs.fork(job.id, { owner: "usr_sam", createdBy: sam })).rejects.toMatchObject({
      code: "conflict",
    });
    expect(ctx.all(job.id).some((e) => e.kind === "history.rewound")).toBe(false);
  });

  it("leaves the job as it was when the harness can't be reopened", async () => {
    const ctx = setup();
    const { job, users } = await twoTurns(ctx);
    ctx.harness.failNextStart = new Error("no space");
    await expect(ctx.jobs.retry(job.id, users[1], sam)).rejects.toBeTruthy();
    expect(ctx.all(job.id).some((e) => e.kind === "history.rewound")).toBe(false);
  });
});

describe("retrying a turn its harness never took", () => {
  const sandbox = () =>
    new ApiError(
      "unavailable",
      "Codex could not create the user namespace its sandbox needs in this space.",
      {
        reason: "space_sandbox_unavailable",
      },
    );

  it("runs the message again, even on a harness that can't rewind, after the mode changed", async () => {
    const ctx = setup(new FakeHarness("pi", { ...FAKE_CAPABILITIES, rewind: false }));
    ctx.harness.failNextStart = sandbox();
    const job = await ctx.jobs.start(
      { owner: "usr_sam", createdBy: sam, message: msg("what kind of npu does it use?") },
      { background: true },
    );
    await settle();
    expect(ctx.jobs.get(job.id).status).toBe("failed");
    await ctx.jobs.setPermissionMode(job.id, "never", sam, { label: "Always allow", fromLabel: "Ask first" });

    await ctx.jobs.retry(job.id, undefined, sam);
    await settle();

    expect(ctx.harness.sessions).toHaveLength(1);
    expect(ctx.harness.last.launch.permissionMode).toBe("never");
    expect(ctx.harness.last.launch.rewindTo).toBeUndefined();
    expect(ctx.harness.last.sent.map((s) => s.message.text)).toEqual(["what kind of npu does it use?"]);
    const shown = effectiveEvents(ctx.all(job.id));
    expect(shown.filter((e) => e.kind === "message.user").map((e) => e.data.text)).toEqual([
      "what kind of npu does it use?",
    ]);
    expect(shown.some((e) => e.kind === "turn.ended" && e.data.outcome === "failed")).toBe(false);
    expect(ctx.all(job.id).find((e) => e.kind === "job.permission_mode")?.data).toMatchObject({
      from: "ask",
      to: "never",
      label: "Always allow",
      fromLabel: "Ask first",
    });
  });

  it("still refuses another failed turn on a harness that can't rewind", async () => {
    const ctx = setup(new FakeHarness("pi", { ...FAKE_CAPABILITIES, rewind: false }));
    ctx.harness.failNextStart = new ApiError("unavailable", "Fake didn't start");
    const job = await ctx.jobs.start(
      { owner: "usr_sam", createdBy: sam, message: msg("hello") },
      { background: true },
    );
    await settle();
    await expect(ctx.jobs.retry(job.id, undefined, sam)).rejects.toMatchObject({ code: "conflict" });
    expect(ctx.all(job.id).some((e) => e.kind === "history.rewound")).toBe(false);
  });
});

describe("fork", () => {
  it("copies the history up to the turn, starts from a copy of the session, and links the parent", async () => {
    const ctx = setup();
    const { job, users } = await twoTurns(ctx);
    const forked = await ctx.jobs.fork(job.id, { messageId: users[0], owner: "usr_priya", createdBy: sam });
    expect(forked).toMatchObject({
      parentJobId: job.id,
      ownerId: "usr_priya",
      status: "idle",
      harness: "pi",
    });
    expect(forked.title).toContain("Fork of");
    expect(ctx.harness.last.launch.forkFrom).toBe(`session-${job.id}`);
    expect(ctx.harness.last.launch.rewindTo).toBe(1);
    const copied = ctx.all(forked.id);
    expect(copied[0]).toMatchObject({
      kind: "job.created",
      data: { parentJobId: job.id, forkedFrom: { jobId: job.id, messageId: users[0] } },
    });
    const texts = copied.flatMap((e) =>
      e.kind === "message.user" || e.kind === "message.assistant" ? [e.data.text] : [],
    );
    expect(texts).toEqual(["first question", "first answer"]);
    expect(copied.find((e) => e.kind === "notice")).toMatchObject({ data: { code: "forked" } });
    // The source is untouched.
    expect(ctx.all(job.id).some((e) => e.kind === "history.rewound")).toBe(false);
    // The fork carries on from its own copy.
    await ctx.jobs.send(forked.id, msg("and now"), sam);
    expect(ctx.harness.last.sent[0]?.message.text).toBe("and now");
  });

  it("forks the whole history without a rewind", async () => {
    const ctx = setup();
    const { job } = await twoTurns(ctx);
    const forked = await ctx.jobs.fork(job.id, { title: "Side track", owner: "usr_sam", createdBy: sam });
    expect(forked.title).toBe("Side track");
    expect(ctx.harness.last.launch.rewindTo).toBeUndefined();
    expect(ctx.jobs.search("second", 10).map((h) => h.job.id)).toContain(forked.id);
  });

  it("refuses a job whose turn is still running, and a message that isn't there", async () => {
    const ctx = setup();
    const running = await ctx.jobs.start({ owner: "usr_sam", createdBy: sam, message: msg("busy") });
    await expect(ctx.jobs.fork(running.id, { owner: "usr_sam", createdBy: sam })).rejects.toMatchObject({
      code: "conflict",
    });
    const { job } = await twoTurns(ctx);
    await expect(
      ctx.jobs.fork(job.id, { messageId: "message_nope", owner: "usr_sam", createdBy: sam }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("does not leave a half-made job when the harness can't fork", async () => {
    const ctx = setup();
    const { job } = await twoTurns(ctx);
    ctx.harness.failNextStart = new Error("no copy");
    await expect(ctx.jobs.fork(job.id, { owner: "usr_sam", createdBy: sam })).rejects.toBeTruthy();
    expect(ctx.jobs.list({ includeArchived: true, limit: 10 }).items).toHaveLength(1);
  });
});

describe("feedback", () => {
  it("records a rating on an assistant message only", async () => {
    const ctx = setup();
    const { job, users, assistants } = await twoTurns(ctx);
    ctx.jobs.feedback(job.id, assistants[0] as string, "up", sam);
    expect(ctx.all(job.id).at(-1)).toMatchObject({
      kind: "message.feedback",
      data: { messageId: assistants[0], rating: "up", by: sam },
    });
    expect(() => ctx.jobs.feedback(job.id, users[0] as string, "up", sam)).toThrow(/assistant message/);
  });
});

describe("the tools", () => {
  it("lets a member act, audits it, and refuses a read-only key", async () => {
    const ctx = setup();
    const { job, users, assistants } = await twoTurns(ctx);
    const call = (tool: string, input: unknown, principal = session("usr_sam")) =>
      ctx.registry.call({ principal, tool, input, space: SPACE });

    await call("jobs.feedback", { jobId: job.id, messageId: assistants[0], rating: "down" });
    await call("jobs.retry", { jobId: job.id });
    ctx.harness.last.reply("again");
    await settle();
    await call("jobs.edit", { jobId: job.id, messageId: users[0], message: { text: "other" } });
    ctx.harness.last.reply("other answer");
    await settle();
    const forked = (await call("jobs.fork", { jobId: job.id })) as { id: string; parentJobId: string };
    expect(forked.parentJobId).toBe(job.id);
    const latest = ctx
      .all(job.id)
      .flatMap((e) => (e.kind === "message.user" ? [e.data.messageId] : []))
      .at(-1);
    await call("jobs.deleteMessage", { jobId: job.id, messageId: latest });
    expect(ctx.audit.actions()).toEqual(
      expect.arrayContaining([
        "job.feedback_given",
        "job.turn_retried",
        "job.message_edited",
        "job.forked",
        "job.message_deleted",
      ]),
    );

    const reader = apiKey("usr_sam", "read", [SPACE]);
    for (const [tool, input] of [
      ["jobs.retry", { jobId: job.id }],
      ["jobs.edit", { jobId: job.id, messageId: users[0], message: { text: "x" } }],
      ["jobs.deleteMessage", { jobId: job.id, messageId: users[0] }],
      ["jobs.fork", { jobId: job.id }],
      ["jobs.feedback", { jobId: job.id, messageId: assistants[0], rating: "up" }],
    ] as const) {
      await expect(call(tool, input, reader)).rejects.toMatchObject({ code: "forbidden" });
    }
  });
});

// System turns occupy harness user-input positions even though they have no person bubble.
async function turnsWithSystemNote(ctx: ReturnType<typeof setup>, legacy: boolean) {
  const { injectSystemNote } = await import("@turnpanel/api");
  const job = await ctx.jobs.start({ owner: sam.id, createdBy: sam, message: msg("first") });
  ctx.harness.last.reply("first answer");
  await settle();
  await ctx.jobs.send(
    job.id,
    msg(
      injectSystemNote({
        noteId: "middle",
        kind: "github.changed",
        summary: "GitHub connection updated",
        agentText: "Check github_status.",
      }),
    ),
    sam,
  );
  ctx.harness.last.reply("noted");
  await settle();
  if (legacy) {
    const receipt = ctx.all(job.id).find((e) => e.kind === "system.note");
    if (receipt?.kind !== "system.note") throw new Error("Missing receipt");
    db.run("update job_events set kind = 'message.user', data = ? where job_id = ? and seq = ?", [
      JSON.stringify({
        messageId: receipt.data.messageId,
        text: "[System: GitHub connection changed. Check github_status.]",
        attachments: [],
      }),
      job.id,
      receipt.seq,
    ]);
  }
  await ctx.jobs.send(job.id, msg("second"), sam);
  ctx.harness.last.reply("second answer");
  await settle();
  await ctx.jobs.send(job.id, msg("third"), sam);
  ctx.harness.last.reply("third answer");
  await settle();
  const users = ctx.all(job.id).flatMap((e) => (e.kind === "message.user" ? [e.data.messageId] : []));
  return { job, users };
}

it.each([false, true])(
  "counts typed or legacy system turns for edit, delete and fork (legacy=%s)",
  async (legacy) => {
    const ctx = setup();
    const { job, users } = await turnsWithSystemNote(ctx, legacy);
    const forked = await ctx.jobs.fork(job.id, { owner: sam.id, createdBy: sam, messageId: users[1] });
    expect(ctx.harness.last.launch.rewindTo).toBe(3);
    expect(ctx.all(forked.id).some((e) => e.kind === "system.note" && e.data.input === "turn")).toBe(true);
    await ctx.jobs.send(forked.id, msg("fork follow-up"), sam);
    ctx.harness.last.reply("done");
    await settle();
    const followUp = ctx
      .all(forked.id)
      .find((e) => e.kind === "message.user" && e.data.text === "fork follow-up");
    if (followUp?.kind !== "message.user") throw new Error("Missing follow-up");
    await ctx.jobs.deleteMessage(forked.id, followUp.data.messageId, sam);
    expect(ctx.harness.last.launch.rewindTo).toBe(3);
    await ctx.jobs.edit(job.id, users[2] as string, msg("third revised"), sam);
    expect(ctx.harness.last.launch.rewindTo).toBe(3);
    const kept = effectiveEvents(ctx.all(job.id)).filter((e) => e.kind === "message.user");
    expect(kept.map((e) => e.data.text)).toEqual(["first", "second", "third revised"]);
  },
);

it("retries the latest failed system turn without dropping an earlier person's turn", async () => {
  const { injectSystemNote, readSystemNote } = await import("@turnpanel/api");
  const ctx = setup();
  const job = await ctx.jobs.start({ owner: sam.id, createdBy: sam, message: msg("person's work") });
  ctx.harness.last.reply("completed first step");
  await settle();
  await ctx.jobs.send(
    job.id,
    msg(
      injectSystemNote({
        noteId: "resume",
        kind: "usage.resumed",
        summary: "Resumed after a usage limit",
        agentText: "Continue safely.",
      }),
    ),
    sam,
  );
  ctx.harness.last.emit({
    kind: "turn.ended",
    data: { outcome: "failed", error: { code: "harness_error", message: "Disconnected", retryable: true } },
  });
  await settle();
  await ctx.jobs.retry(job.id, undefined, sam);
  expect(ctx.harness.last.launch.rewindTo).toBe(1);
  expect(readSystemNote(ctx.harness.last.sent[0]?.message.text ?? "")).toMatchObject({
    kind: "usage.resumed",
    agentText: "Continue safely.",
  });
  expect(effectiveEvents(ctx.all(job.id)).filter((e) => e.kind === "message.user")).toHaveLength(1);
});

it("counts native GitHub steering once and ignores accompanying context for rewind ordinals", async () => {
  const ctx = setup(new FakeHarness("pi", { ...FAKE_CAPABILITIES, steering: true }));
  const job = await ctx.jobs.start({ owner: sam.id, createdBy: sam, message: msg("first") });
  ctx.jobs.githubChanged(sam.id);
  await settle();
  const first = ctx.all(job.id).find((e) => e.kind === "message.user");
  ctx.events.append(job.id, [
    {
      kind: "system.note",
      turnId: first?.turnId,
      data: {
        noteId: "context",
        input: "context",
        kind: "usage.resumed",
        summary: "Context",
        agentText: "Resume helpers.",
      },
    },
  ]);
  ctx.harness.last.reply("done");
  await settle();
  await ctx.jobs.send(job.id, msg("second"), sam);
  ctx.harness.last.reply("done");
  await settle();
  const second = ctx.all(job.id).find((e) => e.kind === "message.user" && e.data.text === "second");
  if (second?.kind !== "message.user") throw new Error("Missing second turn");
  await ctx.jobs.edit(job.id, second.data.messageId, msg("revised"), sam);
  expect(ctx.harness.last.launch.rewindTo).toBe(2);
});

it("keeps accompanying system context when the person retries the latest turn", async () => {
  const ctx = setup();
  const job = await ctx.jobs.start({ owner: sam.id, createdBy: sam, message: msg("Use helper findings") });
  const input = ctx.all(job.id).find((event) => event.kind === "message.user");
  ctx.events.append(job.id, [
    {
      kind: "system.note",
      turnId: input?.turnId,
      data: {
        noteId: "helper_context",
        kind: "helper.delivered",
        summary: "Helper reported back",
        input: "context",
        agentText: "Invoices are due in 30 days.",
      },
    },
  ]);
  ctx.harness.last.reply("Done");
  await settle();
  await ctx.jobs.retry(job.id, undefined, sam);
  expect(ctx.harness.last.sent[0]?.message.text).toContain("Use helper findings");
  expect(ctx.harness.last.sent[0]?.message.text).toContain("Invoices are due in 30 days.");
  expect(ctx.harness.last.launch.rewindTo).toBe(0);
});
