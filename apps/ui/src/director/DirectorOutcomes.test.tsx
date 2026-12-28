import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { OutcomeDetail, OutcomeSummary } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider } from "../api/hooks";
import { DirectorOutcomeInspector } from "./DirectorOutcomeInspector";
import { DirectorOutcomesStrip } from "./DirectorOutcomesStrip";

const SAMPLE_OUTCOME: OutcomeSummary = {
  id: "out_01test",
  title: "Increase social following by 20 users",
  description: "Grow followers from 140 to 160 via technical workflow clips.",
  status: "active",
  spaceIds: ["spc_mktg"],
  metricName: "Followers",
  metricUnit: "users",
  direction: "increase",
  baselineValue: 140,
  currentValue: 147,
  targetValue: 160,
  measureMode: "manual",
  measureSpec: "Check social profile count daily",
  checkIntervalMinutes: 1440,
  nextCheckAt: "2026-12-15T12:00:00.000Z",
  deadlineAt: null,
  budgetUsd: 25,
  boundaries: "No paid ads; approve public posts before publishing.",
  context: "Technical developer audience.",
  autonomy: "propose_each_cycle",
  stalledCycles: 0,
  maxStalledCycles: 3,
  latestCycle: {
    id: "cyc_01",
    outcomeId: "out_01test",
    cycleNumber: 1,
    hypothesis: "Short 30s workflow clips convert better than text threads",
    plan: "Record and review 3 short clips.",
    status: "proposed",
    spaceId: "spc_mktg",
    jobIds: [],
    automationIds: [],
    appIds: [],
    beforeValue: 140,
    afterValue: null,
    learnings: null,
    createdAt: "2026-12-14T10:00:00.000Z",
    completedAt: null,
  },
  recentMeasurements: [
    {
      id: "msr_1",
      outcomeId: "out_01test",
      value: 140,
      delta: 0,
      sourceKind: "manual",
      sourceRef: null,
      note: "Baseline",
      recordedAt: "2026-12-13T10:00:00.000Z",
    },
    {
      id: "msr_2",
      outcomeId: "out_01test",
      value: 147,
      delta: 7,
      sourceKind: "manual",
      sourceRef: null,
      note: "First clip posted",
      recordedAt: "2026-12-14T10:00:00.000Z",
    },
  ],
  createdAt: "2026-12-13T10:00:00.000Z",
  updatedAt: "2026-12-14T10:00:00.000Z",
};

const SAMPLE_DETAIL: OutcomeDetail = {
  ...SAMPLE_OUTCOME,
  measurements: [...SAMPLE_OUTCOME.recentMeasurements].reverse(),
  cycles: SAMPLE_OUTCOME.latestCycle ? [SAMPLE_OUTCOME.latestCycle] : [],
};

function wrap(ui: React.ReactNode, handlers: Record<string, (input: unknown) => unknown>) {
  const client = {
    callTool: vi.fn(async (name: string, input: unknown) => {
      const fn = handlers[name];
      if (!fn) throw new Error(`unexpected tool ${name}`);
      return fn(input);
    }),
  } as unknown as ApiClient;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={qc}>
        <ApiProvider client={client}>{ui}</ApiProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("DirectorOutcomesStrip", () => {
  it("renders nothing when there are no outcomes yet", () => {
    const { container } = render(<DirectorOutcomesStrip outcomes={[]} onInspect={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows progress, active cycle, and opens the Outcome Inspector on click", () => {
    const onInspect = vi.fn();
    render(<DirectorOutcomesStrip outcomes={[SAMPLE_OUTCOME]} onInspect={onInspect} />);
    expect(screen.getByText("Increase social following by 20 users")).toBeInTheDocument();
    expect(screen.getByText(/147 \/ 160 users/)).toBeInTheDocument();
    expect(screen.getByText(/Cycle 1/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Increase social following by 20 users/i }));
    expect(onInspect).toHaveBeenCalledWith({
      kind: "outcome",
      outcomeId: "out_01test",
      title: "Increase social following by 20 users",
    });
  });
});

describe("DirectorOutcomeInspector", () => {
  it("logs a manual reading, triggers Check now, and approves a proposed cycle in chat", async () => {
    const onAskDirector = vi.fn();
    const measureSpy = vi.fn(() => ({
      outcome: { ...SAMPLE_DETAIL, currentValue: 152 },
      measurement: { ...SAMPLE_OUTCOME.recentMeasurements[1], id: "msr_3", value: 152, delta: 5 },
      achieved: false,
      autoPaused: false,
    }));
    const checkSpy = vi.fn(() => ({ ok: true }));

    wrap(
      <DirectorOutcomeInspector
        outcomeId="out_01test"
        spaces={[]}
        paused={false}
        onSelect={vi.fn()}
        onAskDirector={onAskDirector}
      />,
      {
        "outcomes.get": () => ({ outcome: SAMPLE_DETAIL }),
        "outcomes.measure": measureSpy,
        "outcomes.checkNow": checkSpy,
      },
    );

    await screen.findByText(/Contract & guardrails/i);
    expect(screen.getByText(/No paid ads/)).toBeInTheDocument();

    // Trigger Check now.
    fireEvent.click(screen.getByRole("button", { name: /Check now/i }));
    await waitFor(() => expect(checkSpy).toHaveBeenCalledWith({ outcomeId: "out_01test" }));

    // Log manual reading.
    fireEvent.click(screen.getByRole("button", { name: /Log reading/i }));
    fireEvent.change(screen.getByLabelText("Current Followers"), { target: { value: "152" } });
    fireEvent.change(screen.getByLabelText("Measurement note"), { target: { value: "After clip #2" } });
    fireEvent.click(screen.getByRole("button", { name: /Save reading/i }));
    await waitFor(() =>
      expect(measureSpy).toHaveBeenCalledWith({
        outcomeId: "out_01test",
        value: 152,
        sourceKind: "manual",
        note: "After clip #2",
      }),
    );

    // Approve proposed cycle sends approval prompt into Director Chat.
    fireEvent.click(screen.getByRole("button", { name: /Approve & start/i }));
    expect(onAskDirector).toHaveBeenCalledWith(expect.stringContaining("I approve Cycle 1"));
  });
});
