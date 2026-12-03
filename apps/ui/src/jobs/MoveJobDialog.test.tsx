import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { makeJob, makeSpace, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { MoveJobDialog } from "./MoveJobDialog";

const beta = makeSpace({ id: "spc_beta", name: "Beta", role: "member" });
const plan = {
  sourceName: "Marketing",
  targetName: "Beta",
  jobIds: ["job_demo", "job_helper"],
  running: false,
  folders: [{ path: "/work/project", bytes: 2048 }],
  warnings: [
    "Secrets stay behind. The target space's settings apply.",
    "Browser tabs and port forwards stay in the source.",
  ],
};

function show(options: { running?: boolean; fail?: boolean } = {}) {
  let running = options.running ?? false;
  const move = vi.fn(() =>
    options.fail
      ? new ApiError("conflict", "A target file already exists.")
      : makeJob({ id: "job_demo", title: "Demo", spaceId: beta.id }),
  );
  const stop = vi.fn(() => {
    running = false;
    return { ok: true };
  });
  const result = renderPage(<MoveJobDialog jobId="job_demo" spaceId={marketing.id} onClose={() => {}} />, {
    me: { id: "usr_sam", role: "member" },
    tools: {
      "spaces.list": () => ({
        items: [marketing, beta, makeSpace({ id: "spc_read", name: "Read only", role: "viewer" })],
      }),
      "jobs.movePlan": () => ({ ...plan, running }),
      "jobs.move": move,
      "jobs.stop": stop,
    },
  });
  return { ...result, move, stop };
}

describe("move job confirmation", () => {
  it("filters targets by create rights, searches, explains effects and submits selected folders", async () => {
    const t = show();
    const dialog = await screen.findByRole("dialog", { name: "Move to space…" });
    await screen.findByRole("option", { name: "Beta" });
    expect(screen.queryByRole("option", { name: "Read only" })).toBeNull();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Search spaces" }), "beta");
    await userEvent.selectOptions(within(dialog).getByRole("combobox"), beta.id);
    await screen.findByText("Secrets stay behind. The target space's settings apply.");
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Move job" }));
    await vi.waitFor(() =>
      expect(t.move).toHaveBeenCalledWith(
        { jobId: "job_demo", targetSpaceId: beta.id, copyFolders: ["/work/project"] },
        expect.anything(),
      ),
    );
  });

  it("requires an explicit stop before moving a running tree", async () => {
    const t = show({ running: true });
    await screen.findByRole("option", { name: "Beta" });
    await userEvent.selectOptions(screen.getByRole("combobox"), beta.id);
    const stop = await screen.findByRole("button", { name: "Stop current turns" });
    expect(screen.getByRole("button", { name: "Move job" })).toBeDisabled();
    expect(t.stop).not.toHaveBeenCalled();
    await userEvent.click(stop);
    await vi.waitFor(() => expect(t.stop).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Move job" })).toBeEnabled());
  });

  it("shows a failed move and leaves the dialog open for recovery", async () => {
    show({ fail: true });
    await screen.findByRole("option", { name: "Beta" });
    await userEvent.selectOptions(screen.getByRole("combobox"), beta.id);
    await screen.findByText("Secrets stay behind. The target space's settings apply.");
    await userEvent.click(screen.getByRole("button", { name: "Move job" }));
    expect(await screen.findByText("A target file already exists.")).toBeVisible();
    expect(screen.getByRole("dialog", { name: "Move to space…" })).toBeVisible();
  });
});
