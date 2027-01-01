import type { Job, SystemNote } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import type { NotificationCandidate } from "../notifications/service.js";
import type { DirectorSettings } from "./store.js";
import { DirectorWaker, GATHER_MS, MIN_GAP_MS, type RemoteWake, remoteWake } from "./waker.js";

const PERSON = "usr_avery";
const DSPACE = "spc_director";
const DJOB = "job_director";
const WORK = "spc_work";

function settings(over: Partial<DirectorSettings> = {}): DirectorSettings {
  return {
    personId: PERSON,
    spaceId: DSPACE,
    jobId: DJOB,
    enabled: true,
    pausedReason: null,
    harness: "pi",
    model: null,
    modelOptions: {},
    permissionMode: null,
    budgetUsdMonth: null,
    heartbeatMinutes: 60,
    publicReadsRevision: 0,
    agentPreferences: [],
    delegateJobDecisions: false,
    publicReads: [],
    answerAfterMinutes: 10,
    budgetWarnedPeriod: null,
    setUpAt: "2026-12-01T00:00:00.000Z",
    name: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function job(id: string, over: Partial<Job> = {}): Job {
  return {
    id,
    spaceId: WORK,
    title: `Job ${id}`,
    ownerId: PERSON,
    status: "running",
    harness: "pi",
    ...over,
  } as Job;
}

function setup(
  opts: {
    settings?: DirectorSettings | undefined;
    jobs?: Job[];
    live?: boolean;
    remoteWork?: () => Promise<boolean>;
    remote?: boolean;
    relay?: (spaceId: string, wake: RemoteWake) => Promise<boolean>;
    booting?: boolean;
    auto?: Promise<boolean>;
    serviceFailed?: (spaceId: string, serviceId: string) => boolean;
    requestOpen?: (spaceId: string, jobId: string, requestId: string) => boolean;
  } = {},
) {
  const held = { value: false };
  const resolved = new Set<string>();
  let now = Date.parse("2026-12-11T10:00:00.000Z");
  let observer: ((c: NotificationCandidate) => void) | undefined;
  let tap: ((topic: string, raw: unknown) => void) | undefined;
  const state = { settings: "settings" in opts ? opts.settings : settings(), live: opts.live ?? false };
  const jobs = new Map((opts.jobs ?? []).map((j) => [j.id, j]));
  const delivered: { spaceId: string; jobId: string; note: SystemNote }[] = [];
  const waker = new DirectorWaker({
    hub: {
      tap: (fn) => {
        tap = fn as typeof tap;
        return () => {};
      },
    },
    notifications: {
      observe: (fn) => {
        observer = fn;
        return () => {};
      },
    },
    director: {
      active: (personId) =>
        personId === PERSON && state.settings?.enabled && !state.settings.pausedReason
          ? state.settings
          : undefined,
      enabledPeople: () => (state.settings?.enabled ? [PERSON] : []),
    },
    ...(opts.relay ? { relay: opts.relay, remoteSettings: () => state.settings } : {}),
    ownsDirectorSpace: () => !opts.remote,
    job: (_spaceId, id) => jobs.get(id),
    serviceFailed: opts.serviceFailed ?? (() => true),
    requestOpen: opts.requestOpen ?? ((_spaceId, _id, requestId) => !resolved.has(requestId)),
    autoAllowing: () => opts.auto,
    deliver: (spaceId, jobId, note) => delivered.push({ spaceId, jobId, note }),
    liveWork: () => state.live,
    ...(opts.remoteWork ? { remoteWork: opts.remoteWork } : {}),
    lastMessage: (_spaceId, id) => (id === "job_started" ? "The report is in /work/report.md." : null),
    personMessageWaiting: () => held.value,
    spaceName: (id) => (id === WORK ? "Website" : undefined),
    clock: () => now,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  waker.listen();
  if (!opts.booting) waker.start();
  return {
    waker,
    delivered,
    state,
    held,
    resolved,
    advance(ms: number) {
      now += ms;
      waker.tick();
    },
    notify(c: Partial<NotificationCandidate> = {}) {
      observer?.({
        personId: PERSON,
        kind: "automation.failed",
        group: "automation_failed",
        priority: "important",
        spaceId: WORK,
        title: "An automation failed",
        source: { kind: "automation", id: "aut_1" },
        ...c,
      });
    },
    event(jobId: string, kind: string, data: Record<string, unknown>) {
      tap?.(`job:${jobId}`, {
        kind,
        spaceId: jobs.get(jobId)?.spaceId ?? WORK,
        jobId,
        seq: 1,
        at: "",
        id: "evt",
        data,
      });
    },
    status(id: string, status: Job["status"]) {
      tap?.(`space:${WORK}:jobs`, { type: "job.updated", job: { id, status, title: `Job ${id}` } });
    },
  };
}

describe("DirectorWaker", () => {
  const delegated = job("job_release", {
    title: "Release checks",
    origin: { kind: "director", directorJobId: DJOB },
  });

  it("relays blocked jobs and important notices across nodes without forwarding job text", async () => {
    const home = setup();
    const sent: RemoteWake[] = [];
    const worker = setup({
      jobs: [delegated],
      remote: true,
      relay: async (spaceId, wake) => {
        expect(spaceId).toBe(DSPACE);
        sent.push(wake);
        return home.waker.receive(remoteWake.parse(wake));
      },
    });
    worker.event(delegated.id, "approval.requested", { approvalId: "apr_one", title: "untrusted text" });
    worker.event(delegated.id, "question.asked", { questionId: "q_two" });
    worker.event(delegated.id, "elicitation.requested", { elicitationId: "el_three" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain("untrusted text");
    expect(worker.delivered).toHaveLength(0);
    expect(home.delivered).toHaveLength(1);
    const note = home.delivered[0]?.note.agentText;
    for (const id of ["apr_one", "q_two", "el_three", delegated.id, WORK]) expect(note).toContain(id);
    expect(note).toContain("requestId q_two, answer and reason");
    home.waker.receive(remoteWake.parse(sent[0]));
    worker.notify();
    worker.notify({ kind: "system.health" });
    worker.advance(MIN_GAP_MS);
    await new Promise((resolve) => setImmediate(resolve));
    expect(home.delivered).toHaveLength(2);
    expect(home.delivered[1]?.note.agentText).toContain("automation.failed");
    expect(home.delivered[1]?.note.agentText).not.toContain("system.health");
  });

  it("rechecks requests after a lost acknowledgement without notifying twice", async () => {
    const home = setup();
    let attempts = 0;
    const worker = setup({
      remote: true,
      jobs: [delegated],
      relay: async (_, wake) => {
        const ack = home.waker.receive(wake);
        if (++attempts === 1) throw new Error("link closed");
        return ack;
      },
    });
    worker.event(delegated.id, "approval.requested", { approvalId: "apr_once" });
    await new Promise((resolve) => setImmediate(resolve));
    worker.advance(5000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(attempts).toBe(2);
    expect(home.delivered).toHaveLength(1);
    expect(worker.waker.waiting(PERSON)).toBe(0);
  });

  it("retries a busy Director, drops resolved requests and never wakes a replacement conversation", async () => {
    const home = setup();
    home.held.value = true;
    const worker = setup({
      remote: true,
      jobs: [delegated],
      relay: async (_, wake) => home.waker.receive(wake),
    });
    for (const id of ["open", "resolved"])
      worker.event(delegated.id, "approval.requested", { approvalId: id });
    await new Promise((resolve) => setImmediate(resolve));
    expect(home.delivered).toHaveLength(0);
    worker.resolved.add("resolved");
    home.held.value = false;
    worker.advance(5000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(home.delivered[0]?.note.agentText).toContain("open");
    expect(home.delivered[0]?.note.agentText).not.toContain("resolved");
    home.state.settings = settings({ jobId: "job_new" });
    worker.event(delegated.id, "approval.requested", { approvalId: "new" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(home.delivered).toHaveLength(1);
  });

  it("wakes only the original Director and keeps worker-supplied text out of the wake instruction", async () => {
    const t = setup({ jobs: [delegated] });
    const event = (directorJobId: string) =>
      t.event(delegated.id, "request.pending", {
        requestId: "req_a",
        request: { kind: "worker_need", directorJobId, need: { reason: "untrusted text" } },
      });
    event("job_old");
    await Promise.resolve();
    expect(t.delivered).toHaveLength(0);
    event(DJOB);
    await Promise.resolve();
    expect(t.delivered[0]?.note.agentText).toContain("requests_decideHelp");
    expect(t.delivered[0]?.note.agentText).not.toContain("untrusted text");
  });
  it("delivers requests after publication without advancing time, including during the cooldown", async () => {
    const t = setup({ jobs: [delegated] });
    t.notify();
    t.advance(GATHER_MS);
    t.event(delegated.id, "approval.requested", { approvalId: "a1", title: "Run tests" });
    expect(t.delivered).toHaveLength(1);
    await Promise.resolve();
    expect(t.delivered[1]?.note.agentText).toContain("requestId a1");
    t.event(delegated.id, "question.asked", { questionId: "q1", text: "Which branch?" });
    t.event(delegated.id, "elicitation.requested", { elicitationId: "e1", title: "Sign in", mode: "url" });
    await Promise.resolve();
    expect(t.delivered).toHaveLength(3);
    expect(t.delivered[2]?.note.agentText).toContain("Which branch?");
    expect(t.delivered[2]?.note.agentText).toContain("Only your person");
    t.advance(MIN_GAP_MS);
    expect(t.delivered).toHaveLength(3);
  });

  it("lets a blocker through while a personal approval waits for its deadline", () => {
    const t = setup({ settings: settings({ answerAfterMinutes: 10 }) });
    t.notify({
      kind: "job.needs_approval",
      source: { kind: "job", id: "job_mine" },
      request: { kind: "approval", jobId: "job_mine", requestId: "apr_later", summary: "Build", options: [] },
    });
    t.notify({ kind: "automation.blocked", title: "Publish blocked" });
    t.advance(GATHER_MS);
    expect(t.delivered[0]?.note.agentText).toContain("Publish blocked");
    expect(t.delivered[0]?.note.agentText).not.toContain("apr_later");
    t.advance(10 * 60_000 - GATHER_MS);
    expect(t.delivered[1]?.note.agentText).toContain("apr_later");
  });

  it("preserves delayed approvals when a disruption arrives in a full queue", async () => {
    const t = setup({ jobs: [delegated], settings: settings({ answerAfterMinutes: 10 }) });
    for (let i = 0; i < 40; i++)
      t.notify({
        kind: "job.needs_approval",
        priority: "urgent",
        title: "Approve build",
        source: { kind: "job", id: "job_mine" },
        request: {
          kind: "approval",
          jobId: "job_mine",
          requestId: `apr_${i}`,
          summary: "Run build",
          options: [],
        },
      });
    t.event(delegated.id, "turn.ended", { outcome: "failed", error: { message: "Build interrupted" } });
    await Promise.resolve();
    expect(t.delivered[0]?.note.agentText).toContain("Build interrupted");
    expect(t.delivered[0]?.note.agentText).not.toContain("apr_");
    t.advance(10 * 60_000);
    expect(t.delivered[1]?.note.agentText.match(/apr_\d+/g)).toHaveLength(40);
  });

  it("keeps every approval id in a burst exceeding one note across spaces", async () => {
    const other = { ...delegated, id: "job_other", spaceId: "spc_other" };
    const t = setup({ jobs: [delegated, other] });
    for (let i = 0; i < 46; i++)
      t.event(i % 2 ? other.id : delegated.id, "approval.requested", { approvalId: `approval_${i}` });
    await Promise.resolve();
    expect(t.delivered).toHaveLength(2);
    const text = t.delivered.map((d) => d.note.agentText).join("\n");
    expect(text.match(/requestId approval_\d+/g)).toEqual(
      Array.from({ length: 46 }, (_, i) => `requestId approval_${i}`),
    );
    expect(text).toContain("space spc_other, jobId job_other");
    expect(t.waker.waiting(PERSON)).toBe(0);
  });

  it("a space that cannot recheck a request does not hold up another space", async () => {
    const other = { ...delegated, id: "job_other", spaceId: "spc_other" };
    let opening = true;
    const t = setup({
      jobs: [delegated, other],
      requestOpen: (spaceId) => {
        if (opening && spaceId === WORK) throw new Error("Space is reopening");
        return true;
      },
    });
    t.event(delegated.id, "approval.requested", { approvalId: "first" });
    t.event(other.id, "approval.requested", { approvalId: "second" });
    await Promise.resolve();
    expect(t.delivered[0]?.note.agentText).toContain("requestId second");
    expect(t.delivered[0]?.note.agentText).not.toContain("requestId first");
    opening = false;
    t.advance(5000);
    expect(t.delivered).toHaveLength(2);
    expect(t.delivered[1]?.note.agentText).toContain("requestId first");
    expect(t.delivered[1]?.note.agentText).not.toContain("requestId second");
  });

  it("keeps requests behind a person's message and drops answered or automatically allowed requests", async () => {
    const t = setup({ jobs: [delegated] });
    t.held.value = true;
    for (const approvalId of ["old", "open"]) t.event(delegated.id, "approval.requested", { approvalId });
    await Promise.resolve();
    expect(t.delivered).toHaveLength(0);
    t.resolved.add("old");
    t.held.value = false;
    t.event(DJOB, "turn.started", {});
    await Promise.resolve();
    expect(t.delivered[0]?.note.agentText).toContain("requestId open");
    expect(t.delivered[0]?.note.agentText).not.toContain("requestId old");
    const auto = setup({ jobs: [delegated], auto: Promise.resolve(true) });
    auto.event(delegated.id, "approval.requested", { approvalId: "a1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(auto.delivered).toHaveLength(0);
  });

  it("captures recovery before startup, folds the matching status and reports a later failed resume", async () => {
    const t = setup({ jobs: [delegated], booting: true });
    t.event(delegated.id, "turn.ended", { outcome: "interrupted" });
    t.event(delegated.id, "notice", {
      code: "turn_interrupted",
      text: "It continues by itself once the space is back.",
    });
    t.status(delegated.id, "interrupted");
    await Promise.resolve();
    expect(t.delivered).toHaveLength(0);
    t.waker.start();
    await Promise.resolve();
    expect(t.delivered).toHaveLength(1);
    expect(t.delivered[0]?.note.summary).toBe("Release checks was interrupted by a restart in Website");
    expect(t.delivered[0]?.note.agentText).toContain("continues by itself");
    t.event(delegated.id, "notice", { code: "resume_failed", text: "Space did not come back" });
    await Promise.resolve();
    expect(t.delivered[1]?.note.agentText).toContain("Space did not come back");
    t.advance(MIN_GAP_MS);
    expect(t.delivered).toHaveLength(2);
  });

  it("reports lost queued work and sudden stops without waiting for a heartbeat", async () => {
    const t = setup({ jobs: [delegated] });
    t.event(delegated.id, "job.status", { status: "idle", reason: "restarted" });
    await Promise.resolve();
    expect(t.delivered[0]?.note.summary).toContain("lost its queued turn");
    t.event(delegated.id, "turn.ended", { outcome: "stopped" });
    await Promise.resolve();
    expect(t.delivered[1]?.note.agentText).toContain("Respect deliberate stops");
    t.event(delegated.id, "turn.ended", { outcome: "failed", error: { message: "Harness crashed" } });
    await Promise.resolve();
    expect(t.delivered[2]?.note.agentText).toContain("Harness crashed");
  });

  it("keeps administrative, security and routine notices out of Director context", () => {
    const t = setup();
    for (const kind of [
      "system.health",
      "system.backups",
      "system.update",
      "security.account",
      "automation.finished",
    ]) {
      t.notify({ kind, priority: "urgent", title: "Private administrative details" });
    }
    t.notify({ kind: "custom:daily", priority: "info" });
    expect(t.waker.waiting(PERSON)).toBe(0);
    t.notify({ kind: "job.account", group: "system", title: "Sign in required" });
    t.notify({ kind: "custom:deadline", priority: "important", title: "Review due" });
    t.notify({ kind: "integration.failing", title: "Connection lost" });
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(1);
    const text = t.delivered[0]?.note.agentText;
    expect(text).toContain("Sign in required");
    expect(text).toContain("Review due");
    expect(text).toContain("Connection lost");
    expect(text).not.toContain("Private administrative details");
  });

  it("drops recovered services and keeps the latest failure per space without repeating identical notices", () => {
    const t = setup({ serviceFailed: (space) => space === WORK });
    const failure = {
      kind: "service.failed",
      title: "Worker stopped",
      source: { kind: "system" as const, id: "svc_worker" },
    };
    t.notify({ ...failure, body: "First crash" });
    t.notify({ ...failure, body: "Still down" });
    t.notify({ ...failure, spaceId: "spc_other", body: "Recovered" });
    t.notify();
    t.notify();
    expect(t.waker.waiting(PERSON)).toBe(3);
    t.advance(GATHER_MS);
    const text = t.delivered[0]?.note.agentText;
    expect(text).toContain("Still down");
    expect(text).not.toMatch(/First crash|Recovered/);
    expect(text?.match(/An automation failed/g)).toHaveLength(1);
  });

  it("does not wake for a service that has already recovered", () => {
    const t = setup({ serviceFailed: () => false });
    t.notify({ kind: "service.failed", source: { kind: "system", id: "svc_worker" } });
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(0);
    expect(t.waker.waiting(PERSON)).toBe(0);
  });

  it("gathers notifications for 30 seconds and sends them as one note", () => {
    const t = setup();
    t.notify();
    t.notify({ title: "A job failed", kind: "job.failed", source: { kind: "job", id: "job_other" } });
    t.advance(GATHER_MS - 1000);
    expect(t.delivered).toHaveLength(0);
    t.advance(1000);
    expect(t.delivered).toHaveLength(1);
    const { note, jobId, spaceId } = t.delivered[0] as (typeof t.delivered)[number];
    expect({ jobId, spaceId }).toEqual({ jobId: DJOB, spaceId: DSPACE });
    expect(note.kind).toBe("director.events");
    expect(note.summary).toBe("An automation failed in Website · A job failed in Website");
    expect(note.agentText).toContain("An automation failed in Website (spc_work)");
  });

  it("leads with a failed job without promoting command output or messages into the headline", () => {
    const t = setup({
      jobs: [
        job("job_started", { title: "Release checks", origin: { kind: "director", directorJobId: DJOB } }),
      ],
    });
    t.notify({ title: "Build ready", priority: "info" });
    t.notify({ title: "Report ready", priority: "info" });
    t.event("job_started", "turn.ended", { outcome: "failed", error: { message: "private log" } });
    t.advance(GATHER_MS);
    expect(t.delivered[0]?.note.summary).toBe(
      "Release checks failed in Website · Build ready in Website · +1 more",
    );
    expect(t.delivered[0]?.note.agentText).toContain("private log");
  });

  it("sends at most one note a minute", () => {
    const t = setup();
    t.notify();
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(1);
    t.notify();
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(1);
    t.advance(MIN_GAP_MS - GATHER_MS);
    expect(t.delivered).toHaveLength(2);
  });

  it("leaves out Director's own kinds, its own space and job, and jobs it started", () => {
    const started = job("job_started", { origin: { kind: "director", directorJobId: DJOB } });
    const child = job("job_child", { parentJobId: "job_started" });
    const t = setup({ jobs: [started, child] });
    t.notify({ kind: "director.budget" });
    t.notify({ kind: "service.update_requested" });
    t.notify({ spaceId: DSPACE, kind: "job.question" });
    t.notify({ kind: "job.failed", source: { kind: "job", id: "job_child" } });
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(0);
    expect(t.waker.waiting(PERSON)).toBe(0);
  });

  it("reports what happens to jobs it started, once per status", async () => {
    const started = job("job_started", { origin: { kind: "director", directorJobId: DJOB } });
    const mine = job("job_mine");
    const t = setup({ jobs: [started, mine] });
    t.status("job_started", "running");
    t.status("job_started", "paused_usage_limit");
    t.status("job_started", "paused_usage_limit");
    t.status("job_mine", "failed");
    await Promise.resolve();
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(1);
    const text = t.delivered[0]?.note.agentText ?? "";
    expect(text.match(/"Job job_started" paused at a usage limit/g)).toHaveLength(1);
    expect(text).not.toContain("job_mine");
  });

  it("tells what a job it started asks, with how to answer", () => {
    const started = job("job_started", { origin: { kind: "director", directorJobId: DJOB } });
    const sub = job("job_sub", {
      parentJobId: "job_started",
      origin: { kind: "harness_subagent" } as Job["origin"],
    });
    const t = setup({ jobs: [started, sub, job("job_mine")] });
    t.event("job_started", "question.asked", {
      questionId: "q_1",
      text: "Which branch should I use?",
      choices: ["main", "release"],
      allowFreeText: true,
    });
    t.event("job_sub", "approval.requested", {
      approvalId: "a_1",
      title: "Run a command",
      detail: "",
      command: "pnpm test",
      options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
    });
    t.event("job_mine", "question.asked", {
      questionId: "q_2",
      text: "Not for Director",
      allowFreeText: true,
    });
    t.advance(GATHER_MS);
    const text = t.delivered[0]?.note.agentText ?? "";
    expect(t.delivered[0]?.note.summary).toBe(
      "Job job_started asked a question in Website · Job job_sub requested approval in Website",
    );
    expect(text).toContain('"""Which branch should I use?"""');
    expect(text).toContain('Options: "main", "release"');
    expect(text).toContain("jobId job_started, requestId q_1, answer");
    expect(text).toContain("command: pnpm test");
    expect(text).toContain('allow ("Allow once")');
    expect(text).toContain("jobId job_sub, requestId a_1, optionId");
    expect(text).not.toContain("Not for Director");
  });

  it.each([true, false])(
    "with a rule enabled, only an unresolved delegated read needs the person: %s",
    (delegatedRead) => {
      const started = job("job_started", { origin: { kind: "director", directorJobId: DJOB } });
      const t = setup({
        jobs: [started],
        settings: settings({ publicReads: [{ spaceId: WORK, origin: "https://docs.example.org" }] }),
      });
      t.event(started.id, "approval.requested", {
        approvalId: "approval",
        title: delegatedRead ? "Read docs" : "Read a project file",
        ...(delegatedRead ? { delegatedRead: true } : {}),
        options: [{ id: "once", kind: "allow_once", label: "Allow once" }],
      });
      t.advance(GATHER_MS);
      const text = t.delivered[0]?.note.agentText ?? "";
      expect(text).toContain(delegatedRead ? "Only your person" : "Answer with jobs_respond");
      expect(text.includes("jobs_respond")).toBe(!delegatedRead);
    },
  );

  it("leaves a request only its person can answer to them", () => {
    const started = job("job_started", { origin: { kind: "director", directorJobId: DJOB } });
    const t = setup({ jobs: [started] });
    t.event("job_started", "approval.requested", {
      approvalId: "a_1",
      title: "Sign in",
      detail: "",
      options: [],
      forPerson: { type: "person", id: PERSON },
    });
    t.advance(GATHER_MS);
    const text = t.delivered[0]?.note.agentText ?? "";
    expect(text).toContain("Only your person can answer this one");
    expect(text).not.toContain("Answer with jobs_respond");
  });

  it("tells a turn's end with the job's last message, once with its status", () => {
    const started = job("job_started", { origin: { kind: "director", directorJobId: DJOB } });
    const sub = job("job_sub", { parentJobId: "job_started" });
    const t = setup({ jobs: [started, sub] });
    t.status("job_started", "running");
    t.event("job_started", "turn.ended", { outcome: "failed", error: { message: "The model refused" } });
    t.status("job_started", "failed");
    t.event("job_sub", "turn.ended", { outcome: "done" });
    t.advance(GATHER_MS);
    const text = t.delivered[0]?.note.agentText ?? "";
    expect(text.match(/"Job job_started" failed/g)).toHaveLength(1);
    expect(text).toContain("Error: The model refused");
    expect(text).toContain('"""The report is in /work/report.md."""');
    expect(text).not.toContain("job_sub");
  });

  it("delivers nothing while Director is paused, and drops what gathered", () => {
    const t = setup();
    t.notify();
    t.state.settings = settings({ pausedReason: "budget" });
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(0);
    t.state.settings = settings();
    t.advance(MIN_GAP_MS);
    expect(t.delivered).toHaveLength(0);
  });

  it("holds the note while the person's own message waits, folding in what arrives", () => {
    const t = setup();
    t.notify();
    t.held.value = true;
    t.advance(GATHER_MS);
    t.notify({ title: "A service stopped" });
    t.advance(MIN_GAP_MS);
    expect(t.delivered).toHaveLength(0);
    t.held.value = false;
    t.advance(5_000);
    expect(t.delivered).toHaveLength(1);
    expect(t.delivered[0]?.note.summary).toBe(
      "A service stopped in Website · An automation failed in Website",
    );
  });

  it("ignores people without an active Director", () => {
    const t = setup({ settings: undefined });
    t.notify();
    t.advance(GATHER_MS);
    expect(t.waker.waiting(PERSON)).toBe(0);
    expect(t.delivered).toHaveLength(0);
  });

  it("sends a heartbeat only while work it started is still going", () => {
    const t = setup({ settings: settings({ heartbeatMinutes: 15 }) });
    t.advance(5_000);
    t.advance(15 * 60_000);
    expect(t.delivered).toHaveLength(0);
    t.state.live = true;
    t.advance(15 * 60_000);
    expect(t.delivered.map((d) => d.note.kind)).toEqual(["director.heartbeat"]);
  });

  it("checks remote work before waking and rechecks the conversation after a reply", async () => {
    let active = false;
    const t = setup({ settings: settings({ heartbeatMinutes: 15 }), remoteWork: async () => active });
    t.advance(5000);
    t.advance(15 * 60_000);
    await Promise.resolve();
    expect(t.delivered).toHaveLength(0);
    active = true;
    t.advance(15 * 60_000);
    await Promise.resolve();
    expect(t.delivered).toHaveLength(1);
    t.advance(15 * 60_000);
    t.state.settings = settings({ pausedReason: "budget" });
    await Promise.resolve();
    expect(t.delivered).toHaveLength(1);
  });

  it("leaves heartbeats to the node that owns the Director job", () => {
    const t = setup({ settings: settings({ heartbeatMinutes: 15 }), live: true, remote: true });
    t.advance(5_000);
    t.advance(15 * 60_000);
    expect(t.delivered).toHaveLength(0);
  });

  it("sends no heartbeat when it is off", () => {
    const t = setup({ settings: settings({ heartbeatMinutes: null }), live: true });
    t.advance(5_000);
    t.advance(24 * 60 * 60_000);
    expect(t.delivered).toHaveLength(0);
  });

  it("defers a heartbeat behind a waiting person message instead of skipping a full cycle", () => {
    const t = setup({ settings: settings({ heartbeatMinutes: 15 }), live: true });
    t.advance(5_000);
    t.held.value = true;
    t.advance(15 * 60_000);
    expect(t.delivered).toHaveLength(0);
    t.held.value = false;
    t.advance(5_000);
    expect(t.delivered.map((d) => d.note.kind)).toEqual(["director.heartbeat"]);
  });

  it("prompts Director to answer a member job question after the configured wait", () => {
    const mine = job("job_mine", { status: "waiting" });
    const t = setup({ settings: settings({ answerAfterMinutes: 1 }), jobs: [mine] });
    t.notify({
      spaceId: WORK,
      kind: "job.question",
      priority: "urgent",
      title: "A job has a question",
      source: { kind: "job", id: mine.id },
      request: { kind: "question", jobId: mine.id, requestId: "apr_format", summary: null, options: [] },
    });
    t.advance(55_000);
    expect(t.delivered).toHaveLength(0);
    t.advance(5_000);
    const note = t.delivered[0]?.note.agentText;
    for (const part of ["apr_format", mine.id, WORK, "jobs_get", "jobs_respond", "answer and reason"])
      expect(note).toContain(part);
  });

  it("holds a person's own job request until answerAfterMinutes elapses, and drops it if answered sooner", async () => {
    const mine = job("job_mine", { status: "waiting" });
    const t = setup({ settings: settings({ answerAfterMinutes: 10 }), jobs: [mine] });
    t.notify({
      kind: "job.needs_approval",
      priority: "urgent",
      title: "A job needs your approval",
      source: { kind: "job", id: mine.id },
      request: { kind: "approval", jobId: mine.id, requestId: "apr_wait", summary: "Run build", options: [] },
    });
    await Promise.resolve();
    expect(t.delivered).toHaveLength(0);
    t.advance(9 * 60_000);
    expect(t.delivered).toHaveLength(0);
    t.advance(60_000);
    expect(t.delivered).toHaveLength(1);
    expect(t.delivered[0]?.note.agentText).toContain("apr_wait");

    // If the person answers before the wait expires, Director is never woken.
    t.notify({
      kind: "job.needs_approval",
      priority: "urgent",
      title: "A job needs your approval",
      source: { kind: "job", id: mine.id },
      request: { kind: "approval", jobId: mine.id, requestId: "apr_done", summary: "Run test", options: [] },
    });
    t.resolved.add("apr_done");
    t.advance(10 * 60_000);
    expect(t.delivered).toHaveLength(1);
  });
});
