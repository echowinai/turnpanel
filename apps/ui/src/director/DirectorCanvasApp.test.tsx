import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CanvasLiveBindings, DirectorCanvas } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { DirectorCanvasApp } from "./DirectorCanvasApp";

const sampleLive: CanvasLiveBindings = {
  director: {
    name: "Director",
    state: "idle",
    stateLabel: "Idle",
    stateTone: "neutral",
    harness: "codex",
    model: "gpt-6.2-sol",
    attention: 0,
    budgetSpentUsd: 12.5,
    budgetCapUsd: 100,
    budgetLabel: "$12.50 / $100",
    budgetRatio: 0.125,
    monthTokens: 25_000,
    totalTokens: 90_000,
  },
  work: {
    total: 2,
    activeCount: 2,
    runningCount: 1,
    waitingCount: 1,
    failedCount: 0,
    doneCount: 0,
    stoppedCount: 0,
    backgroundCount: 0,
    healthTone: "warning",
    statusSummary: "1 waiting, 1 running",
    rows: [],
    listItems: [
      { title: "Refactor API routes", detail: "Atlas · gpt-6.2-sol", icon: "⚡", badge: "running" },
    ],
    activeListItems: [
      { title: "Refactor API routes", detail: "Atlas · gpt-6.2-sol", icon: "⚡", badge: "running" },
    ],
    attentionListItems: [],
    boardItems: [],
    statusChart: [
      { id: "running", label: "Running", value: 1 },
      { id: "waiting", label: "Waiting", value: 1 },
    ],
  },
  systems: {
    spaceCount: 2,
    activeSpaces: 2,
    failingCount: 0,
    servicesRunning: 3,
    servicesTotal: 3,
    servicesLabel: "3/3 services",
    appsCount: 2,
    automationsCount: 4,
    skillsCount: 6,
    openJobsCount: 2,
    nominal: true,
    healthLabel: "Nominal",
    healthTone: "success",
    spaceRows: [],
    issueRows: [],
    issueListItems: [],
    spaceChart: [{ id: "atlas", label: "Atlas", value: 2 }],
  },
  outcomes: {
    total: 1,
    activeCount: 1,
    achievedCount: 0,
    pausedCount: 0,
    rows: [],
    listItems: [],
    progressChart: [{ id: "signups", label: "Grow signups", value: 50 }],
  },
  inbox: {
    total: 1,
    needsResponseCount: 1,
    inProgressCount: 0,
    doneCount: 0,
    rows: [],
    listItems: [],
    boardItems: [],
  },
  plan: {
    total: 2,
    openCount: 1,
    doneCount: 1,
    progressRatio: 0.5,
    listItems: [],
    boardItems: [],
  },
  now: { iso: "2026-12-15T06:00:00.000Z", date: "2026-12-15", time: "06:00" },
};

const sampleCanvas: DirectorCanvas = {
  title: "Mission Control",
  subtitle: "Live parallel workstreams",
  icon: "🧭",
  revision: 3,
  focus: true,
  lastInteraction: null,
  createdAt: "2026-12-15T05:00:00.000Z",
  updatedAt: "2026-12-15T06:00:00.000Z",
  surface: {
    version: 1,
    layout: "tiled",
    icon: "🧭",
    data: { phase: "Wave 2: Verification" },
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
          title: "$phase",
          span: 12,
          children: [
            { type: "list", items: "$live.work.listItems" },
            {
              type: "row",
              children: [
                { type: "button", label: "Launch Wave 3", action: "launch_wave_3", variant: "primary" },
                { type: "button", label: "Inspect API job", route: "/spaces/spc_atlas/jobs/job_api" },
              ],
            },
          ],
        },
      ],
    },
  },
};

describe("DirectorCanvasApp", () => {
  it("renders the ambient empty state with live pulse and starter prompts", async () => {
    const onAskDirector = vi.fn();
    renderPage(
      <DirectorCanvasApp
        spaceId="spc_director"
        canvas={null}
        live={sampleLive}
        spaces={[]}
        loading={false}
        fetching={false}
        error={null}
        paused={false}
        asking={false}
        onRefresh={() => {}}
        onInspect={() => {}}
        onAskDirector={onAskDirector}
      />,
      { tools: {} },
    );

    expect(screen.getByText("Director Canvas")).toBeInTheDocument();
    expect(screen.getByText("Nominal")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Live Mission Control/ }));
    expect(onAskDirector).toHaveBeenCalledWith(expect.stringContaining("Mission Control Canvas"));
  });

  it("renders live $live.* bindings, sends repeatable interactions, adapts, and drills into Inspector", async () => {
    const interactCalls: unknown[] = [];
    const onInspect = vi.fn();
    const onAskDirector = vi.fn();

    renderPage(
      <DirectorCanvasApp
        spaceId="spc_director"
        canvas={sampleCanvas}
        live={sampleLive}
        spaces={[
          { id: "spc_atlas", name: "Atlas", kind: "sandbox", status: "running", role: "admin" } as never,
        ]}
        loading={false}
        fetching={false}
        error={null}
        paused={false}
        asking={false}
        onRefresh={() => {}}
        onInspect={onInspect}
        onAskDirector={onAskDirector}
      />,
      {
        tools: {
          "canvas.interact": (input: unknown) => {
            interactCalls.push(input);
            return { ok: true, summary: "Pressed: Launch Wave 3", revision: 3, stateUpdated: false };
          },
          "canvas.clear": () => ({ cleared: true }),
        },
      },
    );

    expect(screen.getByText("Mission Control")).toBeInTheDocument();
    expect(screen.getByText("Wave 2: Verification")).toBeInTheDocument();
    expect(screen.getByText("1 waiting, 1 running")).toBeInTheDocument();
    expect(screen.getByText("Refactor API routes")).toBeInTheDocument();

    // Clicking a Canvas action sends `canvas.interact` and keeps the button live.
    await userEvent.click(screen.getByRole("button", { name: "Launch Wave 3" }));
    await waitFor(() => expect(interactCalls).toHaveLength(1));
    expect(screen.getByText(/Sent to Director: Pressed: Launch Wave 3/)).toBeInTheDocument();

    // Clicking a space job route button opens the in-place Inspector.
    await userEvent.click(screen.getByRole("button", { name: "Inspect API job" }));
    expect(onInspect).toHaveBeenCalledWith({
      kind: "job",
      spaceId: "spc_atlas",
      jobId: "job_api",
      spaceName: "Atlas",
    });

    const options = screen.getByRole("button", { name: "Canvas options" });
    await userEvent.click(options);
    expect(screen.getByText(/Revision 3/)).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Refresh live Canvas data" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Clear Canvas" })).toBeVisible();
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Single column layout" }));
    await userEvent.click(options);
    expect(screen.getByRole("menuitemradio", { name: "Single column layout" })).toBeChecked();
    await userEvent.keyboard("{Escape}");

    // Opening Adapt sends a quick tweak prompt to Director.
    await userEvent.click(screen.getByRole("button", { name: "Adapt" }));
    await userEvent.type(screen.getByLabelText("Ask Director to adapt Canvas"), "add a spend chart{enter}");
    expect(onAskDirector).toHaveBeenCalledWith("Update the Canvas: add a spend chart");
  });
});
