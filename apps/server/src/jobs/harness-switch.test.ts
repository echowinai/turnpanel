import { type Principal, TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";
import { registerJobTools } from "./tools.js";

const SPACE = "spc_alpha";

/** Switching a job's harness (jobs.md section 5c). */
function build() {
  const db = Database.openMemory("space");
  const hub = new Hub();
  const claude = new FakeHarness("claude-code");
  claude.label = "Claude Code";
  const codex = new FakeHarness("codex");
  codex.label = "Codex";
  codex.defaultPermissionMode = "codex-ask";
  const adapters: Record<string, FakeHarness> = { "claude-code": claude, codex };
  const jobs = new JobService({
    spaceId: SPACE,
    db,
    events: new JobEventStore(db, SPACE, hub),
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "claude-code", model: "claude-sonnet-5-5" }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
    },
    adapter: (id) => adapters[id],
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
  });
  const facts = new FakeFacts()
    .person("usr_sam", "member")
    .person("usr_priya", "member")
    .space(SPACE)
    .member("usr_sam", SPACE, "member")
    .member("usr_priya", SPACE, "member");
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit, TOOLS);
  registerJobTools(registry, {
    space: () => ({ jobs, events: new JobEventStore(db, SPACE, hub) }),
    mayChangePermissionMode: () => false,
  });
  const call = (principal: Principal, tool: string, input: Record<string, unknown>) =>
    registry.call({ principal, tool, input, space: SPACE });
  const events = (jobId: string) => new JobEventStore(db, SPACE, hub).read(jobId, 0, 1000).events;
  return { jobs, claude, codex, audit, call, events };
}

async function samsJob(t: ReturnType<typeof build>) {
  const job = await t.jobs.start({
    owner: "usr_sam",
    createdBy: { type: "person", id: "usr_sam" },
    message: { text: "Use teal for the header", attachments: [] },
  });
  await settle();
  t.claude.last.reply("Done, the header is teal.");
  await settle();
  return job;
}

describe("switching a job's harness", () => {
  it("keeps the same job and conversation, and the next message goes to the new harness with it", async () => {
    const t = build();
    const job = await samsJob(t);
    const before = t.events(job.id);
    const switched = (await t.call(session("usr_sam"), "jobs.switchHarness", {
      jobId: job.id,
      harness: "codex",
    })) as { id: string; harness: string; model: string | null; permissionMode: string };
    expect(switched).toMatchObject({
      id: job.id,
      harness: "codex",
      model: null,
      permissionMode: "codex-ask",
    });
    expect(t.claude.last.closed).toBe(true);
    // Nothing that was there is changed; one line records the switch.
    const after = t.events(job.id);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((e) => e.kind)).toEqual(["job.harness"]);
    expect(after.at(-1)?.data).toMatchObject({ from: "claude-code", to: "codex", label: "Codex" });
    expect(t.audit.events.some((e) => e.action === "job.harness_switched")).toBe(true);

    await t.call(session("usr_sam"), "jobs.send", { jobId: job.id, message: { text: "Now make it bold" } });
    await settle();
    expect(t.codex.sessions).toHaveLength(1);
    expect(t.codex.last.launch.resumeFrom).toBeUndefined();
    // Codex starts fresh with the conversation so far (its adapter puts it ahead of the message), and gets the
    // message as it was typed.
    expect(t.codex.last.launch.history?.map((m) => [m.role, m.text])).toEqual([
      ["user", "Use teal for the header"],
      ["assistant", "Done, the header is teal."],
    ]);
    expect(t.codex.last.sent[0]?.message.text).toBe("Now make it bold");
    const typed = t
      .events(job.id)
      .filter((e) => e.kind === "message.user")
      .at(-1);
    expect(typed?.data).toMatchObject({ text: "Now make it bold" });
    t.codex.last.reply("Bold teal it is.");
    await settle();
    // The new process keeps its own session from then on.
    await t.call(session("usr_sam"), "jobs.send", { jobId: job.id, message: { text: "Thanks" } });
    await settle();
    expect(t.codex.last.sent[1]?.message.text).toBe("Thanks");
    await t.jobs.interruptAll();
  });

  it("refuses while working, for the same or a missing harness, and for anyone but the owner", async () => {
    const t = build();
    const job = await t.jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Work", attachments: [] },
    });
    await settle();
    await expect(
      t.call(session("usr_sam"), "jobs.switchHarness", { jobId: job.id, harness: "codex" }),
    ).rejects.toMatchObject({ code: "conflict" });
    t.claude.last.reply("Done.");
    await settle();
    await expect(
      t.call(session("usr_sam"), "jobs.switchHarness", { jobId: job.id, harness: "claude-code" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      t.call(session("usr_sam"), "jobs.switchHarness", { jobId: job.id, harness: "cursor" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      t.call(session("usr_priya"), "jobs.switchHarness", { jobId: job.id, harness: "codex" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(t.jobs.get(job.id).harness).toBe("claude-code");
    await t.jobs.interruptAll();
  });

  it("switches back with the default model of the original harness", async () => {
    const t = build();
    const job = await samsJob(t);
    await t.jobs.switchHarness(job.id, "codex", { type: "person", id: "usr_sam" });
    const back = await t.jobs.switchHarness(job.id, "claude-code", { type: "person", id: "usr_sam" });
    expect(back).toMatchObject({ harness: "claude-code", model: "claude-sonnet-5-5" });
    await t.jobs.interruptAll();
  });
});
