import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { makeSpace } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { MigrationBanner } from "./MigrationBanner";

const view = (state: string, over: Record<string, unknown> = {}) => ({
  id: "mig_1",
  sourceSpaceId: "spc_alpha",
  sourceName: "Alpha",
  targetSpaceId: "spc_beta",
  targetName: "Beta",
  state,
  step: "Copying files, 2.1 of 5.3 GB",
  startedBy: "usr_a",
  startedAt: "2026-11-01T10:00:00.000Z",
  finishedAt: null,
  error: null,
  options: { work: true, leaveOutRebuildable: true, handOver: false, stopRunningJobs: false },
  report: null,
  ...over,
});

const beta = (state: string) =>
  makeSpace({ id: "spc_beta", name: "Beta", migration: { migrationId: "mig_1", state, step: null } });

describe("the migration banner", () => {
  it("shows the state and step while it runs, and cancels after saying the space is deleted", async () => {
    const user = userEvent.setup();
    const { callTool, router } = renderPage(<MigrationBanner space={beta("copying")} />, {
      tools: {
        "space.migrations.get": () => view("copying"),
        "space.migrations.cancel": () => view("cancelled", { targetSpaceId: null }),
        "spaces.list": () => ({ items: [] }),
      },
    });
    expect(await screen.findByText("Migrating from Alpha: Copying files")).toBeInTheDocument();
    expect(screen.getByText("Copying files, 2.1 of 5.3 GB")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel the migration?" });
    expect(dialog).toHaveTextContent("Beta will be deleted");
    await user.click(within(dialog).getByRole("button", { name: "Cancel migration" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("space.migrations.cancel", { migrationId: "mig_1" }, {}),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/spaces/spc_alpha/jobs"));
  });

  it("shows a failure's error with Retry and Delete", async () => {
    const user = userEvent.setup();
    const { callTool } = renderPage(<MigrationBanner space={beta("failed")} />, {
      tools: {
        "space.migrations.get": () => view("failed", { error: "studio-mac ran out of disk space." }),
        "space.migrations.retry": () => view("copying"),
        "spaces.list": () => ({ items: [] }),
      },
    });
    expect(await screen.findByText(/studio-mac ran out of disk space/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("space.migrations.retry", { migrationId: "mig_1" }, {}),
    );
    expect(await screen.findByText("Migrating from Alpha: Copying files")).toBeInTheDocument();
  });
});
