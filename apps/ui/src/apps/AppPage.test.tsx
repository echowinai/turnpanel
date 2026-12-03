import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { AppPage } from "./AppsPage";

vi.mock("./AppFrame", () => ({
  AppFrame: ({ appId, mount, onOpenJob }: { appId: string; mount: string; onOpenJob?(id: string): void }) => (
    <>
      <iframe title="Budget" data-app={appId} data-mount={mount} className="rounded-md border-0" />
      {/* Stands in for the app calling job.open, which the real frame checks with the server first. */}
      <button type="button" onClick={() => onOpenJob?.("job_01jsummary")}>
        Open the job
      </button>
    </>
  ),
}));

const ID = "app_01j00000000000000000000001";
const budget = {
  id: ID,
  name: "Budget",
  description: "Spend per campaign",
  version: "1.0.0",
  status: "installed" as const,
  enabled: true,
  capabilities: [],
  views: [],
  problem: null,
};

function setup(items = [budget]) {
  return renderPage(<AppPage />, {
    tools: { "apps.list": () => ({ items }) },
    route: "/apps/:appId",
    path: `/apps/${ID}`,
  });
}

describe("an app open as a page", () => {
  it("is the frame alone: no header above it and no border around it", async () => {
    setup();
    const frame = await screen.findByTitle("Budget");
    expect(frame).toHaveAttribute("data-mount", "page");
    expect(frame).toHaveClass("rounded-md");
    expect(screen.queryByRole("heading")).toBeNull();
    expect(document.querySelector(".border")).toBeNull();
  });

  it("takes the person to a job the app opens, in the same space, so Back returns to the app", async () => {
    const { router } = setup();
    await userEvent.click(await screen.findByRole("button", { name: "Open the job" }));
    expect(router.state.location.pathname).toBe("/spaces/spc_marketing/jobs/job_01jsummary");
    expect(router.state.historyAction).toBe("PUSH");
  });

  it("says so when the app is gone", async () => {
    setup([]);
    expect(await screen.findByText("That app isn't in this space")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to Apps" })).toBeInTheDocument();
  });
});
