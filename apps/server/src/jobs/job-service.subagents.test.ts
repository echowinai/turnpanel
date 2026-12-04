import { readFileSync } from "node:fs";
import type { PersonRef } from "@turnpanel/api";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { afterEach, describe, expect, it } from "vitest";
import { AcpAdapter } from "../harnesses/acp/acp-adapter.js";
import { FakeAcpLauncher } from "../harnesses/acp/fake-acp-agent.js";
import { HostLauncher } from "../harnesses/host-launcher.js";
import type { HarnessAdapter, ProcessLauncher, SubagentRef } from "../harnesses/types.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FAKE_CAPABILITIES, FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { type JobAccounts, JobService } from "./job-service.js";

// A harness's own sub-agents (jobs.md section 3, "Built-in sub-agents"): the adapter tags their events, and the
// job service records each one as a read-only child job of the job that ran it.

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });
const helper: SubagentRef = { key: "toolu_1", callId: "toolu_1", title: "Find the release notes" };

let db: Database;
const services: JobService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.closeAll();
  await settle();
  db?.close();
});

function setup(
  opts: {
    restart?: boolean;
    accounts?: JobAccounts;
    steering?: boolean;
    harness?: string;
    /** A real adapter instead of the fake harness, with the launcher its jobs start in. */
    real?: { adapter: HarnessAdapter; launcher: ProcessLauncher };
  } = {},
) {
  db = opts.restart ? db : Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_alpha", hub);
  const harness = new FakeHarness(opts.harness ?? "fake", {
    ...FAKE_CAPABILITIES,
    steering: opts.steering ?? false,
  });
  const published: { type: string; job?: { id: string; status: string } }[] = [];
  hub.tap((topic, raw) => {
    if (topic === "space:spc_alpha:jobs") published.push(raw as (typeof published)[number]);
  });
  const service = new JobService({
    spaceId: "spc_alpha",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: harness.id, model: "fake-large" }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
      autoContinue: () => ({ enabled: true, limit: 5 }),
    },
    ...(opts.accounts ? { accounts: opts.accounts } : {}),
    adapter: (id) =>
      opts.real && id === opts.real.adapter.id ? opts.real.adapter : id === harness.id ? harness : undefined,
    launchFor: async (job) => ({
      spaceId: "spc_alpha",
      jobId: job.id,
      user: "m-sam",
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_alpha", token: "tp_job_x" },
      launcher: opts.real?.launcher ?? new HostLauncher(),
      home: "/home/m-sam",
    }),
    isSpaceAdmin: () => false,
    stopGraceMs: 50,
  });
  services.push(service);
  const read = (jobId: string) => events.read(jobId, 0, 1000).events;
  const kinds = (jobId: string) => read(jobId).map((e) => e.kind);
  return { service, harness, read, kinds, published };
}

/** Starts a job and has its harness run one sub-agent through a tool call, up to the sub-agent's first tool. */
async function withHelper() {
  const t = setup();
  const parent = await t.service.start({ owner: "usr_sam", createdBy: sam, message: msg("Check the docs") });
  const s = t.harness.last;
  s.emit({
    kind: "message.user",
    data: { messageId: "m_sub", text: "Look in /work/docs for the release notes.", attachments: [] },
    subagent: helper,
  });
  s.emit({
    kind: "tool.started",
    data: {
      callId: "toolu_1",
      name: "Agent",
      title: "Agent: Find the release notes",
      category: "other",
      input: {},
    },
  });
  s.emit({
    kind: "tool.started",
    data: { callId: "toolu_2", name: "Read", title: "Read notes.md", category: "read", input: {} },
    subagent: helper,
  });
  await settle();
  const child = t.service.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items[0];
  if (!child) throw new Error("no child job");
  return { ...t, parent, child, s };
}

describe("a harness's own sub-agent", () => {
  it("becomes a running child job of the same harness, owner and model, marked as the harness's", async () => {
    const { parent, child, published, service } = await withHelper();
    expect(service.runningSubagents(parent.id)).toBe(1);
    expect(child).toMatchObject({
      parentJobId: parent.id,
      harness: "fake",
      model: "fake-large",
      ownerId: "usr_sam",
      title: "Find the release notes",
      status: "running",
      workdir: parent.workdir,
      permissionMode: parent.permissionMode,
      origin: { kind: "harness_subagent", callId: "toolu_1", agentId: "toolu_1" },
    });
    // The job list hears of it, so the sidebar and the parent's sub-jobs show it without a reload.
    expect(published.some((p) => p.type === "job.updated" && p.job?.id === child.id)).toBe(true);
  });

  it("runs on the model the harness names for it, also when that comes after its job was made", async () => {
    const { parent, child, s, service } = await withHelper();
    expect(service.get(child.id).model).toBe("fake-large");
    // Codex says a sub-agent's model in its session's settings, which may come after its first event.
    s.emit({
      kind: "message.delta",
      data: { messageId: "m_d", text: "Reading." },
      subagent: { ...helper, model: "fake-small" },
    });
    await settle();
    expect(service.get(child.id).model).toBe("fake-small");
    expect(service.get(parent.id).model).toBe("fake-large");

    // One named from its first event is made on that model.
    const other: SubagentRef = {
      key: "toolu_9",
      callId: "toolu_9",
      title: "Second opinion",
      model: "fake-small",
    };
    s.emit({
      kind: "message.user",
      data: { messageId: "m_9", text: "Review it.", attachments: [] },
      subagent: other,
    });
    await settle();
    const second = service
      .list({ includeArchived: false, parentJobId: parent.id, limit: 10 })
      .items.find((k) => k.title === "Second opinion");
    expect(second?.model).toBe("fake-small");
  });

  it("goes on without a resumed notice when a finished sub-agent is given more work", async () => {
    const { child, s, read, service } = await withHelper();
    s.emit({ kind: "turn.ended", data: { outcome: "done" }, subagent: helper });
    await settle();
    expect(service.get(child.id).status).toBe("completed");
    s.emit({
      kind: "message.user",
      data: { messageId: "m_more", text: "Now check the changelog.", attachments: [] },
      subagent: helper,
    });
    await settle();
    expect(service.get(child.id).status).toBe("running");
    expect(read(child.id).some((e) => e.kind === "notice" && e.data.code === "subagent_resumed")).toBe(false);
  });

  it("records the sub-agent's work in the child and leaves one linked row in the parent", async () => {
    const { parent, child, s, read, kinds, service } = await withHelper();
    s.emit({ kind: "tool.ended", data: { callId: "toolu_2", status: "ok" }, subagent: helper });
    s.emit({ kind: "message.assistant", data: { messageId: "m_r", text: "Faster sync." }, subagent: helper });
    s.emit({ kind: "turn.ended", data: { outcome: "done" }, subagent: helper });
    s.emit({ kind: "tool.ended", data: { callId: "toolu_1", status: "ok" } });
    await settle();

    expect(kinds(child.id)).toEqual([
      "job.created",
      "job.status",
      "turn.started",
      "message.user",
      "tool.started",
      "tool.ended",
      "message.assistant",
      "turn.ended",
      "job.status",
    ]);
    const created = read(child.id)[0];
    expect(created?.kind === "job.created" && created.data).toMatchObject({
      parentJobId: parent.id,
      origin: { kind: "harness_subagent", callId: "toolu_1", agentId: "toolu_1" },
    });
    // The child's events are one turn of its own, opened by the prompt.
    const childEvents = read(child.id).filter((e) => e.turnId);
    expect(new Set(childEvents.map((e) => e.turnId)).size).toBe(1);
    const started = read(child.id).find((e) => e.kind === "turn.started");
    expect(started?.kind === "turn.started" && started.data).toEqual({ by: sam, messageId: "m_sub" });
    expect(service.get(child.id).status).toBe("completed");

    // The parent keeps only its own call, which names the child, and none of the sub-agent's.
    const tools = read(parent.id).filter((e) => e.kind === "tool.started" || e.kind === "tool.ended");
    expect(tools.map((e) => [e.kind, (e.data as { callId: string }).callId])).toEqual([
      ["tool.started", "toolu_1"],
      ["tool.ended", "toolu_1"],
    ]);
    for (const e of tools) expect((e.data as { childJobId?: string }).childJobId).toBe(child.id);
    expect(kinds(parent.id)).not.toContain("message.assistant");
    expect(service.get(parent.id).status).toBe("running");
  });

  it("fails with the sub-agent, without telling anyone it failed on its own", async () => {
    const { child, s, service } = await withHelper();
    s.emit({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "subagent_failed", message: "No docs.", retryable: false } },
      subagent: helper,
    });
    await settle();
    expect(service.get(child.id).status).toBe("failed");
  });

  it("keeps running through a stop of the parent's turn when the harness ends its sub-agents itself", async () => {
    const { parent, child, s, service } = await withHelper();
    s.subagentsOutliveStop = true;
    await service.stop(parent.id);
    await settle();
    expect(service.get(parent.id).status).toBe("idle");
    expect(service.get(child.id).status).toBe("running");
    s.emit({ kind: "turn.ended", data: { outcome: "stopped" }, subagent: helper });
    await settle();
    expect(service.get(child.id).status).toBe("stopped");
  });

  it("is stopped on its own through its parent's harness, which reports its end", async () => {
    const { parent, child, s, service } = await withHelper();
    await service.stop(child.id);
    expect(s.stoppedSubagents).toEqual([helper.key]);
    expect(s.stopped).toBe(0);
    expect(service.get(parent.id).status).toBe("running");
    s.emit({ kind: "turn.ended", data: { outcome: "stopped" }, subagent: helper });
    await settle();
    expect(service.get(child.id).status).toBe("stopped");
    // One that isn't working has nothing to stop.
    await service.stop(child.id);
    expect(s.stoppedSubagents).toEqual([helper.key]);
  });

  it("is cut off when the parent's turn is stopped first, and outlives a finished one", async () => {
    const { parent, child, s, service, harness } = await withHelper();
    await service.stop(parent.id);
    await settle();
    expect(service.get(parent.id).status).toBe("idle");
    expect(service.get(child.id).status).toBe("stopped");

    // A sub-agent the harness runs in the background goes on after a finished turn, until its process ends.
    await service.send(parent.id, msg("Again"), sam);
    const bg: SubagentRef = { key: "toolu_bg", callId: "toolu_bg", title: "Background check" };
    s.emit({
      kind: "message.user",
      data: { messageId: "m_bg", text: "Check quietly.", attachments: [] },
      subagent: bg,
    });
    s.reply("Started it.");
    await settle();
    const kids = service.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items;
    const background = kids.find((k) => k.title === "Background check");
    expect(background?.status).toBe("running");
    await harness.last.close();
    await settle();
    expect(service.get(background?.id ?? "").status).toBe("stopped");
  });

  it("reuses the same child after the parent process restarts, preserving its history and creation time", async () => {
    const { parent, child, s, service, harness, read } = await withHelper();
    await s.close();
    await settle();
    await service.send(parent.id, msg("Resume the agent"), sam);
    harness.last.emit({
      kind: "message.assistant",
      data: { messageId: "m_resume", text: "Continuing" },
      subagent: helper,
    });
    await settle();
    expect(service.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items).toHaveLength(1);
    expect(service.get(child.id)).toMatchObject({ status: "running", createdAt: child.createdAt });
    expect(read(child.id).some((e) => e.kind === "notice" && e.data.code === "subagent_resumed")).toBe(true);
    harness.last.emit({ kind: "turn.ended", data: { outcome: "done" }, subagent: helper });
    await settle();
    expect(service.get(child.id).status).toBe("completed");
  });

  it("matches a different resume call by the stable harness agent id", async () => {
    const { parent, child, s, service } = await withHelper();
    s.emit({
      kind: "notice",
      data: { level: "info", code: "identity", text: "Started" },
      subagent: { ...helper, agentId: "agent_alpha" },
    });
    s.emit({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "rate_limited", message: "Usage limit", retryable: true } },
      subagent: helper,
    });
    await settle();
    const resumed = { key: "resume_call", callId: "resume_call", agentId: "agent_alpha" };
    s.emit({ kind: "message.assistant", data: { messageId: "m_again", text: "Resumed" }, subagent: resumed });
    await settle();
    expect(service.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items).toHaveLength(1);
    expect(service.get(child.id).status).toBe("running");
    s.emit({ kind: "turn.ended", data: { outcome: "done" }, subagent: resumed });
    await settle();
    expect(service.get(child.id).status).toBe("completed");
  });

  it("refuses messages, history changes, forks and mode and model changes", async () => {
    const { child, service } = await withHelper();
    const refused =
      /Fake ran this job as a sub-agent inside another job, so you can't .+ Open the parent job/;
    await expect(service.send(child.id, msg("Hello"), sam)).rejects.toThrow(refused);
    await expect(service.retry(child.id, undefined, sam)).rejects.toThrow(refused);
    await expect(service.fork(child.id, { owner: "usr_sam", createdBy: sam })).rejects.toThrow(refused);
    await expect(service.setPermissionMode(child.id, "auto", sam, { label: "Auto" })).rejects.toThrow(
      /change its permission mode/,
    );
    await expect(service.setModel(child.id, "fake-small", sam)).rejects.toThrow(/change its model/);
    await expect(service.send(child.id, msg("Hello"), sam)).rejects.toMatchObject({ code: "conflict" });
    // A person may still rename, archive or delete it.
    expect(service.rename(child.id, "Docs check").title).toBe("Docs check");
  });

  it("is settled after TurnPanel restarts while it ran, without asking for a message", async () => {
    const { child, kinds } = await withHelper();
    const { service, read } = setup({ restart: true });
    expect(service.get(child.id).status).toBe("interrupted");
    expect(kinds(child.id).slice(-3)).toEqual(["turn.ended", "notice", "job.status"]);
    const notice = read(child.id).find((e) => e.kind === "notice");
    expect(notice?.kind === "notice" && notice.data.text).toBe(
      "TurnPanel restarted, so this sub-agent was cut off.",
    );
  });
});

it("migrates duplicate runs to linked hidden superseded jobs without touching another agent", async () => {
  const { parent, child, service } = await withHelper();
  const clone = (id: string, parentId: string, origin: object) =>
    db.run(
      `insert into jobs (id, title, harness, owner_id, created_by, status, parent_job_id, origin, workdir, permission_mode, created_at, updated_at)
     select ?, title, harness, owner_id, created_by, 'failed', ?, ?, workdir, permission_mode, '2099-01-01', '2099-01-01' from jobs where id = ?`,
      [id, parentId, JSON.stringify(origin), child.id],
    );
  clone("job_newer", parent.id, { kind: "harness_subagent", callId: "toolu_1" });
  clone("job_other", parent.id, { kind: "harness_subagent", callId: "other_call" });
  const sql = readFileSync(new URL("../../migrations/space/0021_subagent_runs.sql", import.meta.url), "utf8");
  db.exec(sql);
  expect(service.get(child.id)).toMatchObject({
    status: "superseded",
    origin: { supersededBy: "job_newer" },
  });
  expect(service.get("job_other").status).toBe("failed");
  expect(
    service.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items.map((j) => j.id),
  ).toEqual(["job_other", "job_newer"]);
  expect(
    service.list({ includeArchived: false, includeSuperseded: true, parentJobId: parent.id, limit: 10 })
      .items,
  ).toHaveLength(3);
});

it("records an ACP harness's sub-agent session as a child job, which outlives a stop of the parent's turn", async () => {
  let finishChild!: () => void;
  const childDone = new Promise<void>((r) => (finishChild = r));
  const launcher = new FakeAcpLauncher({
    newSession: () => ({ sessionId: "root" }),
    prompt: async (_params, agent) => {
      const send = (update: Record<string, unknown>, sessionId = "root") =>
        agent.client.notify("session/update", { sessionId, update });
      await send({
        sessionUpdate: "subagent_update",
        sessionId: "child",
        title: "Notes",
        capabilities: { cancel: {} },
      });
      await send({
        sessionUpdate: "session_message",
        messageId: "toolu_agent",
        senderSessionId: "root",
        recipientSessionId: "child",
        content: [{ type: "text", text: "Check the notes" }],
      });
      await send(
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading." } },
        "child",
      );
      // A background sub-agent: the parent's turn is stopped while it works, and it goes on.
      void childDone.then(() =>
        send({
          sessionUpdate: "subagent_update",
          sessionId: "child",
          state: { state: "idle", stopReason: "end_turn" },
        }),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      return { stopReason: "cancelled" };
    },
  });
  const adapter = new AcpAdapter({
    entry: findHarness("claude-code") as HarnessCatalogueEntry,
    command: ["claude-agent-acp"],
    harnessExecutable: "claude",
    killAfterMs: 200,
  });
  const t = setup({ real: { adapter, launcher } });
  const parent = await t.service.start({
    owner: "usr_sam",
    createdBy: sam,
    harness: "claude-code",
    message: msg("Delegate"),
  });
  const childOf = async () => {
    for (let i = 0; i < 50; i++) {
      const found = t.service.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items[0];
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("no child job");
  };
  const child = await childOf();
  expect(child).toMatchObject({
    title: "Notes",
    origin: { kind: "harness_subagent", callId: "toolu_agent" },
  });
  await t.service.stop(parent.id);
  for (let i = 0; i < 50 && t.service.get(parent.id).status === "running"; i++)
    await new Promise((r) => setTimeout(r, 10));
  expect(t.service.get(child.id).status).toBe("running");
  finishChild();
  for (let i = 0; i < 50 && t.service.get(child.id).status === "running"; i++)
    await new Promise((r) => setTimeout(r, 10));
  expect(t.service.get(child.id).status).toBe("completed");
  expect(t.read(child.id).find((e) => e.kind === "message.user")).toMatchObject({
    data: { text: "Check the notes" },
  });
  expect(t.read(parent.id).find((e) => e.kind === "tool.started")).toMatchObject({
    data: { callId: "toolu_agent", name: "Agent", childJobId: child.id },
  });
});

it("migrates a normally finished idle agent to completed", async () => {
  const { child, s, service } = await withHelper();
  s.emit({ kind: "turn.ended", data: { outcome: "done" }, subagent: helper });
  await settle();
  db.run("update jobs set status = 'idle' where id = ?", [child.id]);
  db.exec(readFileSync(new URL("../../migrations/space/0021_subagent_runs.sql", import.meta.url), "utf8"));
  expect(service.get(child.id).status).toBe("completed");
});

it("remembers SendMessage call aliases across another parent process restart", async () => {
  const { parent, child, service, s, harness } = await withHelper();
  s.emit({
    kind: "notice",
    data: { level: "info", code: "identity", text: "Started" },
    subagent: { ...helper, agentId: "agent_notes" },
  });
  s.emit({ kind: "turn.ended", data: { outcome: "stopped" }, subagent: helper });
  const resumed = { key: "send_call", callId: "send_call", agentId: "agent_notes", resumeOnly: true };
  s.emit({
    kind: "message.user",
    data: { messageId: "m_continue", text: "Continue", attachments: [] },
    subagent: resumed,
  });
  await settle();
  await s.close();
  await settle();
  await service.send(parent.id, msg("Again"), sam);
  harness.last.emit({
    kind: "message.assistant",
    data: { messageId: "m_after_restart", text: "Continuing" },
    subagent: { key: "send_call", callId: "send_call" },
  });
  await settle();
  expect(
    service.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items.map((j) => j.id),
  ).toEqual([child.id]);
  expect(service.get(child.id).status).toBe("running");
});

it("backfills legacy Claude agent ids from their parent's launch result before SendMessage resumes", async () => {
  const { parent, child, s, service } = await withHelper();
  s.emit({
    kind: "tool.output",
    data: {
      callId: "toolu_1",
      text: "Earlier reply mentions agentId: example.\nagentId: example (use SendMessage with to: 'example' to continue this agent)\nAsync agent launched successfully.\nagentId: agent_legacy (internal ID - do not mention to user.)",
    },
  });
  s.emit({ kind: "turn.ended", data: { outcome: "stopped" }, subagent: helper });
  await settle();
  db.run("update jobs set harness = 'claude-code', origin = ? where id = ?", [
    JSON.stringify({ kind: "harness_subagent", callId: "toolu_1" }),
    child.id,
  ]);
  db.exec(readFileSync(new URL("../../migrations/space/0021_subagent_runs.sql", import.meta.url), "utf8"));
  expect(service.get(child.id).origin).toMatchObject({ agentId: "agent_legacy" });
  db.run("update jobs set harness = 'fake' where id = ?", [child.id]);
  s.emit({
    kind: "message.user",
    data: { messageId: "m_legacy_resume", text: "Continue", attachments: [] },
    subagent: { key: "legacy_send", callId: "legacy_send", agentId: "agent_legacy", resumeOnly: true },
  });
  await settle();
  expect(
    service.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items.map((j) => j.id),
  ).toEqual([child.id]);
  expect(service.get(child.id).status).toBe("running");
});

it("records native helpers at depths two and three, linking their spawning calls", async () => {
  const { service, parent, child, s, read } = await withHelper();
  const nested = { key: "nested", callId: "nested", parentKey: helper.key, title: "Nested helper" };
  const deep = { key: "deep", callId: "deep", parentKey: nested.key, title: "Deep helper" };
  for (const [ref, owner] of [
    [nested, helper],
    [deep, nested],
  ] as const) {
    s.emit({
      kind: "message.user",
      data: { messageId: ref.key, text: "Research", attachments: [] },
      subagent: ref,
    });
    s.emit({
      kind: "tool.started",
      data: { callId: ref.callId, name: "Agent", title: "Agent", category: "other", input: {} },
      subagent: owner,
    });
  }
  await settle();
  const grandchild = service.list({ parentJobId: child.id, includeArchived: false, limit: 10 }).items[0];
  if (!grandchild) throw new Error("Missing nested helper");
  const greatGrandchild = service.list({ parentJobId: grandchild.id, includeArchived: false, limit: 10 })
    .items[0];
  expect(service.get(grandchild.id).parentJobId).toBe(child.id);
  if (!greatGrandchild) throw new Error("Missing depth-three helper");
  expect(service.get(greatGrandchild.id).parentJobId).toBe(grandchild.id);
  expect(
    service.list({ parentJobId: parent.id, descendants: true, includeArchived: false, limit: 10 }).items,
  ).toHaveLength(3);
  const call = read(child.id).find((e) => e.kind === "tool.started" && e.data.callId === "nested");
  expect(call?.kind === "tool.started" && call.data.childJobId).toBe(grandchild.id);
});

it("resumes a stopped nested tree of normal helpers, leaving completed and archived helpers alone", async () => {
  const { service, harness } = setup();
  const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("Root") });
  const child = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: root.id,
    message: msg("Child"),
  });
  const grandchild = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: child.id,
    message: msg("Grandchild"),
  });
  const deep = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: grandchild.id,
    message: msg("Deep"),
  });
  await service.stop(root.id);
  await service.stop(child.id);
  await service.stop(grandchild.id);
  await service.stop(deep.id);
  await settle();
  await service.send(root.id, msg("Continue"), sam);
  await settle();
  expect([root, child, grandchild, deep].map((j) => service.get(j.id).status)).toEqual([
    "running",
    "running",
    "running",
    "running",
  ]);
  expect(
    harness.sessions.slice(1).every((s) => s.sent.at(-1)?.message.text.includes("Your parent resumed")),
  ).toBe(true);
});

it("tells the owning harness about native helpers cut off by a limit, once, and reuses resumed native jobs", async () => {
  const { service, parent, child, s, harness } = await withHelper();
  const nested = { key: "nested", parentKey: helper.key, title: "Billing research" };
  s.emit({
    kind: "message.user",
    data: { messageId: "m_nested", text: "Research", attachments: [] },
    subagent: nested,
  });
  await settle();
  s.emit({
    kind: "turn.ended",
    data: {
      outcome: "failed",
      error: { code: "rate_limited", message: "Usage limit reached", retryable: true },
    },
  });
  await settle();
  await service.send(parent.id, msg("Continue after reset"), sam);
  const resumed = harness.last;
  expect(resumed.sent.at(-1)?.message.text).toContain("Billing research");
  expect(resumed.sent.at(-1)?.message.text).toContain("account ran out of usage");
  resumed.emit({
    kind: "message.assistant",
    data: { messageId: "m_resume", text: "Resumed" },
    subagent: helper,
  });
  await settle();
  expect(
    service.list({ parentJobId: parent.id, includeArchived: false, limit: 10 }).items.map((j) => j.id),
  ).toEqual([child.id]);
  resumed.reply("Finished");
  await settle();
  await service.send(parent.id, msg("Next"), sam);
  expect(resumed.sent.at(-1)?.message.text).toBe("Next");
});

it("attributes jobs.start through a shared native credential to the exact calling helper and repairs old data", async () => {
  const { service, parent, child, s } = await withHelper();
  const started = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: parent.id,
    message: msg("External helper"),
  });
  s.emit({
    kind: "tool.started",
    data: {
      callId: "start_1",
      name: "mcp__turnpanel__jobs_start",
      title: "Start helper",
      category: "other",
      input: {},
    },
    subagent: helper,
  });
  s.emit({
    kind: "tool.output",
    data: { callId: "start_1", text: JSON.stringify(started) },
    subagent: helper,
  });
  await settle();
  expect(service.get(started.id).parentJobId).toBe(child.id);
  // Simulate pre-fix data with the result still in the calling agent's transcript.
  db.run("update jobs set parent_job_id = ? where id = ?", [parent.id, started.id]);
  const recovered = setup({ restart: true });
  await recovered.service.runStartupRepairs();
  expect(recovered.service.get(started.id).parentJobId).toBe(child.id);
});

it("repairs flattened native parents only from an unambiguous spawning call in their tree", async () => {
  const { service, parent, child, s } = await withHelper();
  const nested = { key: "nested", callId: "nested", parentKey: helper.key };
  s.emit({
    kind: "message.user",
    data: { messageId: "m_n", text: "Research", attachments: [] },
    subagent: nested,
  });
  s.emit({
    kind: "tool.started",
    data: { callId: "nested", name: "Agent", title: "Agent", category: "other", input: {} },
    subagent: helper,
  });
  await settle();
  const grandchild = service.list({ parentJobId: child.id, includeArchived: false, limit: 10 }).items[0];
  if (!grandchild) throw new Error("Missing nested helper");
  db.run("update jobs set parent_job_id = ? where id = ?", [parent.id, grandchild.id]);
  const recovered = setup({ restart: true });
  // Opening the space doesn't wait for the repair (ticket #134); it runs in the background afterwards.
  expect(recovered.service.get(grandchild.id).parentJobId).toBe(parent.id);
  await recovered.service.runStartupRepairs();
  expect(recovered.service.get(grandchild.id).parentJobId).toBe(child.id);
});

it("continues helpers when their native parent resumes inside the same harness session", async () => {
  const { service, harness, child, s } = await withHelper();
  const external = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: child.id,
    message: msg("External"),
  });
  const externalSession = harness.last;
  await service.stop(external.id);
  await settle();
  s.emit({ kind: "turn.ended", data: { outcome: "stopped" }, subagent: helper });
  await settle();
  s.emit({
    kind: "message.user",
    data: { messageId: "resume_native", text: "Continue", attachments: [] },
    subagent: helper,
  });
  await settle();
  expect(service.get(external.id).status).toBe("running");
  expect(externalSession.sent.at(-1)?.message.text).toContain("Your parent resumed");
});

it("keeps completed and archived helpers and forks stopped when their parent continues", async () => {
  const { service, harness } = setup();
  const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("Root") });
  const completed = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: root.id,
    message: msg("Done"),
  });
  harness.last.reply("Done");
  await settle();
  const archived = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: root.id,
    message: msg("Archive"),
  });
  await service.archive(archived.id, sam, false);
  await settle();
  await service.stop(root.id);
  await settle();
  const fork = await service.fork(root.id, { owner: sam.id, createdBy: sam });
  await service.send(fork.id, msg("Try another approach"), sam);
  await service.stop(fork.id);
  await settle();
  await service.send(root.id, msg("Continue"), sam);
  await settle();
  expect(service.get(fork.id).status).toBe("idle");
  expect(service.get(completed.id).status).toBe("idle");
  expect(service.get(archived.id).archivedAt).toBeTruthy();
});

it("does not hand a parent prompt to the harness after stop interrupts helper recovery", async () => {
  const { service, harness } = setup();
  const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("Root") });
  const rootSession = harness.last;
  const child = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: root.id,
    message: msg("Child"),
  });
  await service.stop(root.id);
  await service.stop(child.id);
  await settle();
  const continuing = service.send(root.id, msg("Continue"), sam);
  await service.stop(root.id);
  await continuing;
  await settle();
  expect(rootSession.sent.map((s) => s.message.text)).toEqual(["Root"]);
  expect(service.get(root.id).status).toBe("idle");
});

it("tells the parent why a stopped helper could not launch after resume", async () => {
  const { service, harness, read } = setup();
  const root = await service.start({ owner: sam.id, createdBy: sam, message: msg("Root") });
  const child = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: root.id,
    message: msg("Child"),
  });
  const childSession = harness.last;
  await service.stop(root.id);
  await service.stop(child.id);
  await settle();
  await childSession.close();
  await settle();
  harness.failNextStart = new Error("Helper executable is missing");
  await service.send(root.id, msg("Continue"), sam);
  await settle();
  const notice = read(root.id).find(
    (e) =>
      e.kind === "notice" &&
      e.data.code === "helper_stopped" &&
      e.data.text.includes("executable is missing"),
  );
  expect(notice?.kind === "notice" && notice.data.text).toContain(child.id);
});

it("reuses a nested agent resumed from the root by durable identity and keeps its spawning parent", async () => {
  const { service, parent, child, s } = await withHelper();
  const nested = {
    key: "original_nested_call",
    callId: "original_nested_call",
    parentKey: helper.key,
    agentId: "agent_nested",
  };
  s.emit({
    kind: "message.user",
    data: { messageId: "nested_prompt", text: "Research", attachments: [] },
    subagent: nested,
  });
  await settle();
  const nestedJob = service.list({ parentJobId: child.id, includeArchived: false, limit: 10 }).items[0];
  if (!nestedJob) throw new Error("Missing nested job");
  s.emit({ kind: "turn.ended", data: { outcome: "stopped" }, subagent: nested });
  s.emit({
    kind: "message.user",
    data: { messageId: "resume_nested", text: "Continue", attachments: [] },
    subagent: {
      key: "resume_from_root",
      callId: "resume_from_root",
      agentId: "agent_nested",
      resumeOnly: true,
    },
  });
  await settle();
  expect(service.get(nestedJob.id)).toMatchObject({
    parentJobId: child.id,
    status: "running",
    origin: { agentId: "agent_nested" },
  });
  expect(service.list({ parentJobId: child.id, includeArchived: false, limit: 10 }).items).toHaveLength(1);
  expect(
    service.list({ parentJobId: parent.id, includeArchived: false, limit: 10 }).items.map((j) => j.id),
  ).toEqual([child.id]);
  s.emit({
    kind: "message.user",
    data: { messageId: "deep_prompt", text: "Another task", attachments: [] },
    subagent: { key: "deep_call", parentKey: "resume_from_root" },
  });
  await settle();
  expect(service.list({ parentJobId: nestedJob.id, includeArchived: false, limit: 10 }).items).toHaveLength(
    1,
  );
});

it("keeps a completed native branch stopped until its immediate native parent actually resumes", async () => {
  const { service, harness, parent, child, s } = await withHelper();
  const external = await service.start({
    owner: sam.id,
    createdBy: sam,
    parentJobId: child.id,
    message: msg("External"),
  });
  const externalSession = harness.last;
  await service.stop(external.id);
  await settle();
  s.emit({ kind: "turn.ended", data: { outcome: "done" }, subagent: helper });
  await settle();
  expect(service.get(child.id).status).toBe("completed");
  await service.stop(parent.id);
  await settle();
  await service.send(parent.id, msg("Another root task"), sam);
  await settle();
  expect(service.get(external.id).status).toBe("idle");
  expect(externalSession.sent).toHaveLength(1);
  s.emit({
    kind: "message.user",
    data: { messageId: "native_resumes", text: "Continue your task", attachments: [] },
    subagent: helper,
  });
  await settle();
  expect(service.get(child.id).status).toBe("running");
  expect(service.get(external.id).status).toBe("running");
  expect(externalSession.sent).toHaveLength(2);
});

describe("usage-limit tree recovery", () => {
  it.each([
    { count: 6, switched: false },
    { count: 9, switched: false },
    { count: 9, switched: true },
    { count: 6, switched: true, idle: true },
  ])("recovers $count agents, second account: $switched", async ({ count, switched, idle = false }) => {
    const { vi } = await import("vitest");
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
      now: new Date("2026-11-04T20:34:00Z"),
    });
    const t = setup(
      switched
        ? {
            steering: true,
            accounts: {
              starting: async () => [],
              rotates: () => true,
              limited: async () => ({ kind: "switched", label: "Claude Code", from: "Work", to: "Personal" }),
              nextFree: () => null,
            },
          }
        : { steering: true },
    );
    try {
      const parent = await t.service.start({
        owner: "usr_sam",
        createdBy: sam,
        message: msg("Check all modules"),
      });
      const first = t.harness.last;
      for (let i = 0; i < count; i++) {
        const ref = { key: `call_${i}`, callId: `call_${i}`, agentId: `agent_${i}`, title: `Module ${i}` };
        first.emit({
          kind: "message.user",
          data: { messageId: `prompt_${i}`, text: "Check this module", attachments: [] },
          subagent: ref,
        });
        first.emit({
          kind: "turn.ended",
          data: {
            outcome: "failed",
            error: {
              code: "rate_limited",
              message: "You've hit your session limit · resets 9pm (UTC)",
              retryable: true,
              resetsAt: "2026-11-04T21:00:00.000Z",
            },
          },
          subagent: ref,
        });
      }
      if (idle) first.emit({ kind: "turn.ended", data: { outcome: "done" } });
      await vi.advanceTimersByTimeAsync(100);
      const children = t.service.list({ includeArchived: false, parentJobId: parent.id, limit: 20 }).items;
      expect(children).toHaveLength(count);
      for (const child of children)
        expect(child).toMatchObject({ status: "paused_usage_limit", resumesAt: "2026-11-04T21:00:00.000Z" });
      if (!switched)
        expect(t.service.get(parent.id)).toMatchObject({
          status: "paused_usage_limit",
          resumesAt: "2026-11-04T21:00:00.000Z",
        });
      const pauses = t.read(parent.id).filter((e) => e.kind === "notice" && e.data.code === "usage_paused");
      expect(pauses).toHaveLength(1);
      expect(pauses[0]?.data).toMatchObject({ text: expect.stringContaining(`${count} sub-agents paused`) });
      if (!switched) await vi.advanceTimersByTimeAsync(Date.parse("2026-11-04T21:00:00Z") - Date.now());
      expect(t.service.get(parent.id).status).toBe("running");
      expect(t.harness.sessions).toHaveLength(2);
      expect(t.harness.last.launch.resumeFrom).toBe(first.resumeRef);
      for (let i = 0; i < count; i++) expect(t.harness.last.sent[0]?.message.text).toContain(`agent_${i}`);
      // Claude resumes each agent with a fresh call id, preserving its agent/session id.
      for (let i = 0; i < count; i++)
        t.harness.last.emit({
          kind: "message.user",
          data: { messageId: `continue_${i}`, text: "Continue", attachments: [] },
          subagent: { key: `new_call_${i}`, callId: `new_call_${i}`, agentId: `agent_${i}` },
        });
      await vi.advanceTimersByTimeAsync(100);
      const resumed = t.service.list({ includeArchived: false, parentJobId: parent.id, limit: 20 }).items;
      expect(resumed.map((c) => c.id).sort()).toEqual(children.map((c) => c.id).sort());
      expect(resumed.every((c) => c.status === "running" && c.resumesAt === undefined)).toBe(true);
      for (const child of resumed)
        expect(t.read(child.id).filter((e) => e.kind === "message.user")).toHaveLength(2);
      expect(
        t.read(parent.id).filter((e) => e.kind === "notice" && e.data.code === "usage_tree_resumed"),
      ).toHaveLength(1);
      expect(t.harness.last.steered).toHaveLength(1);
      expect(t.harness.last.steered[0]?.text).toContain(`Resumed ${count} sub-agents`);
    } finally {
      await t.service.closeAll();
      vi.useRealTimers();
    }
  });
});

it("resumes ordinary child jobs and nested helpers after an account change, once each", async () => {
  const { vi } = await import("vitest");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-11-04T20:34:00Z") });
  let changed: ((person: string, harness: string) => void) | undefined;
  let available = false;
  const t = setup({
    accounts: {
      starting: async () => [],
      rotates: () => false,
      limited: async () => undefined,
      nextFree: () => (available ? null : "2026-11-04T21:00:00.000Z"),
      onChange: (listener) => {
        changed = listener;
        return () => {};
      },
    },
  });
  try {
    const root = await t.service.start({ owner: "usr_sam", createdBy: sam, message: msg("Root") });
    const child = await t.service.start({
      owner: "usr_sam",
      createdBy: sam,
      parentJobId: root.id,
      message: msg("Child"),
    });
    const nested = await t.service.start({
      owner: "usr_sam",
      createdBy: sam,
      parentJobId: child.id,
      message: msg("Nested"),
    });
    for (const session of t.harness.sessions)
      session.emit({
        kind: "turn.ended",
        data: {
          outcome: "failed",
          error: {
            code: "rate_limited",
            message: "Limit",
            retryable: true,
            resetsAt: "2026-11-04T21:00:00.000Z",
          },
        },
      });
    await vi.advanceTimersByTimeAsync(100);
    for (const job of [root, child, nested]) expect(t.service.get(job.id).status).toBe("paused_usage_limit");
    available = true;
    changed?.("usr_sam", "fake");
    await vi.advanceTimersByTimeAsync(100);
    for (const job of [root, child, nested]) {
      expect(t.service.get(job.id).status).toBe("running");
      expect(t.harness.sessions.filter((s) => s.launch.jobId === job.id)).toHaveLength(2);
    }
    expect(t.read(root.id).some((e) => e.kind === "notice" && e.data.code === "usage_tree_resumed")).toBe(
      true,
    );
  } finally {
    await t.service.closeAll();
    vi.useRealTimers();
  }
});

it("restores a persisted usage wake-up and child identity after server restart", async () => {
  const { vi } = await import("vitest");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-11-04T20:34:00Z") });
  const first = setup();
  let again: ReturnType<typeof setup> | undefined;
  try {
    const root = await first.service.start({ owner: "usr_sam", createdBy: sam, message: msg("Root") });
    const ref = { key: "call_persisted", callId: "call_persisted", agentId: "agent_persisted" };
    first.harness.last.emit({
      kind: "message.user",
      data: { messageId: "m_persisted", text: "Continue this task", attachments: [] },
      subagent: ref,
    });
    first.harness.last.emit({
      kind: "turn.ended",
      data: {
        outcome: "failed",
        error: {
          code: "rate_limited",
          message: "Limit",
          retryable: true,
          resetsAt: "2026-11-04T21:00:00.000Z",
        },
      },
      subagent: ref,
    });
    await vi.advanceTimersByTimeAsync(100);
    const child = first.service.list({ includeArchived: false, parentJobId: root.id, limit: 10 }).items[0];
    await first.service.closeAll();
    again = setup({ restart: true });
    expect(again.service.get(root.id).status).toBe("paused_usage_limit");
    await vi.advanceTimersByTimeAsync(Date.parse("2026-11-04T21:00:00Z") - Date.now());
    expect(again.harness.last.sent[0]?.message.text).toContain("agent_persisted");
    again.harness.last.emit({
      kind: "message.user",
      data: { messageId: "m_resumed", text: "Continue", attachments: [] },
      subagent: { key: "fresh_call", agentId: "agent_persisted" },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(
      again.service.list({ includeArchived: false, parentJobId: root.id, limit: 10 }).items.map((j) => j.id),
    ).toEqual([child?.id]);
  } finally {
    await (again ?? first).service.closeAll();
    vi.useRealTimers();
  }
});

it("pauses an idle root on a standalone harness usage error and offers manual recovery", async () => {
  const { vi } = await import("vitest");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-11-04T20:34:00Z") });
  const t = setup();
  try {
    const root = await t.service.start({ owner: "usr_sam", createdBy: sam, message: msg("Root") });
    t.harness.last.reply("Waiting for background work.");
    await vi.advanceTimersByTimeAsync(0);
    t.harness.last.emit({
      kind: "error",
      data: {
        code: "rate_limited",
        message: "Session limit",
        retryable: true,
        resetsAt: "2026-11-04T21:00:00.000Z",
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(t.service.get(root.id)).toMatchObject({
      status: "paused_usage_limit",
      resumesAt: "2026-11-04T21:00:00.000Z",
    });
    await t.service.resumeUsage(root.id, sam);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.service.get(root.id).status).toBe("running");
    expect(t.harness.sessions).toHaveLength(2);
  } finally {
    await t.service.closeAll();
    vi.useRealTimers();
  }
});

it("pauses and reuses a nested native helper when the first usage stop takes down the owning tree", async () => {
  const { vi } = await import("vitest");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-11-04T20:34:00Z") });
  const t = setup();
  try {
    const root = await t.service.start({ owner: "usr_sam", createdBy: sam, message: msg("Root") });
    const first = t.harness.last;
    const outer = { key: "outer_call", callId: "outer_call", agentId: "outer_agent" };
    const inner = {
      key: "inner_call",
      callId: "inner_call",
      agentId: "inner_agent",
      parentKey: "outer_call",
    };
    for (const ref of [outer, inner])
      first.emit({
        kind: "message.user",
        data: { messageId: ref.key, text: "Check", attachments: [] },
        subagent: ref,
      });
    first.emit({
      kind: "turn.ended",
      data: {
        outcome: "failed",
        error: {
          code: "rate_limited",
          message: "Limit",
          retryable: true,
          resetsAt: "2026-11-04T21:00:00.000Z",
        },
      },
      subagent: inner,
    });
    await vi.advanceTimersByTimeAsync(100);
    const child = t.service.list({ includeArchived: false, parentJobId: root.id, limit: 10 }).items[0];
    if (!child) throw new Error("No native child");
    const nested = t.service.list({ includeArchived: false, parentJobId: child.id, limit: 10 }).items[0];
    expect(child.status).toBe("paused_usage_limit");
    expect(nested?.status).toBe("paused_usage_limit");
    expect(t.read(root.id).filter((e) => e.kind === "notice" && e.data.code === "usage_paused")).toHaveLength(
      1,
    );
    expect(
      t.read(root.id).find((e) => e.kind === "notice" && e.data.code === "usage_paused")?.data,
    ).toMatchObject({ text: expect.stringContaining("2 sub-agents paused") });
    await vi.advanceTimersByTimeAsync(Date.parse("2026-11-04T21:00:00Z") - Date.now());
    expect(t.harness.last.sent[0]?.message.text).toContain("inner_agent");
    t.harness.last.emit({
      kind: "message.user",
      data: { messageId: "resumed_inner", text: "Continue", attachments: [] },
      subagent: { key: "new_inner", callId: "new_inner", agentId: "inner_agent" },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(t.service.list({ includeArchived: false, parentJobId: child.id, limit: 10 }).items).toMatchObject([
      { id: nested?.id, status: "running" },
    ]);
  } finally {
    await t.service.closeAll();
    vi.useRealTimers();
  }
});
