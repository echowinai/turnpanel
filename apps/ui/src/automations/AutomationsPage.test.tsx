import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { AutomationsPage, runsAsWords } from "./AutomationsPage";

const view = (over: Record<string, unknown>) => ({
  id: "a1",
  file: "digest",
  name: "Daily digest",
  description: null,
  enabled: true,
  status: "active",
  statusReason: null,
  triggerSummary: "Every day at 9:00",
  triggerKind: "schedule",
  actionType: "job",
  runAs: "space",
  consented: null,
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: null,
  webhookPath: null,
  hasWebhookSecret: false,
  definition: null,
  ...over,
});

describe("AutomationsPage", () => {
  it("shows one row per automation with the trigger in words, and turns one off with the switch", async () => {
    const { callTool } = renderPage(<AutomationsPage />, {
      tools: {
        "automations.list": () => ({ items: [view({})] }),
        "automations.enable": () => view({ enabled: false }),
      },
    });
    expect(await screen.findByText("Every day at 9:00")).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("switch", { name: "Daily digest enabled" }));
    expect(callTool).toHaveBeenCalledWith(
      "automations.enable",
      { id: "a1", enabled: false },
      expect.anything(),
    );
  });

  it("asks for consent in the row when it would run as you", async () => {
    const { callTool } = renderPage(<AutomationsPage />, {
      path: "/automations?consent=a1",
      route: "/automations",
      tools: {
        "automations.list": () => ({
          items: [view({ runAs: "sam", consented: false, status: "needs_consent" })],
        }),
        "automations.consent": () => view({}),
      },
    });
    const grant = await screen.findByRole("button", { name: "Allow to run as me" });
    expect(grant.closest('[tabindex="-1"]')).toHaveFocus();
    await userEvent.click(grant);
    expect(callTool).toHaveBeenCalledWith(
      "automations.consent",
      { id: "a1", grant: true },
      expect.anything(),
    );
  });

  it("searches with the matches marked, and says when nothing matches", async () => {
    renderPage(<AutomationsPage />, {
      tools: {
        "automations.list": () => ({
          items: [
            view({}),
            view({ id: "a2", name: "Weekly report", triggerSummary: "Every Monday at 8:00" }),
          ],
        }),
      },
    });
    await screen.findByText("Weekly report");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search automations" }), "weekly");
    expect(await screen.findByText("Weekly", { selector: "mark" })).toBeInTheDocument();
    expect(screen.queryByText("Daily digest")).not.toBeInTheDocument();
    await userEvent.clear(screen.getByRole("searchbox", { name: "Search automations" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search automations" }), "zzz");
    expect(await screen.findByText(/Nothing matches/)).toBeInTheDocument();
  });

  it("offers New automation and links each row to its page", async () => {
    renderPage(<AutomationsPage />, {
      tools: { "automations.list": () => ({ items: [view({})] }) },
    });
    const row = await screen.findByRole("link", { name: /Daily digest/ });
    expect(row).toHaveAttribute("href", "/spaces/spc_marketing/automations/a1");
    expect(screen.getByRole("link", { name: "New automation" })).toHaveAttribute(
      "href",
      "/spaces/spc_marketing/automations/new",
    );
  });

  it("warns on the row when the job it continues is gone", async () => {
    renderPage(<AutomationsPage />, {
      tools: {
        "automations.list": () => ({
          items: [
            view({
              definition: {
                version: 1,
                name: "Daily digest",
                enabled: true,
                action: { type: "job", job_id: "job_gone", instruction: "Go." },
                run: {},
                notify: {},
              },
            }),
          ],
        }),
        "jobs.get": () => new ApiError("not_found", "That job doesn't exist in this space."),
      },
    });
    expect(await screen.findByText("Target job deleted")).toBeInTheDocument();
  });

  it("says who it runs as", () => {
    expect(runsAsWords("space", "sam")).toBe("Runs as the space");
    expect(runsAsWords("sam", "sam")).toBe("Runs as you");
    expect(runsAsWords("kim", "sam")).toBe("Runs as a member");
  });
});

it("shows a quiet failing state even without failure notifications", async () => {
  renderPage(<AutomationsPage />, {
    tools: { "automations.list": () => ({ items: [view({ lastRunStatus: "failed" })] }) },
  });
  expect(await screen.findByText("Failing")).toBeInTheDocument();
});
