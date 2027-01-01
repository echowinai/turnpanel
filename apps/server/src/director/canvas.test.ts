import {
  type DirectorStatus,
  type DirectorWorkItem,
  type InboxTask,
  type OutcomeSummary,
  TOOLS,
} from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { directorOf, FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { CanvasStore } from "./canvas.js";
import { buildCanvasLiveBindings } from "./canvas-live.js";
import { registerCanvasTools } from "./canvas-tools.js";

const sessionPrincipal = session("usr_sam");
const directorPrincipal = directorOf("usr_sam", "job_director", "owner");

const sampleStatus: DirectorStatus = {
  available: true,
  enabled: true,
  setUp: true,
  name: "Director",
  state: "idle",
  spaceId: "spc_director",
  jobId: "job_director",
  harness: "codex",
  model: "gpt-6.2-sol",
  modelOptions: {},
  permissionMode: "ask",
  usage: { totalTokens: 42_000, monthTokens: 12_000, partial: false },
  budget: { capUsd: 100, spentUsd: 24.5, periodStart: "2026-12-01T00:00:00.000Z" },
  heartbeatMinutes: 60,
  answerAfterMinutes: 10,
  attention: 1,
};

const sampleWork: DirectorWorkItem[] = [
  {
    jobId: "job_api",
    spaceId: "spc_atlas",
    spaceName: "Atlas",
    title: "Refactor API routes",
    status: "running",
    harness: "codex",
    model: "gpt-6.2-sol",
    background: false,
    createdAt: "2026-12-14T10:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
    waiting: [],
    lastMessage: "Updating handlers and tests.",
  },
  {
    jobId: "job_ui",
    spaceId: "spc_atlas",
    spaceName: "Atlas",
    title: "Verify UI layout",
    status: "waiting",
    harness: "claude-code",
    model: "claude-opus-4-6",
    background: false,
    createdAt: "2026-12-14T10:05:00.000Z",
    updatedAt: "2026-12-14T12:05:00.000Z",
    waiting: [
      {
        jobId: "job_ui",
        requestId: "req_1",
        kind: "question",
        text: "Approve final layout?",
      },
    ],
    lastMessage: "Waiting on design check.",
  },
];

const sampleOutcomes: OutcomeSummary[] = [
  {
    id: "out_1",
    title: "Grow signups by 20",
    description: "Weekly signup lift",
    status: "active",
    spaceIds: ["spc_atlas"],
    metricName: "Signups",
    metricUnit: "users",
    direction: "increase",
    baselineValue: 100,
    currentValue: 110,
    targetValue: 120,
    measureMode: "manual",
    measureSpec: "Weekly dashboard check",
    checkIntervalMinutes: 1440,
    nextCheckAt: "2026-12-15T12:00:00.000Z",
    deadlineAt: null,
    budgetUsd: 50,
    boundaries: "No unapproved posts",
    context: null,
    autonomy: "propose_each_cycle",
    stalledCycles: 0,
    maxStalledCycles: 3,
    latestCycle: null,
    recentMeasurements: [],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-14T12:00:00.000Z",
  },
];

const sampleInbox: InboxTask[] = [
  {
    id: "itk_1",
    personId: "usr_sam",
    title: "Approve launch date",
    description: "Confirm Thursday vs Friday window.",
    kind: "decision",
    priority: "urgent",
    status: "needs_action",
    response: null,
    spaceId: "spc_atlas",
    jobId: null,
    outcomeId: "out_1",
    linkRoute: "/director",
    dueAt: null,
    createdBy: "director",
    createdAt: "2026-12-14T11:00:00.000Z",
    updatedAt: "2026-12-14T11:00:00.000Z",
    resolvedAt: null,
  },
];

function setup() {
  const db = Database.openMemory("space");
  const now = new Date("2026-12-15T06:00:00.000Z");
  const store = new CanvasStore(db, () => now);
  const facts = new FakeFacts().person("usr_sam", "owner").director("spc_director", "usr_sam");
  const registry = new ToolRegistry(new Broker(facts), new MemoryAudit(), TOOLS);
  let changedCalls = 0;
  const interactions: { action: string; summary: string; stateUpdated: boolean }[] = [];

  const live = buildCanvasLiveBindings({
    status: sampleStatus,
    workItems: sampleWork,
    overviewSpaces: [
      {
        id: "spc_atlas",
        name: "Atlas",
        status: "running",
        resources: [
          { kind: "services", id: "svc_web", name: "web", status: "running" },
          { kind: "services", id: "svc_worker", name: "worker", status: "failed", detail: "Exit code 1" },
        ],
        unavailable: [],
        more: [],
        counts: { jobs: 2, services: 2, apps: 1, automations: 1, skills: 3 },
      },
    ],
    outcomes: sampleOutcomes,
    inboxTasks: sampleInbox,
    planMarkdown: "# To do\n- [x] Ship API\n- [ ] Verify Canvas\n",
    now,
  });

  registerCanvasTools(registry, {
    store: () => store,
    live: async () => live,
    changed: () => {
      changedCalls += 1;
    },
    interacted: (_personId, ev) => {
      interactions.push({ action: ev.action, summary: ev.summary, stateUpdated: ev.stateUpdated });
    },
  });

  return { db, store, registry, live, getChanged: () => changedCalls, interactions };
}

describe("Director Canvas", () => {
  it("builds valid $live bindings even when every collection is empty", () => {
    const emptyLive = buildCanvasLiveBindings({
      status: sampleStatus,
      workItems: [],
      overviewSpaces: [],
      outcomes: [],
      inboxTasks: [],
      now: new Date("2026-12-15T06:00:00.000Z"),
    });
    expect(emptyLive.work.activeCount).toBe(0);
    expect(emptyLive.work.statusChart.length).toBeGreaterThanOrEqual(1);
    expect(emptyLive.systems.nominal).toBe(true);
    expect(emptyLive.systems.spaceChart.length).toBeGreaterThanOrEqual(1);
    expect(emptyLive.outcomes.progressChart.length).toBeGreaterThanOrEqual(1);
    expect(emptyLive.plan.progressRatio).toBe(0);
  });

  it("strips raw markdown from $live work items and filters activeListItems cleanly", () => {
    const baseWork = sampleWork[0];
    if (!baseWork) throw new Error("missing sample work");
    const live = buildCanvasLiveBindings({
      status: sampleStatus,
      workItems: [
        {
          ...baseWork,
          waiting: [
            {
              jobId: "job_api",
              requestId: "req_2",
              kind: "question",
              text: "Approve **[PR #99](https://example.org)** in `/space/app`?",
            },
          ],
        },
        {
          ...baseWork,
          jobId: "job_done",
          title: "Finished cleanup",
          status: "completed",
          waiting: [],
        },
      ],
      overviewSpaces: [],
      outcomes: [],
      inboxTasks: [],
      now: new Date("2026-12-15T06:00:00.000Z"),
    });
    expect(live.work.activeListItems).toHaveLength(1);
    expect(live.work.activeListItems[0]?.detail).not.toContain("**");
    expect(live.work.activeListItems[0]?.detail).not.toContain("https://");
    expect(live.work.activeListItems[0]?.detail).not.toContain("`");
    expect(live.work.listItems).toHaveLength(2);
  });

  it("sets, reads, patches, and clears a live Canvas without persisting $live into SQLite", async () => {
    const { registry, store, getChanged } = setup();

    const setRes = (await registry.call({
      tool: "canvas.set",
      principal: directorPrincipal,
      input: {
        title: "Mission Control",
        subtitle: "Wave 1 live pulse",
        icon: "🧭",
        focus: true,
        surface: {
          version: 1,
          layout: "tiled",
          icon: "🧭",
          data: { phase: "Wave 1", filter: "all" },
          root: {
            type: "stack",
            children: [
              {
                type: "pane",
                span: 6,
                children: [
                  {
                    type: "metric",
                    label: "Active work",
                    value: "$live.work.activeCount",
                    change: "$live.work.statusSummary",
                    tone: "$live.work.healthTone",
                  },
                  { type: "text", id: "work_note", variant: "hint", text: "$live.work.statusSummary" },
                ],
              },
              {
                type: "pane",
                span: 6,
                children: [
                  {
                    type: "metric",
                    label: "Systems",
                    value: "$live.systems.healthLabel",
                    tone: "$live.systems.healthTone",
                  },
                ],
              },
              {
                type: "pane",
                id: "phase_pane",
                title: "$phase",
                span: 12,
                children: [
                  { type: "progress", label: "Plan", value: "$live.plan.progressRatio" },
                  { type: "list", items: "$live.work.listItems" },
                  { type: "chart", title: "Work mix", variant: "donut", items: "$live.work.statusChart" },
                ],
              },
            ],
          },
        },
      },
    })) as { revision: number; units: number; focused: boolean };

    expect(setRes.revision).toBe(1);
    expect(setRes.focused).toBe(true);
    expect(setRes.units).toBeGreaterThan(5);
    expect(getChanged()).toBe(1);

    // Persisted surface data must NOT contain the injected `live` namespace.
    const stored = store.get();
    expect(stored?.surface.data).toEqual({ phase: "Wave 1", filter: "all" });

    // `canvas.get` omits `live` by default (token-lean) and includes it when requested.
    const lean = (await registry.call({
      tool: "canvas.get",
      principal: directorPrincipal,
      input: { includeBindings: true },
    })) as { canvas: { title: string } | null; live?: unknown; bindings?: Record<string, string> };
    expect(lean.canvas?.title).toBe("Mission Control");
    expect(lean.live).toBeUndefined();
    expect(lean.bindings?.["$live.work"]).toContain("activeCount");

    const full = (await registry.call({
      tool: "canvas.get",
      principal: sessionPrincipal,
      input: { includeLive: true },
    })) as {
      live?: {
        work: { activeCount: number };
        systems: { failingCount: number };
        plan: { progressRatio: number };
      };
    };
    expect(full.live?.work.activeCount).toBe(2);
    expect(full.live?.systems.failingCount).toBe(1);
    expect(full.live?.plan.progressRatio).toBe(0.5);

    // Patch updates custom state without dropping `$live.*` bindings.
    const patchRes = (await registry.call({
      tool: "canvas.patch",
      principal: directorPrincipal,
      input: {
        focus: false,
        patch: {
          data: { phase: "Wave 2: Verification" },
          units: {
            phase_pane: { badge: "Live", badgeTone: "success" },
            work_note: { weight: "medium", size: "ui" },
          },
        },
      },
    })) as { revision: number };
    expect(patchRes.revision).toBe(2);
    expect(store.get()?.surface.root).toMatchObject({
      children: expect.arrayContaining([
        expect.objectContaining({
          children: expect.arrayContaining([
            expect.objectContaining({
              id: "work_note",
              text: "$live.work.statusSummary",
              variant: "hint",
              weight: "medium",
              size: "ui",
            }),
          ]),
        }),
      ]),
    });
    expect(store.get()?.surface.data).toEqual({ phase: "Wave 2: Verification", filter: "all" });
    expect(store.get()?.focus).toBe(false);

    // Rejects invalid `$live.*` paths and reserved `live` key.
    await expect(
      registry.call({
        tool: "canvas.patch",
        principal: directorPrincipal,
        input: { patch: { data: { live: { fake: true } } } },
      }),
    ).rejects.toThrow(/reserved/);

    await expect(
      registry.call({
        tool: "canvas.set",
        principal: directorPrincipal,
        input: {
          title: "Broken",
          surface: {
            version: 1,
            root: { type: "text", text: "$live.work.nonexistentField" },
          },
        },
      }),
    ).rejects.toThrow(/points at nothing/);

    await registry.call({ tool: "canvas.clear", principal: directorPrincipal, input: {} });
    expect(store.get()).toBeNull();
  });

  it("handles repeatable Canvas interactions, instant set_<key> / update_state patches, and wakes Director", async () => {
    const { registry, store, interactions } = setup();

    await registry.call({
      tool: "canvas.set",
      principal: directorPrincipal,
      input: {
        title: "Interactive Workspace",
        surface: {
          version: 1,
          data: { scope: "all", note: "Initial" },
          root: {
            type: "stack",
            children: [
              {
                type: "choice",
                name: "scope",
                action: "set_scope",
                options: [
                  { value: "all", label: "All spaces" },
                  { value: "atlas", label: "Atlas only" },
                ],
              },
              {
                type: "button",
                label: "Launch Wave 2",
                action: "launch_wave_2",
                variant: "primary",
              },
              {
                type: "fields",
                children: [
                  { type: "input", name: "note", label: "Status note", value: "$note" },
                  { type: "button", label: "Save note", action: "update_state", submit: true },
                ],
              },
            ],
          },
        },
      },
    });

    // 1. Instant state action (`set_scope`) updates `surface.data.scope` and wakes Director.
    const r1 = (await registry.call({
      tool: "canvas.interact",
      principal: sessionPrincipal,
      input: { outcome: { kind: "action", action: "set_scope", value: "atlas" } },
    })) as { ok: boolean; stateUpdated: boolean; revision: number; summary: string };
    expect(r1.ok).toBe(true);
    expect(r1.stateUpdated).toBe(true);
    expect(r1.revision).toBe(2);
    expect(store.get()?.surface.data).toEqual({ scope: "atlas", note: "Initial" });

    // 2. Domain action (`launch_wave_2`) is repeatable and wakes Director without mutating data.
    const r2 = (await registry.call({
      tool: "canvas.interact",
      principal: sessionPrincipal,
      input: { outcome: { kind: "action", action: "launch_wave_2" } },
    })) as { ok: boolean; stateUpdated: boolean; summary: string };
    expect(r2.ok).toBe(true);
    expect(r2.stateUpdated).toBe(false);
    expect(r2.summary).toContain("Launch Wave 2");

    // 3. Form `update_state` merges values directly into `surface.data`.
    const r3 = (await registry.call({
      tool: "canvas.interact",
      principal: sessionPrincipal,
      input: { outcome: { kind: "form", action: "update_state", values: { note: "Ready to ship" } } },
    })) as { ok: boolean; stateUpdated: boolean; revision: number };
    expect(r3.stateUpdated).toBe(true);
    expect(r3.revision).toBe(3);
    expect(store.get()?.surface.data).toEqual({ scope: "atlas", note: "Ready to ship" });
    expect(interactions.map((i) => i.action)).toEqual(["set_scope", "launch_wave_2", "update_state"]);

    // 4. Unknown action is rejected.
    await expect(
      registry.call({
        tool: "canvas.interact",
        principal: sessionPrincipal,
        input: { outcome: { kind: "action", action: "does_not_exist" } },
      }),
    ).rejects.toThrow(/no control/);
  });
});
