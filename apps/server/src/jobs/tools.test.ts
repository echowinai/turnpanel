import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileTools, type Principal, TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { composeHarnesses } from "../compose/harnesses.js";
import { directorMayAnswer } from "../director/answers.js";
import { SpaceFiles } from "../files/space-files.js";
import { registerFileTools } from "../files/tools.js";
import { FakeLauncher } from "../harnesses/fake-process.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FAKE_CAPABILITIES, FakeHarness, settle } from "../testing/fake-harness.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { JobEventStore } from "./event-store.js";
import { JobService, turnpanelToolName } from "./job-service.js";
import { SPACE_OWNER } from "./space-owner.js";
import { registerJobTools } from "./tools.js";

const SPACE = "spc_alpha";

function build(
  extra: {
    mayBeSearchedBy?: (spaceId: string, principal: Principal) => boolean;
    mayChangePermissionMode?: (personId: string, spaceId: string) => boolean;
    isSpaceAdmin?: (personId: string, spaceId: string) => boolean;
    personName?: (id: string) => string;
    subAgents?: Parameters<typeof registerJobTools>[1]["subAgents"];
    directorMayAnswer?: Parameters<typeof registerJobTools>[1]["directorMayAnswer"];
  } = {},
  options: {
    steering?: boolean;
    spaceId?: string;
    directorSpace?: { spaceId: string; jobs: JobService; events: JobEventStore };
  } = {},
) {
  const { spaceId = SPACE, directorSpace } = options;
  const harness = new FakeHarness("pi", { ...FAKE_CAPABILITIES, steering: options.steering ?? false });
  const db = Database.openMemory("space");
  const hub = new Hub();
  const codex = new FakeHarness("codex");
  const events = new JobEventStore(db, spaceId, hub);
  const jobs = new JobService({
    spaceId,
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "pi", model: null }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
    },
    adapter: (id) => (id === "pi" ? harness : id === "codex" ? codex : undefined),
    launchFor: async (job) => ({
      spaceId,
      jobId: job.id,
      user: "space-runner",
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp", token: "tp_job_x" },
      launcher: { start: async () => Promise.reject(new Error("unused")), writeFile: async () => {} },
      home: "/home/x",
    }),
    isSpaceAdmin: () => false,
  });
  const facts = new FakeFacts()
    .person("usr_sam", "member")
    .person("usr_priya", "member")
    .space(SPACE)
    .member("usr_sam", SPACE, "member")
    .member("usr_priya", SPACE, "member")
    .person("usr_admin", "admin")
    .member("usr_admin", SPACE, "admin");
  if (directorSpace) facts.director(directorSpace.spaceId, "usr_admin");
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit, TOOLS);
  registerJobTools(registry, {
    space: (id) => (directorSpace && id === directorSpace.spaceId ? directorSpace : { jobs, events }),
    mayChangePermissionMode: () => false,
    personName: (id) => (id === "usr_sam" ? "Sam Rivera" : "Someone"),
    automationOfRun: (_s, runId) => (runId === "run_1" ? "aut_nightly" : undefined),
    ...extra,
  });
  return { jobs, registry, harness, codex, audit, db, events, spaceId };
}

describe("jobs started by a job or run that acts as the space", () => {
  it("makes a sub-job owned by the space, credited to the job that started it", async () => {
    const { jobs, registry } = build();
    const parent = await jobs.start({
      owner: SPACE_OWNER,
      createdBy: { type: "automation", id: "aut_nightly" },
      message: { text: "Parent", attachments: [] },
    });
    const spaceJob: Principal = { caller: "job", spaces: [SPACE], jobId: parent.id, origin: "internal" };
    const child = (await registry.call({
      principal: spaceJob,
      tool: "jobs.start",
      input: { message: { text: "Child" } },
    })) as { ownerId: string; parentJobId: string; createdBy: unknown };
    expect(child).toMatchObject({
      ownerId: SPACE_OWNER,
      parentJobId: parent.id,
      createdBy: { type: "automation", id: "aut_nightly" },
    });
  });

  it("credits a program run's jobs to its automation, and refuses a permission mode change", async () => {
    const { jobs, registry } = build();
    const run: Principal = { caller: "run", spaces: [SPACE], runId: "run_1", origin: "internal" };
    const started = (await registry.call({
      principal: run,
      tool: "jobs.start",
      input: { message: { text: "From a program" } },
    })) as { id: string; ownerId: string; createdBy: unknown };
    expect(started).toMatchObject({
      ownerId: SPACE_OWNER,
      createdBy: { type: "automation", id: "aut_nightly" },
    });
    expect(jobs.get(started.id).ownerId).toBe(SPACE_OWNER);
    await expect(
      registry.call({
        principal: run,
        tool: "jobs.start",
        input: { message: { text: "x" }, permissionMode: "auto" },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("still attributes a person's jobs to the person", async () => {
    const { registry } = build();
    const job = (await registry.call({
      principal: session("usr_sam"),
      tool: "jobs.start",
      input: { message: { text: "Mine" } },
      space: SPACE,
    })) as { ownerId: string; createdBy: unknown };
    expect(job).toMatchObject({ ownerId: "usr_sam", createdBy: { type: "person", id: "usr_sam" } });
  });
});

describe("jobs.find and the past-job search setting", () => {
  it("hides past jobs from agents but not from people when the setting is off", async () => {
    const { jobs, registry } = build({ mayBeSearchedBy: (_s, p) => p.caller === "session" });
    const parent = await jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Plan the quarterly review", attachments: [] },
    });
    const ask = (principal: Principal) =>
      registry.call({
        principal,
        tool: "jobs.find",
        input: { query: "quarterly" },
        space: SPACE,
      }) as Promise<{
        items: unknown[];
      }>;
    expect((await ask(session("usr_sam"))).items.length).toBeGreaterThan(0);
    const agent: Principal = { caller: "job", spaces: [SPACE], jobId: parent.id, origin: "internal" };
    expect((await ask(agent)).items).toEqual([]);
  });
});

describe("jobs.setTitle", () => {
  const ownOf = (jobId: string): Principal => ({
    caller: "job",
    spaces: [SPACE],
    jobId,
    personId: "usr_sam",
    origin: "internal",
  });

  const setTitle = (registry: ReturnType<typeof build>["registry"], jobId: string, title: string) =>
    registry.call({
      principal: ownOf(jobId),
      tool: "jobs.setTitle",
      input: { title },
      space: SPACE,
    });

  /** A running harness_subagent child (or nested child) of a parent, sharing the parent's MCP token. */
  function insertSubagent(
    db: ReturnType<typeof build>["db"],
    opts: { id: string; parentId: string; title: string },
  ) {
    const now = new Date().toISOString();
    db.run(
      `insert into jobs (id, title, title_source, harness, model, owner_id, created_by, status, parent_job_id, origin, workdir, permission_mode, created_at, updated_at)
       values (?, ?, 'harness', 'pi', null, 'usr_sam', ?, 'running', ?, ?, '/work', 'default', ?, ?)`,
      [
        opts.id,
        opts.title,
        JSON.stringify({ type: "person", id: "usr_sam" }),
        opts.parentId,
        JSON.stringify({ kind: "harness_subagent", callId: opts.id }),
        now,
        now,
      ],
    );
  }

  it("lets a running job name itself, and refuses a person, who renames with jobs.rename", async () => {
    const { jobs, registry } = build();
    const job = await jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "tidy the reports", attachments: [] },
    });
    await expect(setTitle(registry, job.id, "🧹 Tidy the reports")).resolves.toMatchObject({
      title: "🧹 Tidy the reports",
      changed: true,
      jobId: job.id,
    });
    expect(jobs.get(job.id).title).toBe("🧹 Tidy the reports");
    await expect(
      registry.call({
        principal: session("usr_sam"),
        tool: "jobs.setTitle",
        input: { title: "x" },
        space: SPACE,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("renames a running harness sub-agent, not the parent, when the shared token calls setTitle", async () => {
    const { jobs, registry, db } = build();
    const parent = await jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Import echowin v3 handoff", attachments: [] },
    });
    jobs.setTitleByAgent(parent.id, "📦 Import echowin v3 handoff");
    insertSubagent(db, {
      id: "job_sub_compliance",
      parentId: parent.id,
      title: "Find the release notes",
    });
    await expect(setTitle(registry, parent.id, "📋 V3 vendor BAA matrix")).resolves.toMatchObject({
      title: "📋 V3 vendor BAA matrix",
      changed: true,
      jobId: "job_sub_compliance",
    });
    expect(jobs.get(parent.id).title).toBe("📦 Import echowin v3 handoff");
    expect(jobs.get("job_sub_compliance").title).toBe("📋 V3 vendor BAA matrix");
  });

  it("renames a nested harness helper, not its ancestors, on the shared token", async () => {
    const { jobs, registry, db } = build();
    const parent = await jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Ship the release", attachments: [] },
    });
    jobs.setTitleByAgent(parent.id, "🚀 Ship the release");
    insertSubagent(db, { id: "job_sub_outer", parentId: parent.id, title: "Outer helper" });
    insertSubagent(db, { id: "job_sub_nested", parentId: "job_sub_outer", title: "Nested helper" });
    await expect(setTitle(registry, parent.id, "🧾 Nested docs pass")).resolves.toMatchObject({
      title: "🧾 Nested docs pass",
      changed: true,
      jobId: "job_sub_nested",
    });
    expect(jobs.get(parent.id).title).toBe("🚀 Ship the release");
    expect(jobs.get("job_sub_outer").title).toBe("Outer helper");
    expect(jobs.get("job_sub_nested").title).toBe("🧾 Nested docs pass");
  });

  it("ignores setTitle when several sibling harness sub-agents are running", async () => {
    const { jobs, registry, db } = build();
    const parent = await jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Parallel helpers", attachments: [] },
    });
    jobs.setTitleByAgent(parent.id, "🔧 Parallel helpers");
    insertSubagent(db, { id: "job_sub_a", parentId: parent.id, title: "Helper A" });
    insertSubagent(db, { id: "job_sub_b", parentId: parent.id, title: "Helper B" });
    await expect(setTitle(registry, parent.id, "❌ Should not land")).resolves.toMatchObject({
      title: "🔧 Parallel helpers",
      changed: false,
      ignored: expect.stringMatching(/ignored/i),
    });
    expect(jobs.get(parent.id).title).toBe("🔧 Parallel helpers");
    expect(jobs.get("job_sub_a").title).toBe("Helper A");
    expect(jobs.get("job_sub_b").title).toBe("Helper B");
  });

  it("binds a pending sub-agent tool.started for setTitle over the leaf heuristic", async () => {
    const { jobs, registry, harness } = build();
    const parent = await jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Parent work", attachments: [] },
    });
    jobs.setTitleByAgent(parent.id, "🧱 Parent work");
    const a = { key: "toolu_a", callId: "toolu_a", title: "Helper A" };
    const b = { key: "toolu_b", callId: "toolu_b", title: "Helper B" };
    const s = harness.last;
    s.emit({
      kind: "message.user",
      data: { messageId: "m_a", text: "Do A", attachments: [] },
      subagent: a,
    });
    s.emit({
      kind: "message.user",
      data: { messageId: "m_b", text: "Do B", attachments: [] },
      subagent: b,
    });
    s.emit({
      kind: "tool.started",
      data: {
        callId: "toolu_set",
        name: "mcp__turnpanel__jobs_setTitle",
        title: "jobs.setTitle",
        category: "turnpanel",
        input: { title: "From B" },
      },
      subagent: b,
    });
    await settle();
    const children = jobs.list({ includeArchived: false, parentJobId: parent.id, limit: 10 }).items;
    expect(children).toHaveLength(2);
    const childB = children.find(
      (c) => c.origin?.kind === "harness_subagent" && c.origin.callId === "toolu_b",
    );
    if (!childB) throw new Error("expected helper B");
    await expect(setTitle(registry, parent.id, "📋 From B")).resolves.toMatchObject({
      title: "📋 From B",
      changed: true,
      jobId: childB.id,
    });
    expect(jobs.get(parent.id).title).toBe("🧱 Parent work");
    expect(jobs.get(childB.id).title).toBe("📋 From B");
  });
});

describe("a Codex job's shared connection with several sub-agents running (ticket #138)", () => {
  const tokenOf = (jobId: string): Principal => ({
    caller: "job",
    spaces: [SPACE],
    jobId,
    personId: "usr_sam",
    origin: "internal",
  });
  const helperA = { key: "thr_a", callId: "call_spawn_a", title: "Helper A" };
  const helperB = { key: "thr_b", callId: "call_spawn_b", title: "Helper B" };

  /** A Codex job whose two agent threads are running, as its app-server reports them. */
  async function codexWithTwoAgents() {
    const built = build();
    const root = await built.jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      harness: "codex",
      message: { text: "Reconcile the parity sources", attachments: [] },
    });
    const s = built.codex.last;
    for (const sub of [helperA, helperB]) {
      s.emit({
        kind: "message.user",
        data: { messageId: `m_${sub.key}`, text: `Do ${sub.title}`, attachments: [] },
        subagent: sub,
      });
    }
    await settle();
    const children = built.jobs.list({ includeArchived: false, parentJobId: root.id, limit: 10 }).items;
    const childOf = (callId: string) => {
      const child = children.find((c) => c.origin?.kind === "harness_subagent" && c.origin.callId === callId);
      if (!child) throw new Error(`expected the sub-agent of ${callId}`);
      return child;
    };
    return { ...built, root, s, childA: childOf(helperA.callId), childB: childOf(helperB.callId) };
  }

  const startHelper = (
    registry: ReturnType<typeof build>["registry"],
    tokenJobId: string,
    input: Record<string, unknown>,
  ) =>
    registry.call({
      principal: tokenOf(tokenJobId),
      tool: "jobs.start",
      input: { message: { text: "Check the remaining sources", attachments: [] }, ...input },
      space: SPACE,
    }) as Promise<{ id: string; parentJobId: string | null }>;

  const spawnedByOf = (db: ReturnType<typeof build>["db"], jobId: string) =>
    db.get<{ by: string | null }>(
      "select json_extract(data, '$.spawnedBy') as by from job_events where job_id = ? and kind = 'job.created'",
      [jobId],
    )?.by ?? null;

  it("reads Codex's names for TurnPanel tools as well as Claude Code's", () => {
    expect(turnpanelToolName("turnpanel.jobs_start")).toBe("jobs.start");
    expect(turnpanelToolName("turnpanel.jobs_setTitle")).toBe("jobs.setTitle");
    expect(turnpanelToolName("mcp__turnpanel__jobs_start")).toBe("jobs.start");
    expect(turnpanelToolName("docs.jobs_start")).toBeUndefined();
    expect(turnpanelToolName("turnpanel.jobs_list")).toBeUndefined();
  });

  it("puts the root conversation's helper under the root, identified by its pending call", async () => {
    const { registry, root, s, db } = await codexWithTwoAgents();
    s.emit({
      kind: "tool.started",
      data: {
        callId: "call_root_start",
        name: "turnpanel.jobs_start",
        title: "TurnPanel jobs_start",
        category: "turnpanel",
        input: { title: "Remaining parity source reconciliation" },
      },
    });
    await settle();
    const helper = await startHelper(registry, root.id, { title: "Remaining parity source reconciliation" });
    expect(helper.parentJobId).toBe(root.id);
    expect(spawnedByOf(db, helper.id)).toBeNull();
  });

  it("puts a Codex sub-agent's helper under that sub-agent", async () => {
    const { registry, root, s, childB } = await codexWithTwoAgents();
    s.emit({
      kind: "tool.started",
      data: {
        callId: "call_b_start",
        name: "turnpanel.jobs_start",
        title: "TurnPanel jobs_start",
        category: "turnpanel",
        input: { title: "Nested check" },
      },
      subagent: helperB,
    });
    await settle();
    const helper = await startHelper(registry, root.id, { title: "Nested check" });
    expect(helper.parentJobId).toBe(childB.id);
  });

  it("tells the root and a sub-agent apart by their arguments when both are starting helpers", async () => {
    const { registry, root, s, childA } = await codexWithTwoAgents();
    const started = (callId: string, title: string, subagent?: typeof helperA) =>
      s.emit({
        kind: "tool.started",
        data: {
          callId,
          name: "turnpanel.jobs_start",
          title: "jobs_start",
          category: "turnpanel",
          input: { title },
        },
        ...(subagent ? { subagent } : {}),
      });
    started("call_root", "From the root");
    started("call_a", "From helper A", helperA);
    await settle();
    expect((await startHelper(registry, root.id, { title: "From helper A" })).parentJobId).toBe(childA.id);
    expect((await startHelper(registry, root.id, { title: "From the root" })).parentJobId).toBe(root.id);
  });

  it("uses an explicit parentJobId in the job's tree when the caller can't be identified", async () => {
    const { registry, root, childA, db } = await codexWithTwoAgents();
    const underRoot = await startHelper(registry, root.id, { parentJobId: root.id });
    expect(underRoot.parentJobId).toBe(root.id);
    expect(spawnedByOf(db, underRoot.id)).toBeNull();
    const underA = await startHelper(registry, root.id, { parentJobId: childA.id });
    expect(underA.parentJobId).toBe(childA.id);
  });

  it("attaches to the root with spawnedBy unknown, rather than refusing, when nothing identifies the caller", async () => {
    const { jobs, registry, root, db, audit } = await codexWithTwoAgents();
    const elsewhere = await jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Another job", attachments: [] },
    });
    const bare = await startHelper(registry, root.id, {});
    expect(bare.parentJobId).toBe(root.id);
    expect(spawnedByOf(db, bare.id)).toBe("unknown");
    const outside = await startHelper(registry, root.id, { parentJobId: elsewhere.id });
    expect(outside.parentJobId).toBe(root.id);
    expect(spawnedByOf(db, outside.id)).toBe("unknown");
    expect(
      audit.events.some(
        (r) => r.action === "job.started" && r.target?.id === bare.id && r.details?.spawnedBy === "unknown",
      ),
    ).toBe(true);
  });

  it("still ignores setTitle from an unidentified caller, and binds the root's own pending setTitle", async () => {
    const { jobs, registry, root, s } = await codexWithTwoAgents();
    const before = jobs.get(root.id).title;
    const setTitle = (title: string) =>
      registry.call({ principal: tokenOf(root.id), tool: "jobs.setTitle", input: { title }, space: SPACE });
    await expect(setTitle("❌ Should not land")).resolves.toMatchObject({
      changed: false,
      ignored: expect.stringMatching(/could not tell/),
    });
    expect(jobs.get(root.id).title).toBe(before);
    s.emit({
      kind: "tool.started",
      data: {
        callId: "call_root_title",
        name: "turnpanel.jobs_setTitle",
        title: "jobs_setTitle",
        category: "turnpanel",
        input: { title: "📋 Parity reconciliation" },
      },
    });
    await settle();
    await expect(setTitle("📋 Parity reconciliation")).resolves.toMatchObject({
      changed: true,
      jobId: root.id,
    });
  });

  it("refuses a no-id self tool from an unidentified caller with what to do instead", async () => {
    const { registry, root } = await codexWithTwoAgents();
    await expect(
      registry.call({
        principal: tokenOf(root.id),
        tool: "jobs.compact",
        input: { jobId: root.id },
        space: SPACE,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringMatching(/pass that job's id as jobId/),
    });
  });
});

describe("jobs.get pages", () => {
  async function thread() {
    const { jobs, registry, db } = build();
    const job = await jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "a long one", attachments: [] },
    });
    const events = new JobEventStore(db, SPACE, new Hub());
    for (let i = 0; i < 30; i++) {
      events.append(job.id, [{ kind: "notice", data: { level: "info", code: "step", text: `Step ${i}` } }]);
    }
    const get = (input: Record<string, unknown>) =>
      registry.call({
        principal: session("usr_sam"),
        tool: "jobs.get",
        input: { jobId: job.id, ...input },
        space: SPACE,
      }) as Promise<{
        events: { seq: number }[];
        more: boolean;
        from?: number;
        to?: number;
        older?: boolean;
      }>;
    return { get, last: events.lastSeq(job.id) };
  }

  it("reads the latest page and the one before it, in the light form and the plain one", async () => {
    const { get, last } = await thread();
    for (const light of [true, false]) {
      const latest = await get({ latest: true, limit: 10, light });
      expect(latest.events.map((e) => e.seq)).toEqual(Array.from({ length: 10 }, (_, i) => last - 9 + i));
      expect(latest).toMatchObject({ from: last - 9, to: last, older: true, more: false });
      const before = await get({ beforeSeq: latest.from, limit: 10, light });
      expect(before.events.at(-1)?.seq).toBe(last - 10);
      expect(before).toMatchObject({ to: last - 10, more: true });
    }
  });

  it("reads forward in the light form with the seq it covers", async () => {
    const { get, last } = await thread();
    const page = await get({ afterSeq: last - 3, light: true });
    expect(page.events).toHaveLength(3);
    expect(page).toMatchObject({ to: last, more: false });
  });

  it("refuses to read both ways at once", async () => {
    const { get } = await thread();
    await expect(get({ afterSeq: 3, latest: true })).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("jobs.setPermissionMode", () => {
  const admin = () => build({ mayChangePermissionMode: (personId) => personId === "usr_sam" });
  const start = (jobs: JobService) =>
    jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Tidy the reports", attachments: [] },
    });
  const change = (registry: ToolRegistry, jobId: string, mode: string, principal = session("usr_sam")) =>
    registry.call({
      principal,
      tool: "jobs.setPermissionMode",
      input: { jobId, mode },
      space: SPACE,
    }) as Promise<{
      applies: string;
    }>;

  it("is refused to a person who may not choose another mode, as for starting a job in one", async () => {
    const { jobs, registry, harness } = build();
    const job = await start(jobs);
    await expect(change(registry, job.id, "auto")).rejects.toMatchObject({ code: "forbidden" });
    expect(jobs.get(job.id).permissionMode).toBe("ask");
    expect(harness.last.permissionModes).toEqual([]);
  });

  it("is the job owner's alone to change, never another member's or a space admin's", async () => {
    const members = (admins: string[]) =>
      build({ mayChangePermissionMode: () => true, isSpaceAdmin: (id) => admins.includes(id) });
    const { jobs, registry } = members([]);
    const job = await start(jobs);
    await expect(change(registry, job.id, "auto", session("usr_priya"))).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("Only Sam Rivera started this job"),
    });
    await expect(change(registry, job.id, "auto")).resolves.toMatchObject({ permissionMode: "auto" });
    const asAdmin = members(["usr_priya"]);
    const theirs = await start(asAdmin.jobs);
    await expect(change(asAdmin.registry, theirs.id, "auto", session("usr_priya"))).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("is never offered to a job's own token", async () => {
    const { jobs, registry } = admin();
    const job = await start(jobs);
    const own: Principal = { caller: "job", spaces: [SPACE], jobId: job.id, origin: "internal" };
    await expect(change(registry, job.id, "auto", own)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("takes only the harness's own modes", async () => {
    const { jobs, registry } = admin();
    const job = await start(jobs);
    await expect(change(registry, job.id, "bypassPermissions")).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("approve, auto"),
    });
  });

  it("tells the running harness, stores the mode, and records it in the job and the audit log", async () => {
    const { jobs, registry, harness, audit } = admin();
    const job = await start(jobs);
    const out = await change(registry, job.id, "auto");
    expect(out).toEqual({ ok: true, permissionMode: "auto", applies: "now" });
    expect(harness.last.permissionModes).toEqual(["auto"]);
    expect(jobs.get(job.id).permissionMode).toBe("auto");
    const events = (
      (await registry.call({
        principal: session("usr_sam"),
        tool: "jobs.get",
        input: { jobId: job.id },
        space: SPACE,
      })) as { events: { kind: string; data: unknown }[] }
    ).events;
    expect(events.find((e) => e.kind === "job.permission_mode")?.data).toEqual({
      from: "ask",
      to: "auto",
      label: "Always allow",
      by: { type: "person", id: "usr_sam" },
      byName: "Sam Rivera",
      applies: "now",
    });
    const record = audit.events.find((e) => e.action === "job.harness_permission_changed");
    expect(record).toMatchObject({
      outcome: "success",
      target: { type: "job", id: job.id },
      details: { harness: "pi", from: "ask", to: "auto", applies: "now" },
    });
  });

  it("changes nothing and records nothing when the mode is already the job's", async () => {
    const { jobs, registry, audit } = admin();
    const job = await start(jobs);
    await change(registry, job.id, "auto");
    const changes = () => audit.actions().filter((a) => a === "job.harness_permission_changed").length;
    expect(changes()).toBe(1);
    await change(registry, job.id, "auto");
    expect(changes()).toBe(1);
  });

  it("takes effect at the next start when no harness process is running", async () => {
    const { jobs, registry, harness } = admin();
    const job = await start(jobs);
    harness.last.reply("Done");
    await settle();
    await jobs.closeAll();
    const out = await change(registry, job.id, "auto");
    expect(out.applies).toBe("next_turn");
    await jobs.send(job.id, { text: "Again", attachments: [] }, { type: "person", id: "usr_sam" });
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.launch.permissionMode).toBe("auto");
    expect(harness.last.permissionModes).toEqual([]);
  });

  it("starts a new process in the mode after the turn when the harness can't take it in this one", async () => {
    const { jobs, registry, harness } = admin();
    const job = await start(jobs);
    const first = harness.last;
    first.permissionSwitch = "restart";
    const out = await change(registry, job.id, "auto");
    expect(out.applies).toBe("next_turn");
    expect(first.closed).toBe(false);
    first.reply("Done");
    await settle();
    await settle();
    expect(first.closed).toBe(true);
    await jobs.send(job.id, { text: "Next", attachments: [] }, { type: "person", id: "usr_sam" });
    expect(harness.sessions).toHaveLength(2);
    expect(harness.last.launch).toMatchObject({ permissionMode: "auto", resumeFrom: first.resumeRef });
  });
});

describe("sub-agents and the space's allow list", () => {
  const installed = [
    { id: "pi", label: "Pi" },
    { id: "codex", label: "Codex" },
  ];
  const subAgents = (allow: { harness: string; models: "all" | string[] }[] | null) => ({
    allowList: () => allow,
    installed: () => installed,
    defaultHarnessModel: () => ({ harness: "pi", model: null }),
    models: async (_s: string, h: string) =>
      h === "codex"
        ? [
            { id: "gpt-a", name: "GPT A" },
            { id: "gpt-b", name: "GPT B" },
          ]
        : [{ id: "local/tiny", name: "Tiny" }],
  });
  async function asJob(allow: { harness: string; models: "all" | string[] }[] | null) {
    const t = build({ subAgents: subAgents(allow) });
    const parent = await t.jobs.start({
      owner: SPACE_OWNER,
      createdBy: { type: "automation", id: "aut_nightly" },
      message: { text: "Parent", attachments: [] },
    });
    const principal: Principal = { caller: "job", spaces: [SPACE], jobId: parent.id, origin: "internal" };
    const start = (input: Record<string, unknown>) =>
      t.registry.call({
        principal,
        tool: "jobs.start",
        input: { message: { text: "Child" }, ...input },
      }) as Promise<{
        harness: string;
        model: string | null;
        parentJobId: string;
      }>;
    return { ...t, parent, principal, start };
  }

  it("starts a sub-agent on an allowed harness and model", async () => {
    const { start, parent } = await asJob([{ harness: "codex", models: ["gpt-a"] }]);
    expect(await start({ harness: "codex", model: "gpt-a" })).toMatchObject({
      harness: "codex",
      model: "gpt-a",
      parentJobId: parent.id,
    });
  });

  it("refuses a harness or model outside the list and names what is allowed", async () => {
    const { start } = await asJob([{ harness: "codex", models: ["gpt-a"] }]);
    await expect(start({ harness: "pi" })).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("codex (gpt-a)"),
    });
    await expect(start({ harness: "codex", model: "gpt-b" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(start({ model: "gpt-a" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("picks the space default when allowed, else the first allowed entry", async () => {
    const withDefault = await asJob([
      { harness: "codex", models: "all" },
      { harness: "pi", models: "all" },
    ]);
    expect(await withDefault.start({})).toMatchObject({ harness: "pi" });
    const without = await asJob([{ harness: "codex", models: ["gpt-b", "gpt-a"] }]);
    expect(await without.start({})).toMatchObject({ harness: "codex", model: "gpt-b" });
    expect(await without.start({ harness: "codex" })).toMatchObject({ model: "gpt-b" });
  });

  it("does not limit a person in the UI or a program run", async () => {
    const { registry } = await asJob([{ harness: "codex", models: ["gpt-a"] }]);
    const t = build({ subAgents: subAgents([{ harness: "codex", models: ["gpt-a"] }]) });
    const mine = (await t.registry.call({
      principal: session("usr_sam"),
      tool: "jobs.start",
      input: { message: { text: "Mine" }, harness: "pi" },
      space: SPACE,
    })) as { harness: string };
    expect(mine.harness).toBe("pi");
    const run: Principal = { caller: "run", spaces: [SPACE], runId: "run_1", origin: "internal" };
    const started = (await registry.call({
      principal: run,
      tool: "jobs.start",
      input: { message: { text: "x" } },
    })) as { harness: string };
    expect(started.harness).toBe("pi");
  });

  it("leaves a job unlimited when the space has no allow list", async () => {
    const { start } = await asJob(null);
    expect(await start({ harness: "codex", model: "anything" })).toMatchObject({ harness: "codex" });
  });

  it("starts a sub-agent named by its model's name on that model's id", async () => {
    const { start } = await asJob(null);
    expect(await start({ harness: "codex", model: "GPT A" })).toMatchObject({
      harness: "codex",
      model: "gpt-a",
    });
    expect(await start({ harness: "codex", model: "gpt b" })).toMatchObject({ model: "gpt-b" });
    // On the default harness (Pi) too, by the last part of a provider's id.
    expect(await start({ model: "tiny" })).toMatchObject({ model: "local/tiny" });
    // An exact id, or one the harness doesn't list (an alias), goes on as it was.
    expect(await start({ harness: "codex", model: "gpt-a" })).toMatchObject({ model: "gpt-a" });
    expect(await start({ harness: "codex", model: "anything" })).toMatchObject({ model: "anything" });
  });

  it("matches a model's name before the allow list compares ids", async () => {
    const { start } = await asJob([{ harness: "codex", models: ["gpt-a"] }]);
    expect(await start({ harness: "codex", model: "GPT A" })).toMatchObject({ model: "gpt-a" });
    await expect(start({ harness: "codex", model: "GPT B" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses at once a Pi model the space doesn't have, naming the vendor's own harness", async () => {
    const { start, jobs, parent } = await asJob(null);
    await expect(start({ harness: "pi", model: "openrouter/x-ai/grok-4.7" })).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringMatching(
        /openrouter\/x-ai\/grok-4\.7 isn't set up for Pi.*Grok Build.*isn't installed in this space.*Tools page/,
      ),
    });
    // Pi is the default harness, so a model alone is checked the same way.
    await expect(start({ model: "claude-opus-5-5" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(start({ model: "mystery-9" })).rejects.toMatchObject({
      message: expect.stringContaining("model settings"),
    });
    expect(jobs.list({ includeArchived: true, parentJobId: parent.id, limit: 10 }).items).toEqual([]);
  });

  it("points at the vendor's harness when it is installed", async () => {
    const t = build({
      subAgents: { ...subAgents(null), installed: () => [...installed, { id: "grok", label: "Grok Build" }] },
    });
    const parent = await t.jobs.start({
      owner: SPACE_OWNER,
      createdBy: { type: "automation", id: "aut_nightly" },
      message: { text: "Parent", attachments: [] },
    });
    const principal: Principal = { caller: "job", spaces: [SPACE], jobId: parent.id, origin: "internal" };
    await expect(
      t.registry.call({
        principal,
        tool: "jobs.start",
        input: { message: { text: "Child" }, harness: "pi", model: "x-ai/grok-4.7" },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining('on Grok Build instead (harness "grok"') });
  });

  it("starts a Pi sub-agent on a model the space has, named as v1 did or in full", async () => {
    const { start } = await asJob(null);
    expect(await start({ harness: "pi", model: "local/tiny" })).toMatchObject({ model: "local/tiny" });
    expect(await start({ harness: "pi", model: "tiny" })).toMatchObject({ harness: "pi" });
  });

  it("lists what a job may use, with the default", async () => {
    const limited = await asJob([{ harness: "codex", models: ["gpt-b"] }]);
    const out = (await limited.registry.call({
      principal: limited.principal,
      tool: "jobs.subAgentOptions",
      input: {},
    })) as { unrestricted: boolean; default: unknown; harnesses: unknown[] };
    expect(out).toEqual({
      unrestricted: false,
      default: { harness: "codex", model: "gpt-b" },
      harnesses: [
        { harness: "codex", label: "Codex", allModels: false, models: [{ id: "gpt-b", name: "GPT B" }] },
      ],
      notInstalled: expect.any(Array),
    });
    const open = await asJob(null);
    const all = (await open.registry.call({
      principal: open.principal,
      tool: "jobs.subAgentOptions",
      input: {},
    })) as {
      unrestricted: boolean;
      default: unknown;
      harnesses: { harness: string; allModels: boolean }[];
      notInstalled: { harness: string; label: string; ownModels?: string }[];
    };
    expect(all.unrestricted).toBe(true);
    expect(all.default).toEqual({ harness: "pi", model: null });
    expect(all.harnesses.map((h) => h.harness)).toEqual(["pi", "codex"]);
    expect(all.harnesses.every((h) => h.allModels)).toBe(true);
    const none = await asJob([]);
    expect(
      await none.registry.call({ principal: none.principal, tool: "jobs.subAgentOptions", input: {} }),
    ).toMatchObject({ unrestricted: false, default: null, harnesses: [] });
    // The harnesses TurnPanel offers beyond the installed ones, so a job can recommend one.
    expect(all.notInstalled.map((h) => h.harness)).toEqual([
      "claude-code",
      "opencode",
      "cursor",
      "grok",
      "antigravity",
    ]);
    expect(all.notInstalled).toContainEqual({
      harness: "grok",
      label: "Grok Build",
      ownModels: "Grok",
      next: "ask_admin",
    });
  });
});

describe("only a job's owner may reply to it", () => {
  const setup = async () => {
    const t = build({
      isSpaceAdmin: (id) => id === "usr_admin",
      mayChangePermissionMode: () => true,
      personName: (id) => (id === "usr_sam" ? "Sam Rivera" : "Someone"),
    });
    const job = await t.jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      message: { text: "Tidy the reports", attachments: [] },
    });
    await settle();
    t.harness.last.reply("done");
    await settle();
    const call = (principal: Principal, tool: string, input: Record<string, unknown>) =>
      t.registry.call({ principal, tool, input: { jobId: job.id, ...input }, space: SPACE });
    return { ...t, job, call };
  };
  const admin = (): Principal => ({
    caller: "session",
    personId: "usr_admin",
    workspaceRole: "admin",
    spaces: "all",
    origin: "local",
  });
  const msg = { message: { text: "hello" } };
  const refused: [string, Record<string, unknown>][] = [
    ["jobs.send", msg],
    ["jobs.edit", { messageId: "msg_x", message: { text: "x" } }],
    ["jobs.retry", {}],
    ["jobs.deleteMessage", { messageId: "msg_x" }],
    ["jobs.respond", { requestId: "req_x", optionId: "allow" }],
    ["jobs.setModel", { model: "m" }],
    ["jobs.setPermissionMode", { mode: "auto" }],
    ["jobs.compact", {}],
    ["jobs.feedback", { messageId: "msg_x", rating: "up" }],
  ];

  it.each(refused)(
    "refuses %s to another member and to a space admin, naming the owner",
    async (tool, input) => {
      const { call } = await setup();
      for (const who of [session("usr_priya"), admin()]) {
        await expect(call(who, tool, input)).rejects.toMatchObject({
          code: "forbidden",
          message: expect.stringContaining("Only Sam Rivera started this job"),
        });
      }
    },
  );

  it("lets the owner reply, and a job's own token reply to it", async () => {
    const { call, job } = await setup();
    await expect(call(session("usr_sam"), "jobs.send", msg)).resolves.toMatchObject({});
    const own: Principal = {
      caller: "job",
      personId: "usr_sam",
      spaces: [SPACE],
      jobId: job.id,
      origin: "internal",
    };
    await expect(call(own, "jobs.send", msg)).resolves.toMatchObject({});
  });

  it("keeps a job token off a job that is neither its own nor its sub-job", async () => {
    const { call, jobs } = await setup();
    const other = await jobs.start({
      owner: "usr_priya",
      createdBy: { type: "person", id: "usr_priya" },
      message: { text: "Other", attachments: [] },
    });
    const own: Principal = { caller: "job", spaces: [SPACE], jobId: other.id, origin: "internal" };
    await expect(call(own, "jobs.send", msg)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("lets a job token reach its sub-jobs", async () => {
    const { jobs, registry, job } = await setup();
    const own: Principal = { caller: "job", spaces: [SPACE], jobId: job.id, origin: "internal" };
    const child = (await registry.call({
      principal: own,
      tool: "jobs.start",
      input: { message: { text: "Child" } },
      space: SPACE,
    })) as { id: string };
    expect(jobs.get(child.id).parentJobId).toBe(job.id);
    await expect(
      registry.call({ principal: own, tool: "jobs.send", input: { jobId: child.id, ...msg }, space: SPACE }),
    ).resolves.toMatchObject({});
  });

  it("lets anyone in the space read it", async () => {
    const { call } = await setup();
    await expect(call(session("usr_priya"), "jobs.get", {})).resolves.toMatchObject({});
  });

  it("lets another member fork it, owning the fork", async () => {
    const { call, jobs } = await setup();
    const forked = (await call(session("usr_priya"), "jobs.fork", {})) as { id: string; ownerId: string };
    expect(forked.ownerId).toBe("usr_priya");
    expect(jobs.get(forked.id).ownerId).toBe("usr_priya");
  });

  it("lets the owner and a space admin stop it, but not another member", async () => {
    const { call } = await setup();
    await expect(call(session("usr_priya"), "jobs.stop", {})).rejects.toMatchObject({ code: "forbidden" });
    await expect(call(admin(), "jobs.stop", {})).resolves.toEqual({ ok: true });
    await expect(call(session("usr_sam"), "jobs.stop", {})).resolves.toEqual({ ok: true });
  });

  it("limits rename, archive and delete to the owner and space admins", async () => {
    const { call } = await setup();
    for (const [tool, input] of [
      ["jobs.rename", { title: "New" }],
      ["jobs.archive", {}],
      ["jobs.delete", {}],
    ] as const) {
      await expect(call(session("usr_priya"), tool, input)).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(call(admin(), "jobs.rename", { title: "By admin" })).resolves.toMatchObject({});
    await expect(call(session("usr_sam"), "jobs.archive", {})).resolves.toMatchObject({});
  });

  it("makes the person who runs an automation the owner of what it starts as them, and admins own space jobs", async () => {
    const { jobs, call } = await setup();
    const spaceJob = await jobs.start({
      owner: SPACE_OWNER,
      createdBy: { type: "automation", id: "aut_nightly" },
      message: { text: "Nightly", attachments: [] },
    });
    const send = (who: Principal) =>
      who && jobs.get(spaceJob.id) && call(who, "jobs.send", { jobId: spaceJob.id, ...msg });
    await expect(send(session("usr_priya"))).rejects.toMatchObject({ code: "forbidden" });
    await expect(send(admin())).resolves.toMatchObject({});
  });
});

describe("jobs started by an app", () => {
  const app = (appId = "app_reading"): Principal => ({
    caller: "app",
    personId: "usr_sam",
    spaces: [SPACE],
    appId,
    origin: "local",
  });

  it("records the app as the origin, from the caller and not from the input", async () => {
    const { jobs, registry } = build();
    const started = (await registry.call({
      principal: app(),
      tool: "jobs.start",
      input: { message: { text: "Summarise my reading list" }, origin: { kind: "app", appId: "app_other" } },
      space: SPACE,
    })) as { id: string; origin?: unknown; ownerId: string };
    expect(started.origin).toEqual({ kind: "app", appId: "app_reading" });
    expect(started.ownerId).toBe("usr_sam");
    expect(jobs.get(started.id).origin).toEqual({ kind: "app", appId: "app_reading" });
  });

  it("leaves a person's own job without an origin, whatever the input says", async () => {
    const { registry } = build();
    const started = (await registry.call({
      principal: session("usr_sam"),
      tool: "jobs.start",
      input: { message: { text: "Mine" }, origin: { kind: "app", appId: "app_reading" } },
      space: SPACE,
    })) as { origin?: unknown };
    expect(started.origin).toBeUndefined();
  });
});

describe("pinned jobs", () => {
  const setup = async () => {
    const t = build({ isSpaceAdmin: (id) => id === "usr_admin" });
    const start = async (text: string, owner = "usr_sam") => {
      const job = await t.jobs.start({
        owner,
        createdBy: { type: "person", id: owner },
        message: { text, attachments: [] },
      });
      await settle();
      t.harness.last.reply("done");
      await settle();
      return job;
    };
    const call = (principal: Principal, tool: string, input: Record<string, unknown>) =>
      t.registry.call({ principal, tool, input, space: SPACE }) as Promise<{ jobIds: string[] }>;
    return { ...t, start, call };
  };

  it("keeps each person's pins in the order they were pinned", async () => {
    const { start, call } = await setup();
    const a = await start("Plan the quarter");
    const b = await start("Tidy the reports");
    expect(await call(session("usr_sam"), "jobs.pins", {})).toEqual({ jobIds: [] });
    await call(session("usr_sam"), "jobs.pin", { jobId: b.id, pinned: true });
    const both = await call(session("usr_sam"), "jobs.pin", { jobId: a.id, pinned: true });
    expect(both.jobIds).toEqual([b.id, a.id]);
    // Pinning again keeps its place; another person's pins are their own.
    await call(session("usr_sam"), "jobs.pin", { jobId: b.id, pinned: true });
    expect((await call(session("usr_sam"), "jobs.pins", {})).jobIds).toEqual([b.id, a.id]);
    expect((await call(session("usr_priya"), "jobs.pins", {})).jobIds).toEqual([]);
    const after = await call(session("usr_sam"), "jobs.pin", { jobId: b.id, pinned: false });
    expect(after.jobIds).toEqual([a.id]);
  });

  it("lets a member pin someone else's job", async () => {
    const { start, call } = await setup();
    const job = await start("Sam's job");
    const saved = await call(session("usr_priya"), "jobs.pin", { jobId: job.id, pinned: true });
    expect(saved.jobIds).toEqual([job.id]);
  });

  it("drops archived and deleted jobs, and refuses to pin an archived one", async () => {
    const { start, call, jobs } = await setup();
    const a = await start("Archive me");
    const b = await start("Delete me");
    const c = await start("Keep me");
    for (const j of [a, b, c]) await call(session("usr_sam"), "jobs.pin", { jobId: j.id, pinned: true });
    await jobs.archive(a.id, { type: "person", id: "usr_sam" }, false);
    await jobs.delete(b.id);
    expect((await call(session("usr_sam"), "jobs.pins", {})).jobIds).toEqual([c.id]);
    await expect(call(session("usr_sam"), "jobs.pin", { jobId: a.id, pinned: true })).rejects.toMatchObject({
      code: "conflict",
    });
    // Restoring it brings it back unpinned.
    await jobs.archive(a.id, { type: "person", id: "usr_sam" }, true);
    expect((await call(session("usr_sam"), "jobs.pins", {})).jobIds).toEqual([c.id]);
  });

  it("refuses a job that isn't in the space", async () => {
    const { call } = await setup();
    await expect(
      call(session("usr_sam"), "jobs.pin", { jobId: "job_missing", pinned: true }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("bulk job archive", () => {
  it("archives several ids in one call and checks all owners first", async () => {
    const { jobs, registry, db } = build();
    try {
      const a = await jobs.start({
        owner: "usr_sam",
        createdBy: { type: "person", id: "usr_sam" },
        message: { text: "First", attachments: [] },
      });
      const b = await jobs.start({
        owner: "usr_priya",
        createdBy: { type: "person", id: "usr_priya" },
        message: { text: "Second", attachments: [] },
      });
      await expect(
        registry.call({
          principal: session("usr_sam"),
          space: SPACE,
          tool: "jobs.archive",
          input: { jobIds: [a.id, b.id] },
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(jobs.get(a.id).archivedAt).toBeNull();
      const c = await jobs.start({
        owner: "usr_sam",
        createdBy: { type: "person", id: "usr_sam" },
        message: { text: "Third", attachments: [] },
      });
      const result = await registry.call({
        principal: session("usr_sam"),
        space: SPACE,
        tool: "jobs.archive",
        input: { jobIds: [a.id, c.id, a.id] },
      });
      expect(result).toMatchObject({ affectedJobIds: [a.id, c.id] });
      expect(jobs.get(c.id).archivedAt).not.toBeNull();
    } finally {
      db.close();
    }
  });
});

it("archives only superseded runs under the selected parent", async () => {
  const { jobs, registry, db } = build();
  try {
    const actor = { type: "person", id: "usr_sam" } as const;
    const parent = await jobs.start({
      owner: actor.id,
      createdBy: actor,
      message: { text: "Parent", attachments: [] },
    });
    const child = await jobs.start({
      owner: actor.id,
      createdBy: actor,
      parentJobId: parent.id,
      message: { text: "Old run", attachments: [] },
    });
    db.run("update jobs set status = 'superseded' where id = ?", [child.id]);
    const result = await registry.call({
      principal: session(actor.id),
      space: SPACE,
      tool: "jobs.archive",
      input: { supersededUnder: parent.id },
    });
    expect(result).toMatchObject({ affectedJobIds: [child.id] });
    expect(jobs.get(child.id).archivedAt).not.toBeNull();
    expect(jobs.get(parent.id).archivedAt).toBeNull();
  } finally {
    db.close();
  }
});

it("records jobs.start's calling job at depths two and three even with a stale root parent in input", async () => {
  const { jobs, registry } = build();
  const root = await jobs.start({
    owner: SPACE_OWNER,
    createdBy: { type: "automation", id: "aut_tree" },
    message: { text: "Root", attachments: [] },
  });
  let parentId = root.id;
  for (let depth = 1; depth <= 3; depth++) {
    const child = (await registry.call({
      principal: { caller: "job", spaces: [SPACE], jobId: parentId, origin: "internal" },
      tool: "jobs.start",
      space: SPACE,
      input: { parentJobId: root.id, message: { text: `Depth ${depth}` } },
    })) as { id: string; parentJobId: string };
    expect(child.parentJobId).toBe(parentId);
    expect(jobs.get(child.id).parentJobId).toBe(parentId);
    parentId = child.id;
  }
});

it("binds shared-MCP jobs.start to the native caller before creating the job, and attaches ambiguous callers to the root", async () => {
  const { jobs, registry, harness, db } = build();
  const root = await jobs.start({
    owner: SPACE_OWNER,
    createdBy: { type: "automation", id: "aut_native" },
    message: { text: "Root", attachments: [] },
  });
  const session = harness.last;
  for (const key of ["a", "b"])
    session.emit({
      kind: "message.user",
      data: { messageId: key, text: key, attachments: [] },
      subagent: { key, callId: key },
    });
  session.emit({
    kind: "tool.started",
    data: {
      callId: "start_a",
      name: "mcp__turnpanel__jobs_start",
      title: "Start",
      category: "other",
      input: {},
    },
    subagent: { key: "a" },
  });
  await settle();
  const caller = jobs
    .list({ parentJobId: root.id, includeArchived: false, limit: 10 })
    .items.find((j) => j.origin?.kind === "harness_subagent" && j.origin.agentId === "a");
  if (!caller) throw new Error("Missing caller");
  const call = () =>
    registry.call({
      principal: { caller: "job", spaces: [SPACE], jobId: root.id, origin: "internal" },
      tool: "jobs.start",
      space: SPACE,
      input: { message: { text: "Nested" } },
    });
  const child = (await call()) as { id: string; parentJobId: string };
  expect(child.parentJobId).toBe(caller.id);
  expect(
    JSON.parse(
      db.get<{ data: string }>("select data from job_events where job_id = ? and kind = 'job.created'", [
        child.id,
      ])?.data ?? "{}",
    ),
  ).toMatchObject({ parentJobId: caller.id });
  session.emit({
    kind: "tool.started",
    data: {
      callId: "start_b",
      name: "mcp__turnpanel__jobs_start",
      title: "Start",
      category: "other",
      input: {},
    },
    subagent: { key: "b" },
  });
  await settle();
  const unsure = (await call()) as { id: string; parentJobId: string };
  expect(unsure.parentJobId).toBe(root.id);
  expect(
    db.get<{ by: string }>(
      "select json_extract(data, '$.spawnedBy') as by from job_events where job_id = ? and kind = 'job.created'",
      [unsure.id],
    )?.by,
  ).toBe("unknown");
});

it("drops a native caller's pending tools on cutoff so a subsequent root jobs.start is attributed correctly", async () => {
  const { jobs, registry, harness } = build();
  const root = await jobs.start({
    owner: SPACE_OWNER,
    createdBy: { type: "automation", id: "aut_native" },
    message: { text: "Root", attachments: [] },
  });
  const s = harness.last;
  const subagent = { key: "a", callId: "a" };
  s.emit({ kind: "message.user", data: { messageId: "a", text: "Research", attachments: [] }, subagent });
  s.emit({
    kind: "tool.started",
    data: {
      callId: "aborted_start",
      name: "mcp__turnpanel__jobs_start",
      title: "Start",
      category: "other",
      input: {},
    },
    subagent,
  });
  s.emit({ kind: "turn.ended", data: { outcome: "stopped" }, subagent });
  s.emit({
    kind: "tool.started",
    data: {
      callId: "root_start",
      name: "mcp__turnpanel__jobs_start",
      title: "Start",
      category: "other",
      input: {},
    },
  });
  await settle();
  const child = (await registry.call({
    principal: { caller: "job", spaces: [SPACE], jobId: root.id, origin: "internal" },
    tool: "jobs.start",
    space: SPACE,
    input: { message: { text: "Root helper" } },
  })) as { parentJobId: string };
  expect(child.parentJobId).toBe(root.id);
});

describe("a Director answering its person's job", () => {
  const director: Principal = {
    caller: "director",
    personId: "usr_admin",
    workspaceRole: "admin",
    spaces: "all",
    jobId: "job_director",
    directorSpaceId: "spc_admin_director",
    origin: "internal",
  };

  async function waiting(extra: Parameters<typeof build>[0] = {}) {
    const built = build(extra);
    const job = await built.jobs.start({
      owner: "usr_admin",
      createdBy: { type: "person", id: "usr_admin" },
      message: { text: "Tidy the build folder", attachments: [] },
    });
    await settle();
    built.harness.last.emit({
      kind: "approval.requested",
      data: {
        approvalId: "apr_1",
        title: "Run rm -rf build",
        detail: "in /work",
        options: [
          { id: "allow", label: "Allow once", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "reject_once" },
        ],
      },
    });
    await settle();
    const respond = (input: Record<string, unknown>) =>
      built.registry.call({
        principal: director,
        tool: "jobs.respond",
        space: SPACE,
        input: { jobId: job.id, requestId: "apr_1", optionId: "allow", ...input },
      });
    return { ...built, job, respond };
  }

  it.each([undefined, false])(
    "keeps the exact prompts open when a spoken Director steers with spoken=%s",
    async (spoken) => {
      const source = build({}, { steering: true, spaceId: director.directorSpaceId });
      const target = build({}, { steering: true, directorSpace: source });
      const by = { type: "person", id: "usr_admin" } as const;
      const start = (jobs: JobService) =>
        jobs.start({
          owner: by.id,
          createdBy: by,
          message: { text: "Check the booking", attachments: [] },
        });
      const origin = await start(source.jobs);
      const job = await start(target.jobs);
      await settle();
      const live = target.harness.last;
      live.emit({
        kind: "question.asked",
        data: { questionId: "apr_room", text: "Which room?", allowFreeText: true },
      });
      live.emit({
        kind: "elicitation.requested",
        data: {
          elicitationId: "apr_size",
          server: "bookings",
          message: "How many guests?",
          mode: "form",
          requestedSchema: {
            type: "object",
            properties: { guests: { type: "integer" } },
            required: ["guests"],
          },
        },
      });
      live.emit({
        kind: "approval.requested",
        data: {
          approvalId: "apr_book",
          title: "Book room",
          detail: "Reserve it",
          options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
        },
      });
      await settle();
      const pending = () =>
        target.db
          .all<{ id: string }>(
            "select id from pending_requests where job_id = ? and resolved_at is null order by id",
            [job.id],
          )
          .map((row) => row.id);
      const ids = ["apr_book", "apr_room", "apr_size"];
      expect(pending()).toEqual(ids);
      await target.registry.call({
        principal: session(by.id),
        space: source.spaceId,
        tool: "jobs.send",
        input: { jobId: origin.id, message: { text: "Check the room again." }, spoken: true },
      });
      expect(source.jobs.isSpokenTurn(origin.id)).toBe(true);
      const active = { ...director, jobId: origin.id };
      const send = (principal: Principal) =>
        target.registry.call({
          principal,
          space: SPACE,
          tool: "jobs.send",
          input: {
            jobId: job.id,
            message: { text: "Check availability." },
            ...(spoken === undefined ? {} : { spoken }),
          },
        });
      const before = target.jobs.get(job.id).lastSeq;
      await expect(send(active)).resolves.toEqual({ delivered: "steer" });
      expect(live.steered).toEqual([{ text: "Check availability.", attachments: [] }]);
      expect(pending()).toEqual(ids);
      expect(live.declined).toEqual([]);
      expect(live.answers).toEqual([]);
      expect(target.events.read(job.id, before, 100).events.map((e) => e.kind)).toEqual(["steer.user"]);
      const answer = (requestId: string, input: Record<string, unknown>) =>
        target.registry.call({
          principal: active,
          space: SPACE,
          tool: "jobs.respond",
          input: { jobId: job.id, requestId, reason: "The booking specifies these details.", ...input },
        });
      await answer("apr_room", { answer: "Garden" });
      expect(pending()).toEqual(["apr_book", "apr_size"]);
      await answer("apr_size", { action: "accept", content: { guests: 3 } });
      expect(live.answers).toEqual([
        { requestId: "apr_room", answer: { kind: "question", answer: "Garden" } },
        { requestId: "apr_size", answer: { kind: "elicitation", action: "accept", content: { guests: 3 } } },
      ]);
      expect(pending()).toEqual(["apr_book"]);
      live.emit({
        kind: "question.asked",
        data: { questionId: "apr_time", text: "When?", allowFreeText: true },
      });
      await settle();
      await send(session(by.id));
      expect(live.declined).toEqual(["apr_time"]);
      expect(pending()).toEqual(["apr_book"]);
    },
  );

  it.each(["allow", "deny", "forbidden", "conflict"])(
    "applies the usual Director rules during speech: %s",
    async (decision) => {
      const { jobs, registry, job, harness, events } = await waiting({
        mayChangePermissionMode: () => true,
        directorMayAnswer: ({ requestId, optionId }) => {
          expect(requestId).toBe("apr_1");
          expect(optionId).toBe(decision === "deny" ? "deny" : "allow");
          if (decision === "forbidden" || decision === "conflict")
            return { allowed: false, code: decision, message: "Person must answer or wait." };
          return { allowed: true, startedByDirector: true };
        },
      });
      const by = { type: "person", id: "usr_admin" } as const;
      const source = await jobs.start({
        owner: "usr_admin",
        createdBy: by,
        message: { text: "Check the build", attachments: [] },
      });
      await settle();
      harness.last.reply("The build needs approval.");
      await settle();
      await jobs.send(source.id, { text: "Check the request.", attachments: [] }, by, { spoken: true });
      await settle();
      expect(jobs.isSpokenTurn(source.id)).toBe(true);
      const active = { ...director, jobId: source.id };
      const optionId = decision === "deny" ? "deny" : "allow";
      const respond = (reason?: string) =>
        registry.call({
          principal: active,
          tool: "jobs.respond",
          space: SPACE,
          input: { jobId: job.id, requestId: "apr_1", optionId, reason },
        });
      await expect(respond()).rejects.toMatchObject({ code: "invalid_input" });
      const reason = "I checked the requested cleanup.";
      if (decision === "forbidden" || decision === "conflict") {
        await expect(respond(reason)).rejects.toMatchObject({ code: decision });
        expect(jobs.get(job.id).status).toBe("waiting");
        return;
      }
      await expect(respond(reason)).resolves.toEqual({ ok: true });
      const resolved = events.read(job.id, 0, 100).events.find((e) => e.kind === "approval.resolved");
      expect(resolved?.data).toMatchObject({ optionId, director: { jobId: source.id, reason } });
      await expect(
        registry.call({
          principal: active,
          tool: "jobs.setPermissionMode",
          space: SPACE,
          input: { jobId: job.id, mode: "approve" },
        }),
      ).resolves.toMatchObject({ ok: true, permissionMode: "approve" });
    },
  );

  it("checks live delegation for desktop sharing and only grants the active turn", async () => {
    let enabled = false;
    const built = build({
      directorMayAnswer: (call) =>
        directorMayAnswer(
          {
            pending: (_, id, request) => built.jobs.pendingRequest(id, request),
            job: (_, id) => built.jobs.get(id),
            delegateJobDecisions: () => enabled,
            answerAfterMinutes: () => 0,
            viewing: () => false,
          },
          call,
        ),
    });
    const { jobs, db, registry } = built;
    const job = await jobs.start({
      owner: "usr_admin",
      createdBy: { type: "person", id: "usr_admin" },
      message: { text: "Inspect the desktop", attachments: [] },
    });
    await settle();
    const result = jobs.ask(job.id, {
      server: "desktop",
      mode: "form",
      title: "Allow desktop control?",
      message: "Share this turn?",
      requestedSchema: {
        type: "object",
        properties: { allow: { type: "boolean" }, rememberForJob: { type: "boolean" } },
        required: ["allow"],
      },
    });
    await settle();
    const requestId = db.get<{ id: string }>("select id from pending_requests where job_id = ?", [
      job.id,
    ])?.id;
    const reply = (content: Record<string, boolean>) =>
      registry.call({
        principal: director,
        tool: "jobs.respond",
        space: SPACE,
        input: {
          jobId: job.id,
          requestId,
          action: "accept",
          content,
          reason: "The requested inspection needs the desktop.",
        },
      });
    await expect(reply({ allow: true })).rejects.toMatchObject({ code: "forbidden" });
    enabled = true;
    await expect(reply({ allow: true, rememberForJob: true })).rejects.toMatchObject({ code: "forbidden" });
    await expect(reply({ allow: true })).resolves.toEqual({ ok: true });
    await expect(result).resolves.toMatchObject({ action: "accept", content: { allow: true } });
  });

  it("answers an open job question as Director and records the reason", async () => {
    const { jobs, registry, db, harness } = build();
    const job = await jobs.start({
      owner: "usr_admin",
      createdBy: { type: "person", id: "usr_admin" },
      message: { text: "Export a PDF", attachments: [] },
    });
    await settle();
    harness.last.emit({
      kind: "question.asked",
      data: { questionId: "apr_format", text: "Which format?", allowFreeText: true },
    });
    await settle();
    const reason = "The user specified PDF.";
    await registry.call({
      principal: director,
      tool: "jobs.respond",
      space: SPACE,
      input: { jobId: job.id, requestId: "apr_format", answer: "PDF", reason },
    });
    const row = db.get<{ data: string }>(
      "select data from job_events where job_id = ? and kind = 'question.answered'",
      [job.id],
    );
    expect(JSON.parse(row?.data ?? "{}")).toMatchObject({
      answer: "PDF",
      director: { jobId: director.jobId, reason },
    });
  });

  it("needs a reason, and records it with the answer as the person's", async () => {
    const { respond, db, job } = await waiting();
    await expect(respond({})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(respond({ reason: "It only removes build output." })).resolves.toEqual({ ok: true });
    const row = db.get<{ data: string }>(
      "select data from job_events where job_id = ? and kind = 'approval.resolved'",
      [job.id],
    );
    expect(JSON.parse(row?.data ?? "{}")).toMatchObject({
      optionId: "allow",
      by: { type: "person", id: "usr_admin" },
      director: { jobId: "job_director", reason: "It only removes build output." },
    });
  });

  it("is refused when the Director module says it may not answer yet", async () => {
    const { respond } = await waiting({
      directorMayAnswer: () => ({ allowed: false, code: "conflict", message: "Wait 9 more minutes." }),
    });
    await expect(respond({ reason: "Looks safe." })).rejects.toMatchObject({
      code: "conflict",
      message: "Wait 9 more minutes.",
    });
  });
});

describe("cross-space attachment staging in jobs.start and jobs.send", () => {
  const DIR_SPACE = "spc_director";
  const DEV_SPACE = "spc_dev";

  function setupStaging(vmLauncher?: FakeLauncher) {
    const root = mkdtempSync(join(tmpdir(), "tp-job-attach-"));
    const folders = {
      [DIR_SPACE]: join(root, "director"),
      [DEV_SPACE]: join(root, "dev"),
    };
    mkdirSync(join(folders[DIR_SPACE], ".jobs", "uploads", "batch_1"), { recursive: true });
    mkdirSync(join(folders[DIR_SPACE], "docs"), { recursive: true });
    mkdirSync(folders[DEV_SPACE], { recursive: true });
    const pdfBytes = Buffer.from("%PDF-1.7 fictional invoice data");
    writeFileSync(join(folders[DIR_SPACE], ".jobs", "uploads", "batch_1", "invoice.pdf"), pdfBytes);
    writeFileSync(join(folders[DIR_SPACE], "docs", "spec.md"), "# Spec v1\n");

    const db = Database.openMemory("space");
    const hub = new Hub();
    const harness = new FakeHarness("pi");
    const events = new JobEventStore(db, DEV_SPACE, hub);
    const jobs = new JobService({
      spaceId: DEV_SPACE,
      db,
      events,
      hub,
      settings: {
        defaultHarnessModel: () => ({ harness: "pi", model: null }),
        permissionMode: () => undefined,
        concurrentLimit: () => 4,
        idleTimeoutMs: () => 600_000,
      },
      adapter: (id) =>
        vmHarnesses ? vmHarnesses.adapters(DEV_SPACE).get(id) : id === "pi" ? harness : undefined,
      launchFor: async (job) => ({
        spaceId: DEV_SPACE,
        jobId: job.id,
        user: "space-runner",
        workdir: job.workdir,
        permissionMode: job.permissionMode,
        env: {},
        files: [],
        mcp: { url: "http://turnpanel.internal/mcp", token: "tp_job_x" },
        spaceRuntime: "vm",
        launcher: vmLauncher ?? {
          start: async () => Promise.reject(new Error("unused")),
          writeFile: async () => {},
        },
        home: "/home/x",
      }),
      isSpaceAdmin: () => false,
    });

    const facts = new FakeFacts()
      .person("usr_admin", "admin")
      .director(DIR_SPACE, "usr_admin")
      .space(DEV_SPACE)
      .member("usr_admin", DEV_SPACE, "admin");
    const broker = new Broker(facts);
    const registry = new ToolRegistry(broker, new MemoryAudit(), TOOLS);
    const vmHarnesses = vmLauncher
      ? composeHarnesses({
          registry,
          onHost: () => false,
          space: () => ({ db, jobs }),
          modelsUrl: () => "http://models.turnpanel.internal",
          models: { piModels: () => () => [] },
          layout: {},
        } as unknown as Parameters<typeof composeHarnesses>[0])
      : undefined;
    const files = new SpaceFiles({
      folder: (id) => (folders as Record<string, string>)[id] as string,
      mounts: () => [],
      guest: () => undefined,
      linuxUser: () => "m-admin",
    });
    registerFileTools(registry, {
      files,
      mayWriteSpace: (principal, spaceId, path) =>
        broker.decide(principal, fileTools.filesWrite, spaceId, { path, encoding: "utf8", makeDirs: false }),
    });
    registerJobTools(registry, {
      space: () => ({ jobs, events }),
      mayChangePermissionMode: () => true,
    });
    const director: Principal = {
      caller: "director",
      personId: "usr_admin",
      directorSpaceId: DIR_SPACE,
      jobId: "job_director",
      spaces: "all",
      origin: "internal",
    };
    return { registry, folders, pdfBytes, director, events, jobs };
  }

  it("sends staged image bytes on the composed VM Pi prompt and steer RPCs", async () => {
    const launcher = new FakeLauncher();
    launcher.prepare = (process) => {
      process.onWrite = (record) =>
        process.emit({ type: "response", id: record.id, command: record.type, success: true, data: {} });
    };
    const { registry, folders, director, jobs, events } = setupStaging(launcher);
    try {
      const path = "/space/.jobs/uploads/batch_1/photo.png";
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
        "base64",
      );
      writeFileSync(join(folders[DIR_SPACE], ".jobs/uploads/batch_1/photo.png"), png);
      writeFileSync(join(folders[DEV_SPACE], "ordinary.png"), png);
      const message = {
        text: "Describe",
        attachments: [
          { path, fromSpace: DIR_SPACE },
          { path: "/space/.jobs/uploads/batch_1/invoice.pdf", fromSpace: DIR_SPACE },
          { path: "/space/.jobs/uploads/batch_1/missing.png" },
          { path: "/space/ordinary.png" },
        ],
      };
      const invoke = (tool: string, input: unknown) =>
        registry.call({ tool, input, principal: director, space: DEV_SPACE });
      const job = (await invoke("jobs.start", { harness: "pi", message })) as { id: string };
      await settle();
      const started = events.read(job.id, 0, 50).events.find((e) => e.kind === "message.user");
      expect(started?.data.attachments.find((a) => a.path === "/space/ordinary.png")?.bytes).toBe(png.length);
      await expect(
        invoke("jobs.send", {
          jobId: job.id,
          message: { text: "Describe", attachments: [{ path: "/space/.system/test.png" }] },
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(launcher.starts[0]?.argv[0]).toBe("pi");
      expect(await invoke("jobs.send", { jobId: job.id, message })).toEqual({ delivered: "steer" });
      for (const type of ["prompt", "steer"]) {
        const rpc = launcher.processes[0]?.written.find((r) => r.type === type);
        expect(rpc?.images).toEqual([{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
        expect(rpc?.message).toContain("invoice.pdf");
        expect(rpc?.message).toContain("missing.png");
      }
    } finally {
      await jobs.closeAll();
    }
  });

  it("auto-stages Director chat uploads into the target space, keeps Director's copy intact, and reuses identical files without duplicates", async () => {
    const { registry, folders, pdfBytes, director, events } = setupStaging();

    // Director omits fromSpace for an upload in its own space, and accidentally lists it twice.
    const first = (await registry.call({
      principal: director,
      tool: "jobs.start",
      space: DEV_SPACE,
      input: {
        message: {
          text: "Extract line items from this invoice.",
          attachments: [
            { path: "/space/.jobs/uploads/batch_1/invoice.pdf" },
            { path: "/space/.jobs/uploads/batch_1/invoice.pdf", fromSpace: DIR_SPACE },
          ],
        },
      },
    })) as { id: string };

    const devCopy = join(folders[DEV_SPACE], ".jobs", "uploads", "batch_1", "invoice.pdf");
    expect(readFileSync(devCopy)).toEqual(pdfBytes);
    // Director's own copy remains intact so Director chat previews stay unbroken.
    expect(readFileSync(join(folders[DIR_SPACE], ".jobs", "uploads", "batch_1", "invoice.pdf"))).toEqual(
      pdfBytes,
    );

    const firstMsg = events.read(first.id, 0, 50).events.find((e) => e.kind === "message.user");
    expect(firstMsg?.data).toMatchObject({
      text: "Extract line items from this invoice.",
      attachments: [
        {
          name: "invoice.pdf",
          mime: "application/pdf",
          bytes: pdfBytes.length,
          path: "/space/.jobs/uploads/batch_1/invoice.pdf",
        },
      ],
    });

    // Re-attaching the same upload on jobs.send reuses the single copy in DEV_SPACE (zero duplicates).
    await registry.call({
      principal: director,
      tool: "jobs.send",
      space: DEV_SPACE,
      input: {
        jobId: first.id,
        message: {
          text: "Double check totals on the same PDF.",
          attachments: [{ path: "/space/.jobs/uploads/batch_1/invoice.pdf", fromSpace: DIR_SPACE }],
        },
      },
    });
    expect(readdirSync(join(folders[DEV_SPACE], ".jobs", "uploads"))).toEqual(["batch_1"]);
  });

  it("stages non-upload files into a shared slot, reuses unchanged files, and allocates a fresh slot when the source changes", async () => {
    const { registry, folders, director, events } = setupStaging();

    const j1 = (await registry.call({
      principal: director,
      tool: "jobs.start",
      space: DEV_SPACE,
      input: {
        message: {
          text: "Read spec v1",
          attachments: [{ path: "/space/docs/spec.md", fromSpace: DIR_SPACE }],
        },
      },
    })) as { id: string };
    const j2 = (await registry.call({
      principal: director,
      tool: "jobs.start",
      space: DEV_SPACE,
      input: {
        message: {
          text: "Also read spec v1",
          attachments: [{ path: "/space/docs/spec.md", fromSpace: DIR_SPACE }],
        },
      },
    })) as { id: string };

    const p1 = events.read(j1.id, 0, 50).events.find((e) => e.kind === "message.user")?.data.attachments[0];
    const p2 = events.read(j2.id, 0, 50).events.find((e) => e.kind === "message.user")?.data.attachments[0];
    expect(p1?.path).toBe(p2?.path);
    expect(p1?.mime).toBe("text/markdown");

    // Edit source spec.md: staging creates a fresh batch without overwriting the earlier job's copy.
    writeFileSync(join(folders[DIR_SPACE], "docs", "spec.md"), "# Spec v2\n");
    const j3 = (await registry.call({
      principal: director,
      tool: "jobs.start",
      space: DEV_SPACE,
      input: {
        message: {
          text: "Read spec v2",
          attachments: [{ path: "/space/docs/spec.md", fromSpace: DIR_SPACE }],
        },
      },
    })) as { id: string };
    const p3 = events.read(j3.id, 0, 50).events.find((e) => e.kind === "message.user")?.data.attachments[0];
    expect(p1?.path).toBeDefined();
    expect(p3?.path).toBeDefined();
    expect(p3?.path).not.toBe(p1?.path);
    expect(readFileSync(join(folders[DEV_SPACE], (p1?.path ?? "").slice("/space/".length)), "utf8")).toBe(
      "# Spec v1\n",
    );
    expect(readFileSync(join(folders[DEV_SPACE], (p3?.path ?? "").slice("/space/".length)), "utf8")).toBe(
      "# Spec v2\n",
    );
  });

  it("refuses cross-space attachment staging from a single-space job token", async () => {
    const { registry, jobs } = setupStaging();
    const parent = await jobs.start({
      owner: "usr_admin",
      createdBy: { type: "person", id: "usr_admin" },
      message: { text: "Parent job", attachments: [] },
    });
    const jobToken: Principal = {
      caller: "job",
      spaces: [DEV_SPACE],
      jobId: parent.id,
      origin: "internal",
    };
    await expect(
      registry.call({
        principal: jobToken,
        tool: "jobs.start",
        space: DEV_SPACE,
        input: {
          message: {
            text: "Steal Director file",
            attachments: [{ path: "/space/.jobs/uploads/batch_1/invoice.pdf", fromSpace: DIR_SPACE }],
          },
        },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});
