import {
  ApiError,
  type DirectorStatus,
  type Job,
  type JobEventData,
  type JobEventKind,
  jobTools,
  type PersonRef,
  type Principal,
  TOOLS,
} from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { composeDirector } from "../compose/director.js";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { JobEventStore } from "../jobs/event-store.js";
import { JobService } from "../jobs/job-service.js";
import { registerJobTools } from "../jobs/tools.js";
import { type CallRequest, ToolRegistry } from "../registry/registry.js";
import { RequestService } from "../requests/request-service.js";
import type { SpaceRecord, SpaceStore } from "../spaces/space-store.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, type FakeSession, settle } from "../testing/fake-harness.js";
import { directorOf, FakeFacts, MemoryAudit, seedPeople, session } from "../testing/fakes.js";
import { directorModeDecision, type ModeChange, modeWithoutDelegation } from "./modes.js";
import { DirectorStore } from "./store.js";

// Permission modes of the jobs Director started (director.md section 5.2), through the real registry, broker, job
// service, request service and waker. Only the harnesses are fakes, so every Director turn can be counted.

const SAM = "usr_sam";
const WORK = "spc_work";
const DIRECTOR_SPACE = "spc_director";
const sam: PersonRef = { type: "person", id: SAM };
const OPTIONS = [
  { id: "allow-once", label: "Allow once", kind: "allow_once" as const },
  { id: "reject-once", label: "Reject", kind: "reject_once" as const },
];
const REASON = "It only edits the report it was asked for.";

const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
});

async function world(
  opts: { delegate?: boolean; alwaysAllow?: () => boolean; harness?: string; route?: boolean } = {},
) {
  const harnessId = opts.harness ?? "grok";
  const cluster = Database.openMemory("cluster");
  seedPeople(cluster, [SAM, "usr_priya"]);
  const hub = new Hub();
  const audit = new MemoryAudit();
  const director = new FakeHarness("pi");
  const worker = new FakeHarness(harnessId);
  if (harnessId === "claude-code") worker.defaultPermissionMode = "default";
  const makeSpace = (spaceId: string, harness: FakeHarness) => {
    const db = Database.openMemory("space");
    const events = new JobEventStore(db, spaceId, hub);
    const jobs = new JobService({
      spaceId,
      db,
      events,
      hub,
      settings: {
        defaultHarnessModel: () => ({ harness: harness.id, model: null }),
        permissionMode: () => undefined,
        concurrentLimit: () => 8,
        idleTimeoutMs: () => 600_000,
        ...(opts.alwaysAllow ? { alwaysAllow: opts.alwaysAllow } : {}),
      },
      adapter: (id) => (id === harness.id ? harness : undefined),
      launchFor: async (job) => ({
        spaceId,
        jobId: job.id,
        user: "m-sam",
        workdir: job.workdir,
        permissionMode: job.permissionMode,
        env: {},
        files: [],
        mcp: { url: "http://turnpanel.internal/mcp", token: "tp_job_x" },
        launcher: new HostLauncher(),
        home: "/home/m-sam",
      }),
      isSpaceAdmin: () => false,
      stopGraceMs: 50,
    });
    return { db, events, jobs };
  };
  const spaces = {
    [DIRECTOR_SPACE]: makeSpace(DIRECTOR_SPACE, director),
    [WORK]: makeSpace(WORK, worker),
  };
  const space = (id: string) => {
    const found = spaces[id as keyof typeof spaces];
    if (!found) throw new Error(`no space ${id}`);
    return found;
  };
  const records = [
    { id: DIRECTOR_SPACE, name: "Director", kind: "director", ownerPersonId: SAM, homeNodeId: "node_a" },
    { id: WORK, name: "Reports", kind: "regular", ownerPersonId: null, homeNodeId: "node_a" },
  ] as unknown as SpaceRecord[];
  const facts = new FakeFacts()
    .person(SAM, "owner")
    .person("usr_priya", "admin")
    .director(DIRECTOR_SPACE, SAM)
    .space(WORK)
    .member(SAM, WORK, "admin")
    .member("usr_priya", WORK, "admin");
  const broker = new Broker(facts);
  const registry = new ToolRegistry(broker, audit, TOOLS);
  const requests = new RequestService({ space });
  // Where the cluster router would sit: tests replace it to stand in for another node.
  const routing = { call: (req: CallRequest) => registry.call(req) };
  const parts = composeDirector({
    cluster,
    registry,
    broker,
    route: (req) => routing.call(req),
    store: {
      get: (id: string) => records.find((r) => r.id === id),
      all: () => records,
    } as unknown as SpaceStore,
    nodeId: "node_a",
    bringUp: async () => {},
    destroySpace: async () => {},
    space,
    requests,
    workspaceRole: (id) => facts.workspaceRole(id),
    hostAccess: () => true,
    organizationOn: () => true,
    personName: () => "Sam Rivera",
    installed: () => true,
    audit,
    hub,
    localSpaces: () =>
      records.map((r) => ({
        id: r.id,
        kind: r.kind,
        ownerPersonId: r.ownerPersonId ?? null,
        db: space(r.id).db,
      })),
    wakeError: (error) => {
      throw error;
    },
  });
  const told: string[] = [];
  registry.onDirectorConfirm({
    prepare: (call) => parts.modes.prepare(call),
    confirm: ({ principal, tool, spaceId, input, inputHash, summary, permission }) => {
      told.push(summary);
      return requests.open(DIRECTOR_SPACE, principal.jobId as string, {
        kind: "director_confirm",
        tool: tool.name,
        ...(spaceId ? { spaceId } : {}),
        summary,
        input,
        inputHash,
        ...(permission ? { permission } : {}),
      });
    },
  });
  registerJobTools(registry, {
    space,
    mayChangePermissionMode: () => true,
    personName: () => "Sam Rivera",
    directorMayAnswer: (call) => parts.answers.mayAnswer(call),
    directorMode: (call) => parts.modes.decide(call),
  });
  const conversation = await spaces[DIRECTOR_SPACE].jobs.start({
    owner: SAM,
    createdBy: sam,
    message: { text: "Hello", attachments: [] },
  });
  const settings = new DirectorStore(cluster);
  settings.ensure(SAM);
  settings.update(SAM, {
    enabled: true,
    spaceId: DIRECTOR_SPACE,
    jobId: conversation.id,
    delegateJobDecisions: opts.delegate ?? true,
  });
  director.last.reply("Ready");
  await settle();
  parts.waker.start();
  open.push(() => {
    parts.waker.stop();
    for (const s of Object.values(spaces)) s.db.close();
    cluster.close();
  });

  const as = (principal: Principal) => (tool: string, input: unknown, spaceId?: string) =>
    registry.call({ principal, tool, input, ...(spaceId ? { space: spaceId } : {}) });
  const principal = directorOf(SAM, DIRECTOR_SPACE, conversation.id);
  const call = as(principal);
  const person = as(session(SAM));
  const jobs = spaces[WORK].jobs;
  const turnsBefore = director.last.sent.length;
  const w = {
    registry,
    routing,
    requests,
    parts,
    audit,
    told,
    settings,
    conversation,
    principal,
    worker,
    jobs,
    spaces,
    as,
    call,
    person,
    /** A job Director started, as `jobs.start` from Director records it. */
    async start(over: { owner?: string; origin?: Job["origin"] | null; mode?: string } = {}) {
      const owner = over.owner ?? SAM;
      const job = await jobs.start({
        owner,
        createdBy: { type: "person", id: owner },
        message: { text: "Write the quarterly report", attachments: [] },
        title: "Quarterly report",
        ...(over.mode ? { permissionMode: over.mode } : {}),
        ...(over.origin === null
          ? {}
          : { origin: over.origin ?? { kind: "director" as const, directorJobId: conversation.id } }),
      });
      return { job, harness: worker.last };
    },
    setMode: (jobId: string, mode: string, reason: string | undefined = REASON) =>
      call("jobs.setPermissionMode", { jobId, mode, ...(reason ? { reason } : {}) }, WORK),
    confirm: (requestId: string, allow: boolean) =>
      person("director.confirm", { requestId, allow }) as Promise<{
        ok: true;
        error?: { code: string; message: string };
      }>,
    async delegate(on: boolean) {
      (await person("director.settings.set", { delegateJobDecisions: on })) as DirectorStatus;
      await settle();
    },
    cards: () =>
      spaces[DIRECTOR_SPACE].events
        .read(conversation.id, 0, 10_000)
        .events.filter((e) => e.kind === "request.pending"),
    of: <K extends JobEventKind>(jobId: string, kind: K) =>
      spaces[WORK].events
        .read(jobId, 0, 10_000)
        .events.filter((e) => e.kind === kind)
        .map((e) => e.data as JobEventData<K>),
    /** Director model turns since setup: what every wake costs. */
    turns: () => director.last.sent.length - turnsBefore,
    lastNote: () => director.last.sent.at(-1)?.message.text ?? "",
    /** Lets a woken Director end its turn, as a model would, so the next wake is its own turn. */
    async quiet() {
      director.last.reply("[quiet]");
      await settle();
    },
    async ask(
      harness: FakeSession,
      approvalId: string,
      over: Partial<JobEventData<"approval.requested">> = {},
    ) {
      harness.emit({
        kind: "approval.requested",
        data: {
          approvalId,
          title: "Edit report.md",
          detail: "",
          action: "edit",
          path: "/work/report.md",
          options: OPTIONS,
          ...over,
        },
      });
      await settle();
      await settle();
    },
  };
  return w;
}

type World = Awaited<ReturnType<typeof world>>;

const requestIdOf = async (pending: Promise<unknown>): Promise<string> => {
  const error = await pending.then(
    () => undefined,
    (e: { code?: string; details?: { requestId?: string } }) => e,
  );
  expect(error).toMatchObject({ code: "confirmation_pending" });
  return error?.details?.requestId as string;
};

const refused = (why: RegExp) => ({
  code: "forbidden",
  message: expect.stringMatching(why),
  details: expect.objectContaining({ reason: "director_never" }),
});

/** Answers each wake the way Director does without a mode: one turn and one `jobs.respond` per approval. */
async function answerByHand(w: World, jobId: string, requestId: string) {
  if (!w.jobs.pendingRequest(jobId, requestId)) return false;
  await w.call(
    "jobs.respond",
    { jobId, requestId, optionId: "allow-once", reason: "Routine edit within the brief." },
    WORK,
  );
  await w.quiet();
  return true;
}

describe("approvals and Director turns", () => {
  const ROUTINE = 12;
  const command = { action: "command" as const, title: "Run a check", command: "npm test", path: undefined };
  const step = (i: number) => (i % 2 ? command : {});

  async function run(w: World, after?: { at: number; do: (jobId: string) => Promise<void> }) {
    const { job, harness } = await w.start();
    let byHand = 0;
    for (let i = 1; i <= ROUTINE; i++) {
      await w.ask(harness, `apr_${i}`, step(i));
      if (after?.at === i) await after.do(job.id);
      if (await answerByHand(w, job.id, `apr_${i}`)) byHand++;
      else if (after?.at === i) await w.quiet();
    }
    return { job, harness, byHand, turns: w.turns() };
  }

  it("costs one Director turn per approval while the job asks first", async () => {
    const w = await world();
    const { byHand, turns } = await run(w);
    expect({ byHand, turns }).toEqual({ byHand: 12, turns: 12 });
  });

  it("stops waking Director for edits once it narrows in on Allow edits, without a card", async () => {
    const w = await world();
    const { job, byHand, turns } = await run(w, {
      at: 2,
      do: async (jobId) => {
        expect(w.lastNote()).toContain("It has asked for 2 approvals.");
        expect(w.lastNote()).toContain(`jobs_setPermissionMode (space ${WORK}, jobId ${jobId}`);
        expect(w.lastNote()).toContain('accept-edits ("Allow edits")');
        await w.setMode(jobId, "accept-edits");
      },
    });
    // Two turns to notice; then only the commands still ask. Every edit after the switch is allowed by the mode.
    expect({ byHand, turns }).toEqual({ byHand: 6, turns: 7 });
    expect(w.cards()).toHaveLength(0);
    expect(w.of(job.id, "approval.resolved").filter((r) => r.auto)).toHaveLength(5);
  });

  it("needs no Director turn per operation after its person allows the job to act without asking", async () => {
    const w = await world();
    const { job, byHand, turns } = await run(w, {
      at: 2,
      do: async (jobId) => {
        expect(w.lastNote()).toContain('always ("Always allow", asks your person once)');
        const requestId = await requestIdOf(w.setMode(jobId, "always"));
        expect(w.jobs.get(jobId).permissionMode).toBe("ask");
        await w.quiet();
        expect(await w.confirm(requestId, true)).toEqual({
          ok: true,
          result: { ok: true, permissionMode: "always", applies: "now" },
        });
        await settle();
      },
    });
    // Two approvals, and the note with the person's answer. The ten operations after it cost nothing.
    expect({ byHand, turns }).toEqual({ byHand: 1, turns: 3 });
    expect(w.cards()).toHaveLength(1);
    expect(w.told).toHaveLength(1);
    expect(w.of(job.id, "approval.resolved").filter((r) => r.auto)).toHaveLength(10);
  });

  it("still wakes Director for plans, questions and what only the person may answer", async () => {
    const w = await world();
    const { job, harness } = await w.start();
    await w.confirm(await requestIdOf(w.setMode(job.id, "always")), true);
    await settle();
    await w.quiet();
    const before = w.turns();

    await w.ask(harness, "apr_plan", { plan: true, title: "Approve the plan" });
    await w.quiet();
    await w.ask(harness, "apr_secret", { title: "Use your mail login", forPerson: sam });
    await w.quiet();
    harness.emit({
      kind: "question.asked",
      data: { questionId: "q_1", text: "Which quarter?", allowFreeText: true },
    });
    await settle();
    await settle();

    expect(w.turns() - before).toBe(3);
    for (const id of ["apr_plan", "apr_secret", "q_1"])
      expect(w.jobs.pendingRequest(job.id, id), id).toBeTruthy();
    await expect(
      w.call(
        "jobs.respond",
        { jobId: job.id, requestId: "apr_secret", optionId: "allow-once", reason: "x" },
        WORK,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("Director changing a job's mode", () => {
  it("records who, why and how, in the job and the audit log", async () => {
    const w = await world();
    const { job } = await w.start();
    await expect(w.setMode(job.id, "accept-edits", "")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(w.setMode(job.id, "accept-edits")).resolves.toMatchObject({ applies: "now" });
    expect(w.of(job.id, "job.permission_mode")).toEqual([
      {
        from: "ask",
        to: "accept-edits",
        label: "Allow edits",
        fromLabel: "Ask first",
        by: sam,
        byName: "Sam Rivera",
        applies: "now",
        director: { jobId: w.conversation.id, reason: REASON },
      },
    ]);
    const requestId = await requestIdOf(w.setMode(job.id, "always"));
    await w.confirm(requestId, true);
    expect(w.of(job.id, "job.permission_mode").at(-1)).toMatchObject({ confirmRequestId: requestId });
    const changes = w.audit.events.filter((e) => e.action === "job.harness_permission_changed");
    expect(changes).toMatchObject([
      { actor: { via: "director" }, details: { from: "ask", to: "accept-edits", reason: REASON } },
      {
        actor: { via: "director", job: w.conversation.id },
        details: { from: "accept-edits", to: "always", confirmRequestId: requestId },
      },
    ]);
  });

  it("shows the person one job and the exact change, pinned to what they saw", async () => {
    const w = await world();
    const { job } = await w.start();
    await requestIdOf(w.setMode(job.id, "always"));
    expect(w.cards()[0]?.data).toMatchObject({
      request: {
        kind: "director_confirm",
        tool: "jobs.setPermissionMode",
        spaceId: WORK,
        summary: 'Use Always allow for "Quarterly report"',
        input: { jobId: job.id, mode: "always", reason: REASON, from: { harness: "grok", mode: "ask" } },
        permission: {
          jobId: job.id,
          title: "Quarterly report",
          harnessLabel: "Grok Build",
          fromLabel: "Ask first",
          toLabel: "Always allow",
          unrestricted: true,
          reason: REASON,
        },
      },
    });
  });

  it("is only for the jobs this conversation started, and never for its own", async () => {
    const w = await world();
    const mine = await w.start({ origin: null });
    const older = await w.start({ origin: { kind: "director", directorJobId: "job_before_reset" } });
    const sub = await w.start({ origin: { kind: "harness_subagent", callId: "call_1" } });
    for (const { job } of [mine, older, sub])
      for (const mode of ["accept-edits", "always"])
        await expect(w.setMode(job.id, mode)).rejects.toMatchObject(refused(/only of jobs it started/));
    const theirs = await w.start({ owner: "usr_priya" });
    await expect(w.setMode(theirs.job.id, "accept-edits")).rejects.toMatchObject({ code: "forbidden" });
    await expect(w.setMode(theirs.job.id, "always")).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      w.call(
        "jobs.setPermissionMode",
        { jobId: w.conversation.id, mode: "auto", reason: REASON },
        DIRECTOR_SPACE,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(w.cards()).toHaveLength(0);
    expect(w.told).toHaveLength(0);
  });

  it("widens nothing without the person's delegation, but may always narrow", async () => {
    const w = await world({ delegate: false });
    const { job } = await w.start({ mode: "accept-edits" });
    await expect(w.setMode(job.id, "always")).rejects.toMatchObject(refused(/hasn't turned on Delegate/));
    await expect(w.setMode(job.id, "ask")).resolves.toMatchObject({ permissionMode: "ask" });
    await expect(w.setMode(job.id, "accept-edits")).rejects.toMatchObject(refused(/hasn't turned on/));
    expect(w.cards()).toHaveLength(0);
  });

  it("can't turn the delegation on, answer its own card or carry a made-up approval", async () => {
    const w = await world({ delegate: false });
    const { job } = await w.start();
    await expect(w.call("director.settings.set", { delegateJobDecisions: true })).rejects.toMatchObject({
      code: "forbidden",
    });
    await w.delegate(true);
    const requestId = await requestIdOf(w.setMode(job.id, "always"));
    await expect(w.call("director.confirm", { requestId, allow: true })).rejects.toMatchObject({
      code: "forbidden",
    });
    const key: Principal = {
      caller: "key",
      personId: SAM,
      keyId: "key_1",
      scope: "manage",
      spaces: "all",
      origin: "outside",
    };
    await expect(w.as(key)("director.confirm", { requestId, allow: true })).rejects.toMatchObject({
      code: "forbidden",
    });
    // Consent to some other call never covers a mode change made inside it.
    await expect(
      w.registry.call({
        principal: w.principal,
        tool: "jobs.setPermissionMode",
        space: WORK,
        input: { jobId: job.id, mode: "always", reason: REASON },
        confirmedBy: "req_other",
        nested: true,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(w.jobs.get(job.id).permissionMode).toBe("ask");
  });

  it("asks once: a waiting card is reused and an answer is final", async () => {
    const w = await world();
    const declined = await w.start();
    const first = await requestIdOf(w.setMode(declined.job.id, "always"));
    expect(await requestIdOf(w.setMode(declined.job.id, "always", "Please, it is slow."))).toBe(first);
    expect(w.told).toHaveLength(1);
    await w.confirm(first, false);
    for (let i = 0; i < 3; i++)
      await expect(w.setMode(declined.job.id, "always")).rejects.toMatchObject(refused(/already declined/));
    expect(w.jobs.get(declined.job.id).permissionMode).toBe("ask");

    const allowed = await w.start();
    await w.confirm(await requestIdOf(w.setMode(allowed.job.id, "always")), true);
    await w.setMode(allowed.job.id, "ask");
    await expect(w.setMode(allowed.job.id, "always")).rejects.toMatchObject(refused(/already allowed/));
    expect(w.cards()).toHaveLength(2);
    expect(w.told).toHaveLength(2);
  });

  it("leaves a mode the person chose alone, apart from narrowing it", async () => {
    const w = await world();
    const { job } = await w.start({ mode: "accept-edits" });
    await w.person("jobs.setPermissionMode", { jobId: job.id, mode: "ask" }, WORK);
    for (const mode of ["accept-edits", "always"])
      await expect(w.setMode(job.id, mode)).rejects.toMatchObject(refused(/set this job's mode themselves/));
    expect(w.cards()).toHaveLength(0);
  });

  it("drops a card whose job changed, and never applies it", async () => {
    const w = await world();
    const { job } = await w.start();
    const requestId = await requestIdOf(w.setMode(job.id, "always"));
    await w.person("jobs.setPermissionMode", { jobId: job.id, mode: "accept-edits" }, WORK);
    await expect(w.confirm(requestId, true)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("changed since Director asked"),
    });
    expect(w.jobs.get(job.id).permissionMode).toBe("accept-edits");
    await expect(w.confirm(requestId, true)).rejects.toMatchObject({ code: "not_found" });

    const archived = await w.start();
    const late = await requestIdOf(w.setMode(archived.job.id, "always"));
    await w.jobs.archive(archived.job.id, sam, false);
    await expect(w.confirm(late, true)).rejects.toMatchObject({ code: "conflict" });
    expect(w.jobs.get(archived.job.id).permissionMode).toBe("ask");
  });

  it("applies a card once however often it is allowed", async () => {
    const w = await world();
    const { job } = await w.start();
    const requestId = await requestIdOf(w.setMode(job.id, "always"));
    const results = await Promise.allSettled([w.confirm(requestId, true), w.confirm(requestId, true)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(w.of(job.id, "job.permission_mode")).toHaveLength(1);
  });

  it("never asks for a mode an admin turned off or the harness doesn't have", async () => {
    const allow = { value: false };
    const w = await world({ alwaysAllow: () => allow.value });
    const { job } = await w.start();
    await expect(w.setMode(job.id, "always")).rejects.toMatchObject(refused(/admin turned it off/));
    await expect(w.setMode(job.id, "bypassPermissions")).rejects.toMatchObject(refused(/doesn't offer/));
    await expect(w.setMode(job.id, "no-such-mode")).rejects.toMatchObject({ code: "invalid_input" });
    expect(w.cards()).toHaveLength(0);

    // Turned off between the question and the answer.
    allow.value = true;
    const requestId = await requestIdOf(w.setMode(job.id, "always"));
    allow.value = false;
    await expect(w.confirm(requestId, true)).rejects.toMatchObject({ code: "conflict" });
    expect(w.jobs.get(job.id).permissionMode).toBe("ask");
  });

  it("asks nothing about a job on a node that is away or too old to check it", async () => {
    const w = await world();
    const { job } = await w.start();
    const remote = new ApiError("unavailable", "The node is offline.");
    const normal = w.routing.call;
    w.routing.call = (req) =>
      req.tool === jobTools.jobsPermissionOptions.name ? Promise.reject(remote) : normal(req);
    await expect(w.setMode(job.id, "always")).rejects.toMatchObject({ code: "unavailable" });
    expect(w.cards()).toHaveLength(0);

    // Away only when the person answers: the card stays for when the node is back, and nothing ran.
    w.routing.call = normal;
    const requestId = await requestIdOf(w.setMode(job.id, "always"));
    w.routing.call = (req) =>
      req.tool === jobTools.jobsPermissionOptions.name ? Promise.reject(remote) : normal(req);
    await expect(w.confirm(requestId, true)).rejects.toMatchObject({ code: "unavailable" });
    expect(w.jobs.get(job.id).permissionMode).toBe("ask");
    w.routing.call = normal;
    await expect(w.confirm(requestId, true)).resolves.toMatchObject({ ok: true });
    expect(w.jobs.get(job.id).permissionMode).toBe("always");
  });

  it("leaves what only the person may decide waiting when a switch allows the rest", async () => {
    const w = await world();
    const { job, harness } = await w.start();
    await w.ask(harness, "apr_edit");
    await w.ask(harness, "apr_login", { title: "Use your mail login", forPerson: sam });
    await w.ask(harness, "apr_read", { title: "Read a page", delegatedRead: true } as never);
    await w.confirm(await requestIdOf(w.setMode(job.id, "always")), true);
    await settle();
    expect(w.of(job.id, "approval.resolved")).toMatchObject([
      { approvalId: "apr_edit", director: { reason: REASON } },
    ]);
    for (const id of ["apr_login", "apr_read"]) expect(w.jobs.pendingRequest(job.id, id), id).toBeTruthy();
  });
});

describe("taking the delegation back", () => {
  it("puts back what Director widened on it, archived jobs too, and keeps what the person allowed", async () => {
    const w = await world();
    const edits = await w.start();
    await w.setMode(edits.job.id, "accept-edits");
    const shelved = await w.start();
    await w.setMode(shelved.job.id, "accept-edits");
    shelved.harness.reply("Done");
    await settle();
    await w.jobs.archive(shelved.job.id, sam, false);
    const allowed = await w.start();
    await w.confirm(await requestIdOf(w.setMode(allowed.job.id, "always")), true);
    const waiting = await w.start();
    const card = await requestIdOf(w.setMode(waiting.job.id, "always"));

    await w.delegate(false);
    const mode = (id: string) => w.jobs.get(id).permissionMode;
    expect([edits, shelved, allowed, waiting].map((j) => mode(j.job.id))).toEqual([
      "ask",
      "ask",
      "always",
      "ask",
    ]);
    await expect(w.confirm(card, true)).rejects.toMatchObject({ code: "not_found" });
    expect(w.audit.events.filter((e) => e.details?.reason === "delegation_revoked")).toHaveLength(2);

    await w.ask(edits.harness, "apr_after");
    expect(w.jobs.pendingRequest(edits.job.id, "apr_after")).toBeTruthy();
    await expect(w.setMode(edits.job.id, "accept-edits")).rejects.toMatchObject(refused(/hasn't turned on/));
    // Delegating again gives back the choice, not the modes.
    await w.delegate(true);
    expect(mode(edits.job.id)).toBe("ask");
    await expect(w.setMode(edits.job.id, "accept-edits")).resolves.toMatchObject({ applies: "now" });
  });

  it("stops at once when Director is paused or off", async () => {
    const w = await world();
    const { job } = await w.start();
    w.settings.update(SAM, { pausedReason: "person" });
    await expect(w.setMode(job.id, "accept-edits")).rejects.toMatchObject(
      refused(/isn't the person's current/),
    );
    w.settings.update(SAM, { pausedReason: null, enabled: false });
    await expect(w.setMode(job.id, "always")).rejects.toMatchObject(refused(/isn't the person's current/));
  });
});

describe("the rules on their own", () => {
  const settings = { enabled: true, pausedReason: null, jobId: "job_d", delegateJobDecisions: true };
  const job = (harness: string, permissionMode: string) =>
    ({
      id: "job_1",
      ownerId: SAM,
      harness,
      permissionMode,
      archivedAt: null,
      origin: { kind: "director", directorJobId: "job_d" },
    }) as unknown as Job;
  const decide = (harness: string, from: string, mode: string) =>
    directorModeDecision(settings, {
      principal: directorOf(SAM, DIRECTOR_SPACE, "job_d"),
      job: job(harness, from),
      changes: [],
      mode,
    }).rule;

  it("holds every harness's Always allow for the person, and nothing else unknown gets through", async () => {
    const { HARNESS_CATALOGUE } = await import("@turnpanel/api");
    for (const h of HARNESS_CATALOGUE)
      for (const m of h.permissionModes) {
        if (m.id === h.defaultPermissionMode) continue;
        const rule = decide(h.id, h.defaultPermissionMode, m.id);
        if (m.risk === "high") expect(rule, `${h.id} ${m.id}`).toBe("ask_once");
        else expect(rule, `${h.id} ${m.id}`).not.toBe("person");
      }
    expect(decide("grok", "ask", "made-up")).toBe("person");
    expect(decide("made-up", "ask", "always")).toBe("person");
  });

  it("finds the mode from before the delegation, across several steps and never past the person's own", () => {
    const change = (from: string, over: Partial<ModeChange> = {}): ModeChange => ({
      kind: "job.permission_mode",
      from,
      director: { jobId: "job_d", reason: "x" },
      confirmRequestId: null,
      ...over,
    });
    const grok = (permissionMode: string) => ({ harness: "grok", permissionMode });
    expect(modeWithoutDelegation(grok("auto"), [change("ask"), change("accept-edits")])).toBe("ask");
    expect(
      modeWithoutDelegation(grok("always"), [change("ask", { confirmRequestId: "req_1" })]),
    ).toBeUndefined();
    expect(modeWithoutDelegation(grok("accept-edits"), [change("ask", { director: null })])).toBeUndefined();
    // Narrowed from what the person allowed: still within it.
    expect(
      modeWithoutDelegation(grok("accept-edits"), [
        change("ask", { confirmRequestId: "req_1" }),
        change("always"),
      ]),
    ).toBeUndefined();
    const switched: ModeChange = { kind: "job.harness", from: null, director: null, confirmRequestId: null };
    expect(modeWithoutDelegation(grok("accept-edits"), [change("ask"), switched])).toBeUndefined();
  });
});
