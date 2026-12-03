import { readFileSync } from "node:fs";
import { ApiError } from "@turnpanel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Harness, MEMBERS, setup } from "./test-kit.js";

let h: Harness;
afterEach(async () => {
  vi.useRealTimers();
  if (!h) return;
  await h.svc.stop();
  h.close();
});

const flush = () => new Promise((r) => setImmediate(r));

const JOB = (run = "", extra = "") => `
name = "Weekly report"
[trigger]
schedule = "0 8 * * MON"
timezone = "America/Chicago"
[action]
type = "job"
harness = "fake"
model = "local/qwen3.6-35b"
workdir = "/work/reports"
instruction = "Build the report."
${run}
${extra}
`;

function only() {
  const [a] = h.svc.list();
  if (!a) throw new Error("no automation");
  return a;
}

describe("job runs", () => {
  it("starts a job as the space, marked with the automation, and records the run when its turn ends", async () => {
    h = setup();
    h.write("r.toml", JOB());
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.svc.store.run(r.runId)?.job_id).toMatch(/^job_/));
    const run = h.svc.store.run(r.runId);
    const job = h.jobs.get(run?.job_id as string);
    expect(job).toMatchObject({
      title: "Weekly report",
      ownerId: "space",
      model: "local/qwen3.6-35b",
      workdir: "/work/reports",
      createdBy: { type: "automation", id: only().id },
    });
    expect(h.harness.last.launch.user).toBe("space-runner");
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));
    const text = h.harness.last.sent[0]?.message.text ?? "";
    expect(text).toContain("Build the report.");
    expect(text).toContain(`run ${r.runId}`);
    expect(text).toContain("triggered by manual");

    h.harness.last.reply("Done.");
    await h.svc.idle();
    expect(h.svc.store.run(r.runId)).toMatchObject({ status: "succeeded", job_id: job.id });
    expect(h.audit.actions().slice(-2)).toEqual(["automation.run_started", "automation.run_finished"]);
  });

  it("keeps the run going while its job switches account after a usage limit and carries on", async () => {
    let switched = false;
    h = setup({
      autoContinue: { enabled: true, limit: 5 },
      accounts: {
        rotates: () => true,
        limited: async () => {
          switched = true;
          return { kind: "switched", label: "Claude Code", from: "Work", to: "Personal" };
        },
        starting: async () => [],
      },
    });
    h.write("r.toml", JOB());
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));
    const first = h.harness.last;
    first.emit({
      kind: "tool.started",
      data: { callId: "c1", name: "Bash", title: "Build", category: "execute", input: {} },
    });
    first.emit({
      kind: "turn.ended",
      data: {
        outcome: "failed",
        error: { code: "rate_limited", message: "Usage limit reached", retryable: true },
      },
    });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(2));
    expect(switched).toBe(true);
    expect(h.svc.store.run(r.runId)?.status).toBe("running");
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));
    h.harness.last.reply("Done.");
    await h.svc.idle();
    expect(h.svc.store.run(r.runId)?.status).toBe("succeeded");
  });

  it("follows its message into the turn that sends it again on another account", async () => {
    h = setup({
      autoContinue: { enabled: true, limit: 5 },
      accounts: {
        rotates: () => true,
        limited: async () => ({ kind: "switched", label: "Claude Code", from: "Work", to: "Personal" }),
        starting: async () => [],
      },
    });
    h.write("r.toml", JOB());
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));
    // No tool ran, so the same message goes again on the next account.
    h.harness.last.emit({
      kind: "turn.ended",
      data: {
        outcome: "failed",
        error: { code: "rate_limited", message: "Usage limit reached", retryable: true },
      },
    });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(2));
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));
    expect(h.harness.last.sent[0]?.message.text).toContain(`run ${r.runId}`);
    expect(h.svc.store.run(r.runId)?.status).toBe("running");
    h.harness.last.reply("Done.");
    await h.svc.idle();
    expect(h.svc.store.run(r.runId)?.status).toBe("succeeded");
  });

  it("passes the action's model options to the job it starts", async () => {
    h = setup();
    h.write(
      "r.toml",
      JOB("", "").replace(
        'model = "local/qwen3.6-35b"',
        'model = "opus"\nmodel_options = { effort = "high", thinking = true }',
      ),
    );
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.svc.store.run(r.runId)?.job_id).toMatch(/^job_/));
    const job = h.jobs.get(h.svc.store.run(r.runId)?.job_id as string);
    expect(job).toMatchObject({ model: "opus", modelOptions: { effort: "high", thinking: true } });
  });

  it("starts a temporary job each run when asked, which archives itself once its turn ends", async () => {
    h = setup();
    h.write(
      "r.toml",
      JOB().replace(
        'instruction = "Build the report."',
        'temporary = true\ninstruction = "Build the report."',
      ),
    );
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.svc.store.run(r.runId)?.job_id).toMatch(/^job_/));
    const jobId = h.svc.store.run(r.runId)?.job_id as string;
    expect(h.jobs.get(jobId)).toMatchObject({ temporary: true, archivedAt: null });
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));

    h.harness.last.reply("Done.");
    await h.svc.idle();
    expect(h.svc.store.run(r.runId)).toMatchObject({ status: "succeeded", job_id: jobId });
    await vi.waitFor(() => expect(h.jobs.get(jobId).archivedAt).not.toBeNull());
  });

  it("continues an existing job when the action names one, and fails plainly when it is gone", async () => {
    h = setup();
    h.write("a.toml", JOB());
    h.svc.sync();
    const first = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.svc.store.run(first.runId)?.job_id).toMatch(/^job_/));
    const jobId = h.svc.store.run(first.runId)?.job_id as string;
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));
    h.harness.last.reply("Done.");
    await h.svc.idle();

    h.write(
      "b.toml",
      JOB()
        .replace('name = "Weekly report"', 'name = "Follow up"')
        .replace(
          'instruction = "Build the report."',
          `job_id = "${jobId}"\ninstruction = "Check the totals."`,
        ),
    );
    h.svc.sync();
    const follow = h.svc.list().find((a) => a.name === "Follow up");
    if (!follow) throw new Error("no follow-up");
    const second = await h.svc.requestRun(follow.id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.svc.store.run(second.runId)?.job_id).toBe(jobId));
    await vi.waitFor(() =>
      expect(h.harness.last.sent.some((m) => m.message.text.includes("Check the totals."))).toBe(true),
    );
    h.harness.last.reply("Checked.");
    await h.svc.idle();
    expect(h.svc.store.run(second.runId)).toMatchObject({ status: "succeeded", job_id: jobId });

    h.write(
      "c.toml",
      JOB()
        .replace('name = "Weekly report"', 'name = "Gone"')
        .replace('instruction = "Build the report."', 'job_id = "job_missing"\ninstruction = "Hello."'),
    );
    h.svc.sync();
    const gone = h.svc.list().find((a) => a.name === "Gone");
    if (!gone) throw new Error("no gone");
    const third = await h.svc.requestRun(gone.id, { trigger: "manual" });
    await h.svc.idle();
    expect(h.svc.store.run(third.runId)).toMatchObject({ status: "failed" });
    expect(h.svc.store.run(third.runId)?.reason).toContain("doesn't exist");
  });

  it("runs as a consenting member: their job, their user", async () => {
    h = setup();
    h.write("r.toml", JOB('[run]\nas = "sam"'));
    h.svc.sync();
    h.svc.consent(only().id, MEMBERS.sam, true);
    await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(1));
    expect(h.jobs.list({ includeArchived: false, limit: 5 }).items[0]).toMatchObject({
      ownerId: MEMBERS.sam,
    });
    expect(h.harness.last.launch.user).toBe(`m-${MEMBERS.sam}`);
    h.harness.last.reply("ok");
    await h.svc.idle();
  });

  it("tells a webhook's job that the payload is untrusted and where to find it", async () => {
    h = setup();
    h.write(
      "r.toml",
      'name = "Hook job"\n[trigger]\nwebhook = true\n[action]\ntype = "job"\nharness = "fake"\ninstruction = "Triage it."',
    );
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, {
      trigger: "webhook",
      payload: { bytes: new TextEncoder().encode("hello"), contentType: "text/plain" },
    });
    await vi.waitFor(() => expect(h.harness.sessions[0]?.sent).toHaveLength(1));
    const text = h.harness.last.sent[0]?.message.text ?? "";
    expect(text).toContain(`/space/.runs/${r.runId}/payload`);
    expect(text).toMatch(/untrusted/);
    expect(text).not.toContain("hello");
    h.harness.last.reply("ok");
    await h.svc.idle();
  });

  it("marks a failed turn failed, and a job that can't start failed", async () => {
    h = setup();
    h.write("r.toml", JOB("", '[notify]\non = ["failure"]'));
    h.svc.sync();
    const a = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(1));
    h.harness.last.emit({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "x", message: "boom", retryable: false } },
    });
    await h.svc.idle();
    expect(h.svc.store.run(a.runId)?.status).toBe("failed");
    expect(h.notices.at(-1)).toMatchObject({ kind: "automation.failed" });

    h.harness.failNextStart = new Error("no model loaded");
    const b = await h.svc.requestRun(only().id, { trigger: "manual" });
    await h.svc.idle();
    expect(h.svc.store.run(b.runId)).toMatchObject({ status: "failed" });
    expect(h.svc.store.run(b.runId)?.reason).toMatch(/couldn't be started/);
  });

  it("stops a job whose turn runs past the timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h = setup();
    h.write("r.toml", JOB("[run]\ntimeout_minutes = 1"));
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.advanceTimersByTimeAsync(10);
    await flush();
    expect(h.harness.sessions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await h.svc.idle();
    expect(h.harness.last.stopped).toBe(1);
    expect(h.svc.store.run(r.runId)).toMatchObject({ status: "timed_out" });
  });

  it("starts a run when another job finishes", async () => {
    h = setup();
    h.write(
      "r.toml",
      'name = "After jobs"\n[trigger]\non = ["job.finished"]\n[action]\ntype = "program"\nprogram = "react"',
    );
    h.svc.sync();
    h.svc.start();
    const other = await h.jobs.start({
      owner: MEMBERS.sam,
      createdBy: { type: "person", id: MEMBERS.sam },
      message: { text: "hi", attachments: [] },
    });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(1));
    h.harness.last.reply("done");
    await vi.waitFor(() => expect(h.launcher.processes).toHaveLength(1));
    const runId = h.svc.runs({ includeOutput: false, limit: 1 }).items[0]?.id;
    const payload = JSON.parse(readFileSync(`${h.dir}/folder/.runs/${runId}/payload`, "utf8"));
    expect(payload).toMatchObject({ event: "job.finished", data: { jobId: other.id, status: "idle" } });
    h.launcher.last.exit(0);
    await h.svc.idle();
  });

  it("doesn't start itself from its own job finishing", async () => {
    h = setup();
    h.write(
      "r.toml",
      'name = "Loop"\n[trigger]\non = ["job.finished"]\n[action]\ntype = "job"\nharness = "fake"\ninstruction = "Go."',
    );
    h.svc.sync();
    h.svc.start();
    await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(1));
    h.harness.last.reply("done");
    await h.svc.idle();
    await flush();
    expect(h.harness.sessions).toHaveLength(1);
  });
});

describe("approvals in automation jobs (jobs.md section 4)", () => {
  const approval = {
    kind: "approval.requested" as const,
    data: {
      approvalId: "apr_1",
      title: "Run a command",
      detail: "rm -r build",
      options: [
        { id: "allow", label: "Allow once", kind: "allow_once" as const },
        { id: "reject", label: "Reject", kind: "reject_once" as const },
      ],
    },
  };
  const sam = { type: "person" as const, id: MEMBERS.sam };
  const admin = { type: "person" as const, id: MEMBERS.admin };

  it("waits for the space's admins by default and notifies them when asked", async () => {
    h = setup();
    h.write("r.toml", JOB("", '[notify]\non = ["approval"]'));
    h.svc.sync();
    h.svc.start();
    await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(1));
    h.harness.last.emit(approval);
    await vi.waitFor(() => expect(h.notices.at(-1)?.kind).toBe("automation.needs_approval"));
    expect(h.notices.at(-1)?.to).toEqual([MEMBERS.admin]);
    const jobId = h.jobs.list({ includeArchived: false, limit: 1 }).items[0]?.id as string;
    expect(h.jobs.get(jobId).status).toBe("waiting");
    // An admin may answer a space-run job's approval; another member may not.
    await expect(
      h.jobs.respond(jobId, "apr_1", { kind: "approval", optionId: "allow" }, sam),
    ).rejects.toThrow(/Only the person who started this job/);
    await h.jobs.respond(jobId, "apr_1", { kind: "approval", optionId: "allow" }, admin);
    expect(h.harness.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "allow" } },
    ]);
    h.harness.last.reply("done");
    await h.svc.idle();
  });

  it("rejects after the stated time and records the timeout as the decider", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h = setup();
    h.write("r.toml", JOB('[run]\non_approval = "reject_after"\nreject_after_minutes = 5'));
    h.svc.sync();
    await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.advanceTimersByTimeAsync(10);
    await flush();
    h.harness.last.emit(approval);
    await vi.advanceTimersByTimeAsync(10);
    const jobId = h.jobs.list({ includeArchived: false, limit: 1 }).items[0]?.id as string;
    expect(h.jobs.get(jobId).status).toBe("waiting");

    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(h.harness.last.answers).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.harness.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "reject" } },
    ]);
    const events = h.db.all<{ kind: string; data: string }>(
      "select kind, data from job_events where job_id = ? order by seq",
      [jobId],
    );
    const requested = events.find((e) => e.kind === "approval.requested");
    expect(JSON.parse(requested?.data ?? "{}").expiresAt).toBe("2026-06-01T12:05:00.000Z");
    const resolved = events.find((e) => e.kind === "approval.resolved");
    expect(JSON.parse(resolved?.data ?? "{}")).toMatchObject({
      approvalId: "apr_1",
      optionId: "reject",
      by: "timeout",
    });
    expect(h.jobs.get(jobId).status).toBe("running");
  });

  it("an answer in time cancels the timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h = setup();
    h.write("r.toml", JOB('[run]\non_approval = "reject_after"\nreject_after_minutes = 5'));
    h.svc.sync();
    await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.advanceTimersByTimeAsync(10);
    await flush();
    h.harness.last.emit(approval);
    await vi.advanceTimersByTimeAsync(10);
    const jobId = h.jobs.list({ includeArchived: false, limit: 1 }).items[0]?.id as string;
    await h.jobs.respond(jobId, "apr_1", { kind: "approval", optionId: "allow" }, admin);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.harness.last.answers).toHaveLength(1);
  });

  it("only automation jobs that ask for it get a timeout", () => {
    h = setup();
    h.write("r.toml", JOB('[run]\non_approval = "reject_after"\nreject_after_minutes = 5'));
    h.svc.sync();
    const job = (createdBy: unknown) =>
      ({ id: "job_x", createdBy }) as unknown as Parameters<typeof h.svc.approvalTimeoutMs>[0];
    expect(h.svc.approvalTimeoutMs(job({ type: "person", id: MEMBERS.sam }))).toBeUndefined();
    expect(h.svc.approvalTimeoutMs(job({ type: "automation", id: only().id }))).toBe(5 * 60_000);
    expect(h.svc.approvalTimeoutMs(job({ type: "automation", id: "aut_gone" }))).toBeUndefined();
  });
});

const GROUPED = (action = "") => `
name = "Helpdesk"
[trigger]
webhook = true
group_by = "conversation.id, id"
[action]
type = "job"
harness = "fake"
instruction = "Draft a reply."
${action}
[run]
overlap = "parallel"
`;

const SAM = { type: "person", id: MEMBERS.sam } as const;
const say = (text: string) => ({ text, attachments: [] });

/** Sends a webhook call to the only automation, as the webhook route does once the call passed its check. */
async function call(body: unknown, contentType = "application/json") {
  const r = await h.svc.receiveWebhook(only().id, {
    body: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)),
    contentType,
    headers: new Headers(),
  });
  if (r.duplicate) throw new Error("unexpected duplicate");
  return r;
}

/** A call, once its run has a job. */
async function receive(body: unknown, contentType?: string) {
  const r = await call(body, contentType);
  await vi.waitFor(() => expect(h.svc.store.run(r.runId)?.job_id).toMatch(/^job_/));
  return { runId: r.runId, jobId: h.svc.store.run(r.runId)?.job_id as string };
}

/** Ends every turn that is going, until the runs have settled. */
async function finishTurns() {
  for (let i = 0; i < 5; i++) {
    for (const s of h.harness.sessions) if (s.sent.length > s.steered.length) s.reply("Done.");
    await flush();
  }
  await h.svc.idle();
}

const payloadOf = (runId: string) => readFileSync(`${h.dir}/folder/.runs/${runId}/payload`, "utf8");

describe("grouped webhook runs", () => {
  it("continues one job for calls about the same thing, and starts another for anything else", async () => {
    h = setup();
    h.write("g.toml", GROUPED());
    h.svc.sync();
    expect(only().triggerSummary).toBe("When its webhook is called, one job per conversation.id");

    const created = await receive({ id: 41, subject: "Refund" });
    await finishTurns();
    // A reply names the conversation under another path, and as JSON sent as plain text.
    const reply = await receive('{"conversation":{"id":41},"text":"Any news?"}', "text/plain");
    await finishTurns();
    const other = await receive({ id: 42 });
    await finishTurns();
    const unkeyed = await receive({ subject: "No id" });
    await finishTurns();
    const text = await receive("not json at all", "text/plain");
    await finishTurns();

    expect(reply.jobId).toBe(created.jobId);
    expect(new Set([created.jobId, other.jobId, unkeyed.jobId, text.jobId]).size).toBe(4);
    for (const r of [created, reply, other]) {
      expect(h.svc.store.run(r.runId)).toMatchObject({ status: "succeeded" });
    }
  });

  it("starts a new job once the group's job is archived", async () => {
    h = setup();
    h.write("g.toml", GROUPED());
    h.svc.sync();
    const first = await receive({ id: 7, n: 1 });
    await finishTurns();
    await h.jobs.archive(first.jobId, { type: "person", id: MEMBERS.admin }, false);
    const second = await receive({ id: 7, n: 2 });
    await finishTurns();
    expect(second.jobId).not.toBe(first.jobId);
    const third = await receive({ id: 7, n: 3 });
    await finishTurns();
    expect(third.jobId).toBe(second.jobId);
  });

  it("queues a second call about the same thing behind the first run, then continues its job without steering", async () => {
    h = setup({ steering: true });
    h.write("g.toml", GROUPED());
    h.svc.sync();
    const first = await receive({ id: 9, n: 1 });
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));
    const session = h.harness.last;
    // The first run's turn is going (its harness may even be starting): the second call waits for the run.
    const second = await call({ id: 9, n: 2 });
    expect(second.status).toBe("queued");
    expect(h.svc.store.run(second.runId)?.reason).toMatch(/run before it about the same thing/);
    await flush();
    expect(session.steered).toHaveLength(0);

    session.reply("First done.");
    await vi.waitFor(() => expect(session.sent).toHaveLength(2));
    expect(h.svc.store.run(first.runId)?.status).toBe("succeeded");
    expect(h.svc.store.run(second.runId)).toMatchObject({ status: "running", job_id: first.jobId });
    expect(session.sent[1]?.message.text).toContain(`run ${second.runId}`);
    expect(payloadOf(second.runId)).toBe('{"id":9,"n":2}');
    expect(session.steered).toHaveLength(0);

    session.reply("Second done.");
    await h.svc.idle();
    expect(h.svc.store.run(second.runId)).toMatchObject({ status: "succeeded", job_id: first.jobId });
    expect(h.jobs.list({ includeArchived: true, limit: 10 }).items).toHaveLength(1);
  });

  it("waits for a person's turn in the group's job to end, and never steers into it", async () => {
    h = setup({ steering: true });
    h.write("g.toml", GROUPED());
    h.svc.sync();
    const first = await receive({ id: 5, n: 1 });
    await finishTurns();
    const session = h.harness.last;
    await h.jobs.send(first.jobId, say("Make it shorter."), SAM);
    await vi.waitFor(() => expect(session.sent).toHaveLength(2));

    const second = await receive({ id: 5, n: 2 });
    expect(second.jobId).toBe(first.jobId);
    await flush();
    await flush();
    expect(session.sent).toHaveLength(2);
    expect(session.steered).toHaveLength(0);
    expect(h.svc.store.run(second.runId)?.status).toBe("running");

    session.reply("Shorter.");
    await vi.waitFor(() => expect(session.sent).toHaveLength(3));
    expect(session.sent[2]?.message.text).toContain(`run ${second.runId}`);
    session.reply("Done.");
    await h.svc.idle();
    expect(h.svc.store.run(second.runId)).toMatchObject({ status: "succeeded" });
  });

  it("ends a run at once when a stop drops its message, and the next call runs", async () => {
    h = setup({ jobSlots: 1 });
    h.write("g.toml", GROUPED());
    h.svc.sync();
    const first = await receive({ id: 3, n: 1 });
    await finishTurns();
    // Another job takes the space's only slot, so the next message to the group's job waits for one.
    await h.jobs.start({ owner: "space", createdBy: SAM, message: say("Busy work."), title: "Other" });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(2));
    const second = await receive({ id: 3, n: 2 });
    await vi.waitFor(() => expect(h.jobs.get(first.jobId).status).toBe("queued"));

    await h.jobs.stop(first.jobId);
    await h.svc.idle();
    expect(h.svc.store.run(second.runId)).toMatchObject({
      status: "stopped",
      reason: "The job was stopped before this run's message reached it.",
    });

    h.harness.sessions[1]?.reply("Busy work done.");
    await flush();
    const third = await receive({ id: 3, n: 3 });
    expect(third.jobId).toBe(first.jobId);
    await finishTurns();
    expect(h.svc.store.run(third.runId)?.status).toBe("succeeded");
    // The dropped message never reached the job.
    const texts = h.harness.sessions[0]?.sent.map((m) => m.message.text) ?? [];
    expect(texts.some((t) => t.includes(second.runId))).toBe(false);
  });

  it("ends a run whose job is deleted, and its timer never stops anyone's turn later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h = setup({ jobSlots: 1 });
    h.write("g.toml", GROUPED());
    h.svc.sync();
    const first = await receive({ id: 4, n: 1 });
    await finishTurns();
    await h.jobs.start({ owner: "space", createdBy: SAM, message: say("Busy work."), title: "Other" });
    await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(2));
    const second = await receive({ id: 4, n: 2 });
    await vi.waitFor(() => expect(h.jobs.get(first.jobId).status).toBe("queued"));

    await h.jobs.delete(first.jobId);
    await h.svc.idle();
    expect(h.svc.store.run(second.runId)).toMatchObject({ status: "failed" });
    expect(h.svc.store.run(second.runId)?.reason).toMatch(/deleted/);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(h.harness.sessions[1]?.stopped).toBe(0);
  });

  it("doesn't continue a group's job started under other settings, or one whose harness won't start", async () => {
    h = setup();
    h.write("g.toml", GROUPED('workdir = "/work/a"'));
    h.svc.sync();
    const first = await receive({ id: 8, n: 1 });
    await finishTurns();
    h.write("g.toml", GROUPED('workdir = "/work/b"'));
    h.svc.sync();
    const second = await receive({ id: 8, n: 2 });
    await finishTurns();
    expect(second.jobId).not.toBe(first.jobId);
    expect(h.jobs.get(second.jobId).workdir).toBe("/work/b");
    const third = await receive({ id: 8, n: 3 });
    await finishTurns();
    expect(third.jobId).toBe(second.jobId);

    // The job's process is gone and its harness fails to start: the call gets a new job, which the group keeps.
    await h.jobs.closeAll();
    h.harness.failNextStart = new Error("The harness isn't installed.");
    const fourth = await call({ id: 8, n: 4 });
    await vi.waitFor(() => expect(h.svc.store.run(fourth.runId)?.job_id).not.toBe(second.jobId));
    await finishTurns();
    expect(h.svc.store.run(fourth.runId)).toMatchObject({ status: "succeeded" });
    const fifth = await receive({ id: 8, n: 5 });
    await finishTurns();
    expect(fifth.jobId).toBe(h.svc.store.run(fourth.runId)?.job_id);
  });
});

describe("runs that continue a named job", () => {
  it("wait for a person's turn, and still run when the person stops it", async () => {
    h = setup();
    h.write("a.toml", JOB());
    h.svc.sync();
    const first = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.waitFor(() => expect(h.svc.store.run(first.runId)?.job_id).toMatch(/^job_/));
    const jobId = h.svc.store.run(first.runId)?.job_id as string;
    await vi.waitFor(() => expect(h.harness.last.sent).toHaveLength(1));
    h.harness.last.reply("Done.");
    await h.svc.idle();

    h.write(
      "b.toml",
      JOB()
        .replace('name = "Weekly report"', 'name = "Follow up"')
        .replace(
          'instruction = "Build the report."',
          `job_id = "${jobId}"\ninstruction = "Check the totals."`,
        ),
    );
    h.svc.sync();
    const follow = h.svc.list().find((a) => a.name === "Follow up");
    if (!follow) throw new Error("no follow-up");
    const session = h.harness.last;
    await h.jobs.send(jobId, say("What changed?"), SAM);
    await vi.waitFor(() => expect(session.sent).toHaveLength(2));
    const run = await h.svc.requestRun(follow.id, { trigger: "manual" });
    await flush();
    expect(session.sent).toHaveLength(2);

    // Before, the run's message was queued behind this turn, dropped by the stop, and the run never ended.
    await h.jobs.stop(jobId);
    await vi.waitFor(() => expect(session.sent).toHaveLength(3));
    expect(session.sent[2]?.message.text).toContain("Check the totals.");
    session.reply("Checked.");
    await h.svc.idle();
    expect(h.svc.store.run(run.runId)).toMatchObject({ status: "succeeded", job_id: jobId });
    const next = await h.svc.requestRun(follow.id, { trigger: "manual" });
    expect(next.status).toBe("running");
  });
});

it("retries a job whose harness could not execute during startup", async () => {
  const boot = { startedAt: Date.parse("2026-06-01T12:00:00Z"), ready: true };
  h = setup({ startup: () => boot, startupGraceSeconds: () => 0 });
  h.write("a.toml", JOB());
  h.svc.sync();
  h.harness.failNextStart = new ApiError("unavailable", "The harness is not ready");
  const r = await h.svc.requestRun(only().id, { trigger: "manual" });
  await h.svc.idle();
  expect(h.svc.store.run(r.runId)?.status).toBe("queued");
  h.clock.advance(15_000);
  h.svc.tick();
  await vi.waitFor(() => expect(h.harness.sessions).toHaveLength(1));
  h.harness.last.reply("ready now");
  await h.svc.idle();
  expect(h.svc.store.run(r.runId)).toMatchObject({ status: "succeeded", reason: "Retried after startup" });
  expect(h.notices).toEqual([]);
});
