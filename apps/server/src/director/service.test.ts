import {
  ApiError,
  type directorTools,
  type Job,
  type PersonRef,
  readSystemNote,
  type SystemNote,
  type WorkspaceRole,
} from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { inputHash } from "../registry/director-rule.js";
import type { SpaceRecord } from "../spaces/space-store.js";
import { Database } from "../storage/database.js";
import { type DirectorJobs, DirectorService, type OpenConfirm } from "./service.js";
import { DirectorStore } from "./store.js";

const PERSON = "usr_01jdirectortestaaaaaaaaaaaa";

class FakeJobs implements DirectorJobs {
  jobs = new Map<string, Job>();
  started: { harness?: string | undefined; model?: string | undefined; title?: string | undefined }[] = [];
  startedMessages: string[] = [];
  notes: { jobId: string; note: SystemNote }[] = [];
  ended: string[] = [];
  switched: string[] = [];
  models: string[] = [];
  modes: string[] = [];
  private n = 0;

  async start(input: Parameters<DirectorJobs["start"]>[0]): Promise<Job> {
    const id = `job_${++this.n}`;
    const job = {
      id,
      title: input.title ?? "",
      harness: input.harness ?? "pi",
      model: input.model ?? null,
      ownerId: input.owner,
      status: "idle",
      archivedAt: null,
    } as unknown as Job;
    this.jobs.set(id, job);
    this.started.push({ harness: input.harness, model: input.model, title: input.title });
    this.startedMessages.push(input.message.text);
    return job;
  }
  get(jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error("no job");
    return job;
  }
  async archive(jobId: string, _by: PersonRef, _restore: boolean): Promise<Job> {
    const job = { ...this.get(jobId), archivedAt: "2026-12-11T00:00:00.000Z" } as Job;
    this.jobs.set(jobId, job);
    return job;
  }
  async switchHarness(jobId: string, harness: string): Promise<Job> {
    this.switched.push(harness);
    return this.get(jobId);
  }
  async setModel(_jobId: string, model: string): Promise<void> {
    this.models.push(model);
  }
  async setPermissionMode(_jobId: string, mode: string) {
    this.modes.push(mode);
    return { applies: "now" as const, changed: true };
  }
  deliverNote(jobId: string, note: SystemNote): void {
    this.notes.push({ jobId, note });
  }
  async endProcess(jobId: string): Promise<void> {
    this.ended.push(jobId);
  }
}

function setup(
  opts: {
    role?: WorkspaceRole | undefined;
    codexInstalled?: boolean;
    host?: boolean;
    org?: boolean;
    spent?: { usd: number };
    onboardingOverview?: (personId: string) => Promise<directorTools.OverviewSpace[]>;
  } = {},
) {
  const told: { kind: string; title: string }[] = [];
  const db = Database.openMemory("cluster");
  const store = new DirectorStore(db, () => new Date("2026-12-11T10:00:00Z"));
  const jobs = new FakeJobs();
  const spaces = new Map<string, SpaceRecord>();
  const state = { role: "role" in opts ? opts.role : ("admin" as WorkspaceRole | undefined) };
  const confirms: OpenConfirm[] = [];
  const closed: { requestId: string; outcome: string }[] = [];
  const ran: { tool: string; input: unknown; caller: string }[] = [];
  const destroyed: string[] = [];
  let made = 0;
  const service = new DirectorService({
    store,
    nodeId: "node_a",
    space: (id) => spaces.get(id),
    createSpace: (personId) => {
      made++;
      const space = {
        id: `spc_${made}`,
        name: "Director",
        kind: "director",
        homeNodeId: "node_a",
        ownerPersonId: personId,
      } as unknown as SpaceRecord;
      spaces.set(space.id, space);
      return space;
    },
    bringUp: async () => {},
    destroySpace: async (space) => {
      destroyed.push(space.id);
      spaces.delete(space.id);
    },
    jobs: () => jobs,
    workspaceRole: () => state.role,
    hostAccess: () => opts.host !== false,
    organizationOn: () => opts.org !== false,
    personName: () => "Sam Rivera",
    installed: (_space, harness) =>
      harness === "pi" || harness === "claude-code" || (opts.codexInstalled === true && harness === "codex"),
    openRequests: () => 0,
    openConfirms: () => confirms.filter((c) => !closed.some((x) => x.requestId === c.requestId)),
    closeConfirm: (_s, _j, requestId, outcome) => {
      closed.push({ requestId, outcome });
    },
    runConfirmed: async ({ principal, tool, input }) => {
      ran.push({ tool, input, caller: principal.caller });
      if (tool === "spaces.delete") throw new ApiError("conflict", "boom");
      return { ok: true };
    },
    clock: () => new Date("2026-12-11T10:00:00Z"),
    spentUsd: () => opts.spent?.usd ?? 0,
    ...(opts.onboardingOverview ? { onboardingOverview: opts.onboardingOverview } : {}),
    notify: (_person, kind, title) => {
      told.push({ kind, title });
    },
  });
  return { service, store, jobs, spaces, state, confirms, closed, ran, destroyed, made: () => made, told };
}

describe("DirectorService budget", () => {
  it("warns once a month at 80% and pauses at the cap, ending only its own turn", async () => {
    const spent = { usd: 70 };
    const t = setup({ spent });
    await t.service.enable(PERSON);
    await t.service.setSettings(PERSON, { budgetUsdMonth: 100 });
    await t.service.checkBudget(PERSON);
    expect(t.told).toEqual([]);

    spent.usd = 81;
    await t.service.checkBudget(PERSON);
    await t.service.checkBudget(PERSON);
    expect(t.told.map((n) => n.title)).toEqual(["Your Director has used 80% of its budget"]);
    expect(t.store.get(PERSON)?.budgetWarnedPeriod).toBe("2026-12");

    spent.usd = 100;
    await t.service.checkBudget(PERSON);
    expect(t.service.status(PERSON)).toMatchObject({ state: "paused", pausedReason: "budget" });
    expect(t.jobs.ended).toEqual(["job_1"]);
    expect(t.told.map((n) => n.kind)).toEqual(["director.budget", "director.budget"]);
    await t.service.checkBudget(PERSON);
    expect(t.told).toHaveLength(2);
    await expect(t.service.resume(PERSON)).rejects.toMatchObject({ code: "conflict" });
  });

  it("does nothing without a cap", async () => {
    const t = setup({ spent: { usd: 1_000 } });
    await t.service.enable(PERSON);
    await t.service.checkBudget(PERSON);
    expect(t.told).toEqual([]);
    expect(t.service.status(PERSON).state).not.toBe("paused");
  });
});

describe("DirectorService", () => {
  it("says why someone can't have a Director", () => {
    expect(setup({ role: "member" }).service.status(PERSON)).toMatchObject({
      available: false,
      unavailableReason: "not_admin",
      state: "off",
    });
    expect(setup({ host: false }).service.status(PERSON).unavailableReason).toBe("host_closed");
    expect(setup({ org: false }).service.status(PERSON).unavailableReason).toBe("organization_off");
  });

  it("turned on makes its space once and one Director job", async () => {
    const t = setup();
    const on = await t.service.enable(PERSON);
    expect(on).toMatchObject({ enabled: true, spaceId: "spc_1", jobId: "job_1", state: "idle" });
    expect(t.jobs.started).toEqual([{ harness: "pi", model: undefined, title: "Director" }]);
    await t.service.disable(PERSON);
    const again = await t.service.enable(PERSON);
    expect(again).toMatchObject({ spaceId: "spc_1", jobId: "job_1" });
    expect(t.made()).toBe(1);
    expect(t.service.current(PERSON, "job_1")).toEqual({ spaceId: "spc_1" });
    expect(t.service.current(PERSON, "job_2")).toBeNull();
    expect(t.service.isDirectorJob("spc_1", "job_1")).toBe(true);
  });

  it("is refused to a member", async () => {
    await expect(setup({ role: "member" }).service.enable(PERSON)).rejects.toThrow(/organization admins/);
  });

  it("starts over with a new job and archives the old one", async () => {
    const t = setup();
    await t.service.enable(PERSON);
    const reset = await t.service.reset(PERSON);
    expect(reset.jobId).toBe("job_2");
    expect(t.jobs.get("job_1").archivedAt).not.toBeNull();
    expect(t.jobs.ended).toContain("job_1");
    expect(t.service.current(PERSON, "job_1")).toBeNull();
  });

  it("keeps public reads through unrelated updates and removes them on revocation", async () => {
    const t = setup();
    const publicReads = [{ spaceId: "spc_alpha", origin: "https://docs.example.org" }];
    expect(t.service.status(PERSON).publicReads).toEqual([]);
    await t.service.setSettings(PERSON, { publicReads: { revision: 0, rules: publicReads } });
    expect((await t.service.setSettings(PERSON, { heartbeatMinutes: 30 })).publicReads).toEqual(publicReads);
    expect(t.service.status("usr_other").publicReads).toEqual([]);
    await t.service.setSettings(PERSON, { publicReads: { revision: 1, rules: [] } });
    await expect(
      t.service.setSettings(PERSON, {
        publicReads: {
          revision: 1,
          rules: [...publicReads, { spaceId: "spc_beta", origin: "https://other.example.org" }],
        },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(t.service.status(PERSON).publicReadsRevision).toBe(2);
    expect(t.service.settings(PERSON)?.publicReads).toEqual([]);
  });

  it("changes harness, model, mode and limits", async () => {
    const t = setup();
    await t.service.enable(PERSON);
    await expect(t.service.setSettings(PERSON, { harness: "codex" })).rejects.toThrow(/isn't installed/);
    const s = await t.service.setSettings(PERSON, {
      harness: "claude-code",
      model: "sonnet",
      permissionMode: "acceptEdits",
      budgetUsdMonth: 40,
      heartbeatMinutes: null,
    });
    expect(t.jobs.switched).toEqual(["claude-code"]);
    expect(t.jobs.models).toEqual(["sonnet"]);
    expect(t.jobs.modes).toEqual(["acceptEdits"]);
    expect(s).toMatchObject({ harness: "claude-code", model: "sonnet", heartbeatMinutes: null });
    expect(s.budget.capUsd).toBe(40);
  });

  it("pauses and resumes", async () => {
    const t = setup();
    await t.service.enable(PERSON);
    expect((await t.service.pause(PERSON)).state).toBe("paused");
    expect(t.jobs.ended).toContain("job_1");
    expect((await t.service.resume(PERSON)).state).toBe("idle");
  });

  it("stops at once when its person stops being an admin, and stays paused when they are again", async () => {
    const t = setup();
    await t.service.enable(PERSON);
    t.state.role = "member";
    await t.service.accessChanged(PERSON);
    expect(t.store.get(PERSON)?.pausedReason).toBe("lost_access");
    expect(t.jobs.ended).toContain("job_1");
    expect(t.service.current(PERSON, "job_1")).toBeNull();
    t.state.role = "admin";
    await t.service.accessChanged(PERSON);
    expect(t.service.status(PERSON)).toMatchObject({ state: "paused", pausedReason: "lost_access" });
    await t.service.resume(PERSON);
    expect(t.service.current(PERSON, "job_1")).toEqual({ spaceId: "spc_1" });
  });

  it("is deleted with its person", async () => {
    const t = setup();
    await t.service.enable(PERSON);
    t.state.role = undefined;
    await t.service.accessChanged(PERSON);
    expect(t.destroyed).toEqual(["spc_1"]);
    expect(t.store.get(PERSON)).toBeUndefined();
  });

  it("stops every Director when the organization turns it off", async () => {
    const t = setup();
    await t.service.enable(PERSON);
    await t.service.organizationChanged(false);
    expect(t.store.get(PERSON)?.pausedReason).toBe("organization");
    await t.service.organizationChanged(true);
    expect(t.store.get(PERSON)?.pausedReason).toBeNull();
  });

  describe("confirm", () => {
    const confirmOf = (tool: string, input: unknown, spaceId?: string): OpenConfirm => ({
      requestId: `apr_${tool}`,
      jobId: "job_1",
      tool,
      ...(spaceId ? { spaceId } : {}),
      summary: `Run ${tool}`,
      input,
      inputHash: inputHash(tool, spaceId, input),
    });

    it("runs exactly the recorded call as the Director and tells it the result", async () => {
      const t = setup();
      await t.service.enable(PERSON);
      t.confirms.push(confirmOf("jobs.delete", { jobId: "job_9" }, "spc_9"));
      const res = await t.service.confirm(PERSON, { requestId: "apr_jobs.delete", allow: true });
      expect(res).toEqual({ ok: true, result: { ok: true } });
      expect(t.ran).toEqual([{ tool: "jobs.delete", input: { jobId: "job_9" }, caller: "director" }]);
      expect(t.closed).toEqual([{ requestId: "apr_jobs.delete", outcome: "approved" }]);
      expect(t.jobs.notes[0]?.note.kind).toBe("director.confirmed");
      expect(t.jobs.notes[0]?.note.agentText).toMatch(/allowed it and it ran/);
    });

    it("reports a failed call back to Director", async () => {
      const t = setup();
      await t.service.enable(PERSON);
      t.confirms.push(confirmOf("spaces.delete", {}, "spc_9"));
      const res = await t.service.confirm(PERSON, { requestId: "apr_spaces.delete", allow: true });
      expect(res.error?.message).toBe("boom");
      expect(t.jobs.notes[0]?.note.agentText).toMatch(/failed/);
    });

    it("refuses a call whose input changed since it was recorded", async () => {
      const t = setup();
      await t.service.enable(PERSON);
      t.confirms.push({ ...confirmOf("jobs.delete", { jobId: "job_9" }), input: { jobId: "job_8" } });
      await expect(t.service.confirm(PERSON, { requestId: "apr_jobs.delete", allow: true })).rejects.toThrow(
        /changed/,
      );
      expect(t.ran).toEqual([]);
      expect(t.closed[0]?.outcome).toBe("superseded");
    });

    it("sends a denial and its note to Director without running anything", async () => {
      const t = setup();
      await t.service.enable(PERSON);
      t.confirms.push(confirmOf("jobs.delete", { jobId: "job_9" }));
      await t.service.confirm(PERSON, { requestId: "apr_jobs.delete", allow: false, note: "Keep it" });
      expect(t.ran).toEqual([]);
      expect(t.closed[0]?.outcome).toBe("declined");
      expect(t.jobs.notes[0]?.note.agentText).toMatch(/declined[\s\S]*Their note: Keep it/);
    });

    it("answers not found for a request that isn't open", async () => {
      const t = setup();
      await t.service.enable(PERSON);
      await expect(t.service.confirm(PERSON, { requestId: "apr_none", allow: true })).rejects.toThrow(
        /isn't open/,
      );
    });
  });
});

describe("DirectorService setup", () => {
  it("prepares the space for setup without turning Director on, and is set up once turned on", async () => {
    const t = setup();
    expect(t.service.status(PERSON)).toMatchObject({ setUp: false, enabled: false, state: "off" });

    const prepared = await t.service.prepare(PERSON);
    expect(prepared).toMatchObject({ setUp: false, enabled: false, state: "off", spaceId: "spc_1" });
    expect(prepared.jobId).toBeUndefined();
    expect(t.jobs.started).toEqual([]);

    // Choices made during setup are kept, and preparing again makes no second space.
    await t.service.setSettings(PERSON, { harness: "claude-code", heartbeatMinutes: 30 });
    await t.service.prepare(PERSON);
    expect(t.made()).toBe(1);

    const on = await t.service.enable(PERSON);
    expect(on).toMatchObject({ setUp: true, enabled: true, spaceId: "spc_1", harness: "claude-code" });
    expect(t.jobs.started).toEqual([{ harness: "claude-code", model: undefined, title: "Director" }]);

    // Turned off later, it stays set up: the page offers Turn on, not setup again.
    expect((await t.service.disable(PERSON)).setUp).toBe(true);
  });

  it("keeps sign-in available after a failed first launch and retries with the chosen harness and mode", async () => {
    const t = setup({ codexInstalled: true });
    await t.service.prepare(PERSON);
    await t.service.setSettings(PERSON, { harness: "codex", permissionMode: "untrusted" });
    const start = t.jobs.start.bind(t.jobs);
    t.jobs.start = async () => {
      throw new ApiError("unavailable", "Sign in", { reason: "auth_required" });
    };
    await expect(t.service.enable(PERSON)).rejects.toThrow("Sign in");
    expect(t.service.status(PERSON)).toMatchObject({ enabled: false, setUp: false, state: "off" });
    // Earlier versions committed these fields before starting the first job.
    t.store.update(PERSON, { enabled: true, setUpAt: "2026-12-10T00:00:00Z" });
    expect(t.service.status(PERSON)).toMatchObject({ enabled: false, setUp: false, state: "off" });
    t.jobs.start = async (input) => {
      expect(input).toMatchObject({ harness: "codex", permissionMode: "untrusted" });
      return start(input);
    };
    expect(await t.service.enable(PERSON)).toMatchObject({ enabled: true, setUp: true, jobId: "job_1" });
    expect(t.made()).toBe(1);
  });

  it("shows setup again on request, keeping the settings and a running Director", async () => {
    const t = setup();
    await t.service.enable(PERSON);
    await t.service.setSettings(PERSON, { heartbeatMinutes: 30 });
    const again = await t.service.restartSetup(PERSON);
    expect(again).toMatchObject({ setUp: false, enabled: true, heartbeatMinutes: 30 });
    expect(t.jobs.ended).toEqual([]);
    // Finishing setup turns nothing on twice: the same job, set up again.
    const done = await t.service.enable(PERSON);
    expect(done).toMatchObject({ setUp: true, enabled: true });
    expect(t.jobs.started).toHaveLength(1);
  });

  it("refuses to prepare for someone who can't have a Director", async () => {
    const t = setup({ role: "member" });
    await expect(t.service.prepare(PERSON)).rejects.toMatchObject({ code: "unavailable" });
    expect(t.made()).toBe(0);
  });
});

describe("DirectorService name", () => {
  it("is Director until named, and a running Director hears its new name", async () => {
    const t = setup();
    expect(t.service.status(PERSON).name).toBe("Director");
    await t.service.enable(PERSON);
    const named = await t.service.setSettings(PERSON, { name: "  Atlas " });
    expect(named.name).toBe("Atlas");
    expect(t.jobs.notes.at(-1)?.note).toMatchObject({
      kind: "director.renamed",
      summary: "Renamed to Atlas",
    });
    expect(t.jobs.notes.at(-1)?.note.agentText).toContain("[quiet]");
    // The same name again says nothing; an empty one goes back to Director.
    await t.service.setSettings(PERSON, { name: "Atlas" });
    expect(t.jobs.notes.filter((n) => n.note.kind === "director.renamed")).toHaveLength(1);
    expect((await t.service.setSettings(PERSON, { name: "" })).name).toBe("Director");
  });

  it("blocks tokens, rename wakes, reset and confirm-allow while paused, and pauses immediately on lowered cap", async () => {
    const spent = { usd: 60 };
    const t = setup({ spent });
    await t.service.enable(PERSON);
    await t.service.pause(PERSON);
    expect(t.service.current(PERSON, "job_1")).toBeNull();
    await t.service.setSettings(PERSON, { name: "Nova" });
    expect(t.jobs.notes.filter((n) => n.note.kind === "director.renamed")).toHaveLength(0);
    await expect(t.service.reset(PERSON)).rejects.toMatchObject({ code: "conflict" });

    // Re-enabling clears a manual pause; lowering budget below spend pauses immediately.
    await t.service.disable(PERSON);
    expect((await t.service.enable(PERSON)).state).toBe("idle");
    const lowered = await t.service.setSettings(PERSON, { budgetUsdMonth: 50 });
    expect(lowered).toMatchObject({ state: "paused", pausedReason: "budget" });
  });
});

describe("DirectorService onboarding assessment", () => {
  it("loads a workspace overview snapshot on first onboarding start, and skips re-onboarding on reset", async () => {
    let overviewCalls = 0;
    const t = setup({
      onboardingOverview: async () => {
        overviewCalls++;
        return [
          {
            id: "spc_ops",
            name: "Operations",
            status: "running",
            resources: [
              { kind: "apps", id: "app_dash", name: "Ops Board", status: "installed" },
              { kind: "services", id: "svc_sync", name: "sync-worker", status: "failed" },
            ],
            unavailable: [],
            more: [],
            counts: { apps: 1, services: 1 },
          },
        ];
      },
    });
    await t.service.prepare(PERSON);
    await t.service.setSettings(PERSON, { name: "Atlas" });
    await t.service.enable(PERSON);

    expect(overviewCalls).toBe(1);
    const firstNote = readSystemNote(t.jobs.startedMessages[0] ?? "");
    expect(firstNote?.kind).toBe("director.started");
    expect(firstNote?.summary).toContain("initial workspace assessment");
    expect(firstNote?.agentText).toContain("Atlas, Sam Rivera's Director");
    expect(firstNote?.agentText).toContain("Operations (spc_ops, running)");
    expect(firstNote?.agentText).toContain("sync-worker [failed]");
    expect(firstNote?.agentText).toContain("memory.save");

    // Start over keeps private memory and does not re-run the onboarding snapshot.
    await t.service.reset(PERSON);
    expect(overviewCalls).toBe(1);
    const resetNote = readSystemNote(t.jobs.startedMessages[1] ?? "");
    expect(resetNote?.kind).toBe("director.started");
    expect(resetNote?.summary).toBe("Director started");
    expect(resetNote?.agentText).toContain("private memory from earlier work is intact");
  });

  it("falls back cleanly when the onboarding snapshot fails so enable never breaks", async () => {
    const t = setup({
      onboardingOverview: async () => {
        throw new Error("remote node unreachable");
      },
    });
    const status = await t.service.enable(PERSON);
    expect(status.enabled).toBe(true);
    const firstNote = readSystemNote(t.jobs.startedMessages[0] ?? "");
    expect(firstNote?.agentText).toContain("Start by calling director.overview");
  });
});
