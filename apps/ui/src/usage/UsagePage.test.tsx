import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UsageMetrics, UsageResult } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { exportUsage, queryFromUrl } from "./model";
import { UsagePage } from "./UsagePage";

const metrics: UsageMetrics = {
  input: 1000,
  cacheRead: 4000,
  cacheWrite: 100,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  output: 500,
  reasoning: 100,
  toolCalls: 0,
  webSearchCalls: 0,
  cost: 12.5,
  savings: 7,
  tokens: 5600,
  jobs: 2,
  calls: 3,
  unpriced: 1,
  gaps: 1,
  cacheHitRate: 80,
};
const result: UsageResult = {
  label: "API estimate",
  from: "2026-01-01T00:00:00.000Z",
  to: "2026-02-01T00:00:00.000Z",
  totals: metrics,
  previous: { ...metrics, cost: 10 },
  breakdown: [{ key: "demo-model", name: "Demo model", metrics, trend: [{ day: "2026-01-02", cost: 12.5 }] }],
  details: [],
  harnesses: [{ key: "codex", name: "Codex", metrics, trend: [] }],
  timeline: [{ key: "2026-01-02", parent: "codex", name: "Jan 2", metrics, trend: [] }],
  types: [{ key: "input", name: "input", metrics, trend: [] }],
  speeds: [{ key: "standard", name: "Standard", metrics, trend: [] }],
  truncated: false,
  incompleteSpaces: [],
  backfillPending: false,
};
describe("usage dashboard", () => {
  it("filters the dashboard to the private Director space without changing its lifetime count", async () => {
    const { callTool } = renderPage(<UsagePage />, {
      path: "/usage",
      route: "/usage",
      tools: {
        "director.get": () => ({
          available: true,
          name: "Director",
          spaceId: "spc_private",
          usage: { totalTokens: 876, monthTokens: 123, partial: true },
        }),
        "usage.query": () => result,
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Filter to Director" }));
    await screen.findByRole("button", { name: "Show all spaces" });
    expect(screen.getByText("876 tokens total")).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "usage.query",
      expect.objectContaining({ filters: { space: "spc_private" } }),
      expect.anything(),
    );
  });
  it("shows headline, harness split, costs, comparisons, gaps and accessible daily values", async () => {
    renderPage(<UsagePage />, { tools: { "usage.query": () => result } });
    expect(await screen.findByText("Total estimated cost")).toBeInTheDocument();
    expect(screen.getByText("API estimate")).toHaveAttribute(
      "title",
      expect.stringContaining("Actual billing may differ"),
    );
    expect(screen.getByText("Cache savings")).toBeInTheDocument();
    expect(screen.getByText("Cost by speed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /2026-01-02, codex/ })).toBeInTheDocument();
    expect(screen.getByText(/1 calls have missing prices/)).toBeInTheDocument();
    expect(screen.getByText(/▲ 25.0%/)).toBeInTheDocument();
  });
  it("keeps combined filters and drilldown in the URL-derived API query", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<UsagePage />, {
      path: "/usage?model=demo&user=usr_sam&from=2026-01-01T00%3A00%3A00.000Z&to=2026-02-01T00%3A00%3A00.000Z",
      route: "/usage",
      tools: { "usage.query": () => result },
    });
    await screen.findByText("Demo model");
    expect(callTool).toHaveBeenCalledWith(
      "usage.query",
      expect.objectContaining({ filters: { model: "demo", user: "usr_sam" } }),
      expect.anything(),
    );
    await user.click(screen.getByRole("button", { name: "Day" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenLastCalledWith(
        "usage.query",
        expect.objectContaining({ groupBy: "day", filters: { model: "demo", user: "usr_sam" } }),
        expect.anything(),
      ),
    );
  });
  it("expands a token-type secondary breakdown under its parent", async () => {
    const user = userEvent.setup();
    renderPage(<UsagePage />, {
      path: "/usage?groupBy=model&secondDimension=tokenType",
      route: "/usage",
      tools: {
        "usage.query": () => ({
          ...result,
          details: [
            {
              key: "input",
              name: "Uncached input",
              parent: "demo-model",
              metrics: { ...metrics, cost: 2, tokens: 1000 },
              trend: [],
            },
          ],
        }),
      },
    });
    await user.click(await screen.findByRole("button", { name: "Expand Demo model" }));
    expect(screen.getByText("Token type within Demo model")).toBeInTheDocument();
    expect(
      within(screen.getByRole("table", { name: "Token type within Demo model" })).getByRole("button", {
        name: "Uncached input",
      }),
    ).toBeInTheDocument();
  });

  it("renders empty usage honestly", async () => {
    renderPage(<UsagePage />, {
      tools: {
        "usage.query": () => ({
          ...result,
          breakdown: [],
          details: [],
          harnesses: [],
          timeline: [],
          types: [],
          speeds: [],
        }),
      },
    });
    expect(await screen.findByText("No recorded usage matches these filters.")).toBeInTheDocument();
  });
  it("exports the filtered breakdown and escapes spreadsheet formulas", () => {
    const csv = exportUsage(
      {
        ...result,
        breakdown: [{ ...{ key: "formula", metrics, trend: [] }, name: '=HYPERLINK("fictional")' }],
      },
      "csv",
    );
    expect(csv).toContain('"' + "'=HYPERLINK(");
    expect(csv).toContain("API estimate");
    expect(JSON.parse(exportUsage(result, "json")).totals.cost).toBe(12.5);
    expect(
      queryFromUrl(new URLSearchParams("model=demo&groupBy=space&user=usr_sam"), "spc_demo").filters,
    ).toEqual({ space: "spc_demo", model: "demo", user: "usr_sam" });
    expect(() => queryFromUrl(new URLSearchParams("groupBy=invalid"))).toThrow();
  });
});
