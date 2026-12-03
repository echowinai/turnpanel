import { type jobTools, type Principal, TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";
import { SPACE_OWNER } from "./space-owner.js";
import { registerJobTools } from "./tools.js";

const SPACE = "spc_alpha";
const NAMES: Record<string, string> = { usr_sam: "Sam Rivera", usr_priya: "Priya Shah" };

/** Taking over a job (jobs.md section 9, "Taking over a job"). */
function build(missing: (personId: string) => jobTools.TakeOverAccount[] = () => []) {
  const db = Database.openMemory("space");
  const hub = new Hub();
  const harness = new FakeHarness("pi");
  const ended: string[] = [];
  const jobs = new JobService({
    spaceId: SPACE,
    db,
    events: new JobEventStore(db, SPACE, hub),
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "pi", model: null }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
    },
    adapter: (id) => (id === "pi" ? harness : undefined),
    // Each process runs as the job's owner, with the owner's own token and secrets.
    launchFor: async (job) => ({
      spaceId: SPACE,
      jobId: job.id,
      user: `linux-${job.ownerId}`,
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: { SECRET_OF: job.ownerId },
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp", token: `tp_job_${job.ownerId}` },
      launcher: { start: async () => Promise.reject(new Error("unused")), writeFile: async () => {} },
      home: `/home/${job.ownerId}`,
    }),
    isSpaceAdmin: () => false,
    endProcesses: async (job) => void ended.push(job.id),
  });
  const facts = new FakeFacts()
    .person("usr_sam", "member")
    .person("usr_priya", "member")
    .person("usr_vic", "member")
    .space(SPACE)
    .member("usr_sam", SPACE, "member")
    .member("usr_priya", SPACE, "member")
    .member("usr_vic", SPACE, "viewer");
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit, TOOLS);
  registerJobTools(registry, {
    space: () => ({ jobs, events: new JobEventStore(db, SPACE, hub) }),
    mayChangePermissionMode: () => false,
    personName: (id) => NAMES[id] ?? "Someone",
    takeOverAccounts: (personId) => missing(personId),
  });
  const call = (principal: Principal, tool: string, input: Record<string, unknown>) =>
    registry.call({ principal, tool, input, space: SPACE });
  const events = (jobId: string) => new JobEventStore(db, SPACE, hub).read(jobId, 0, 1000).events;
  return { jobs, registry, harness, audit, db, call, events, ended };
}

async function samsJob(t: ReturnType<typeof build>) {
  const job = await t.jobs.start({
    owner: "usr_sam",
    createdBy: { type: "person", id: "usr_sam" },
    message: { text: "Tidy the reports", attachments: [] },
  });
  await settle();
  t.harness.last.reply("Tidied three of them.");
  await settle();
  return job;
}

describe("taking over another member's job", () => {
  it("makes the taker the owner, records it in the chat and keeps the previous owner", async () => {
    const t = build();
    const job = await samsJob(t);
    const taken = (await t.call(session("usr_priya"), "jobs.takeOver", { jobId: job.id })) as {
      ownerId: string;
      previousOwners: { id: string; until: string }[];
    };
    expect(taken.ownerId).toBe("usr_priya");
    expect(taken.previousOwners).toEqual([{ id: "usr_sam", until: expect.any(String) }]);
    const line = t.events(job.id).find((e) => e.kind === "job.owner");
    expect(line?.data).toEqual({
      from: "usr_sam",
      to: { type: "person", id: "usr_priya" },
      by: { type: "person", id: "usr_priya" },
      fromName: "Sam Rivera",
      toName: "Priya Shah",
    });
    expect(line?.at).toEqual(expect.any(String));
    expect(t.audit.events.some((e) => e.action === "job.taken_over")).toBe(true);
  });

  it("runs later turns on the taker's accounts, in a new session that carries the conversation", async () => {
    const t = build();
    const job = await samsJob(t);
    const before = t.harness.last;
    expect(before.launch.user).toBe("linux-usr_sam");
    await t.call(session("usr_priya"), "jobs.takeOver", { jobId: job.id });
    // The previous owner's process is gone, and with it everything that ran on their accounts.
    expect(before.closed).toBe(true);
    expect(t.ended).toEqual([job.id]);

    await t.call(session("usr_priya"), "jobs.send", { jobId: job.id, message: { text: "Carry on" } });
    await settle();
    const after = t.harness.last;
    expect(after).not.toBe(before);
    expect(after.launch.user).toBe("linux-usr_priya");
    expect(after.launch.home).toBe("/home/usr_priya");
    expect(after.launch.env).toEqual({ SECRET_OF: "usr_priya" });
    expect(after.launch.mcp.token).toBe("tp_job_usr_priya");
    expect(JSON.stringify(after.launch)).not.toContain("usr_sam");
    // Sam's harness session is in Sam's home under Sam's sign-in: not resumed, the transcript carries over.
    expect(after.launch.resumeFrom).toBeUndefined();
    expect(after.launch.history?.map((m) => m.text)).toEqual(["Tidy the reports", "Tidied three of them."]);
    expect(
      t.events(job.id).some((e) => e.kind === "notice" && e.data.code === "continued_from_transcript"),
    ).toBe(true);
    // Sam can no longer reply; Priya can.
    await expect(
      t.call(session("usr_sam"), "jobs.send", { jobId: job.id, message: { text: "Mine" } }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("stops a running turn and continues it under the taker", async () => {
    const t = build();
    const job = await t.jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Long task", attachments: [] },
    });
    await settle();
    const running = t.harness.last;
    expect(t.jobs.get(job.id).status).toBe("running");
    const check = await t.call(session("usr_priya"), "jobs.takeOverCheck", { jobId: job.id });
    expect(check).toEqual({ blocked: null, missing: [], running: true });

    await t.call(session("usr_priya"), "jobs.takeOver", { jobId: job.id });
    await settle();
    expect(running.stopped).toBe(1);
    expect(running.closed).toBe(true);
    const kinds = t.events(job.id).map((e) => e.kind);
    // The cut-off turn ends before the owner changes; nothing of the history is lost.
    expect(kinds.lastIndexOf("turn.ended")).toBeLessThan(kinds.indexOf("job.owner"));
    const next = t.harness.last;
    expect(next).not.toBe(running);
    expect(next.launch.user).toBe("linux-usr_priya");
    expect(next.sent[0]?.message.text).toContain("Priya Shah took over this job");
    const started = t
      .events(job.id)
      .filter((e) => e.kind === "turn.started")
      .at(-1);
    expect(started?.data).toMatchObject({ by: { type: "person", id: "usr_priya" } });
  });

  it("says which account is missing before changing anything", async () => {
    const t = build((personId) =>
      personId === "usr_priya"
        ? [
            {
              kind: "harness",
              harness: "pi",
              label: "Claude Code",
              required: true,
              how: "Sign in to Claude Code from your profile.",
            },
            { kind: "github", label: "GitHub", required: false, how: "Connect GitHub on your profile." },
          ]
        : [],
    );
    const job = await samsJob(t);
    const check = (await t.call(session("usr_priya"), "jobs.takeOverCheck", { jobId: job.id })) as {
      missing: { label: string; required: boolean }[];
    };
    expect(check.missing.map((m) => [m.label, m.required])).toEqual([
      ["Claude Code", true],
      ["GitHub", false],
    ]);
    await expect(t.call(session("usr_priya"), "jobs.takeOver", { jobId: job.id })).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("Connect Claude Code first"),
      details: { reason: "account_missing" },
    });
    expect(t.jobs.get(job.id).ownerId).toBe("usr_sam");
    expect(t.events(job.id).some((e) => e.kind === "job.owner")).toBe(false);
  });

  it("goes ahead when only an optional account is missing", async () => {
    const t = build(() => [
      { kind: "github", label: "GitHub", required: false, how: "Connect GitHub on your profile." },
    ]);
    const job = await samsJob(t);
    await t.call(session("usr_priya"), "jobs.takeOver", { jobId: job.id });
    expect(t.jobs.get(job.id).ownerId).toBe("usr_priya");
  });

  it("refuses your own job, a space job, an archived job and a viewer", async () => {
    const t = build();
    const job = await samsJob(t);
    await expect(t.call(session("usr_sam"), "jobs.takeOver", { jobId: job.id })).rejects.toMatchObject({
      code: "conflict",
      message: "This job is already yours.",
    });
    await expect(t.call(session("usr_vic"), "jobs.takeOver", { jobId: job.id })).rejects.toMatchObject({
      code: "forbidden",
    });
    const spaceJob = await t.jobs.start({
      owner: SPACE_OWNER,
      createdBy: { type: "automation", id: "aut_nightly" },
      message: { text: "Nightly", attachments: [] },
    });
    await expect(t.call(session("usr_priya"), "jobs.takeOver", { jobId: spaceJob.id })).rejects.toMatchObject(
      {
        code: "conflict",
        message: expect.stringContaining("runs as the space"),
      },
    );
    await t.jobs.archive(job.id, { type: "person", id: "usr_sam" }, false);
    const check = (await t.call(session("usr_priya"), "jobs.takeOverCheck", { jobId: job.id })) as {
      blocked: string | null;
    };
    expect(check.blocked).toContain("archived");
  });

  it("records each owner in turn when a job changes hands twice", async () => {
    const t = build();
    const job = await samsJob(t);
    await t.call(session("usr_priya"), "jobs.takeOver", { jobId: job.id });
    await t.call(session("usr_sam"), "jobs.takeOver", { jobId: job.id });
    const now = t.jobs.get(job.id);
    expect(now.ownerId).toBe("usr_sam");
    expect(now.previousOwners?.map((o) => o.id)).toEqual(["usr_sam", "usr_priya"]);
  });
});
