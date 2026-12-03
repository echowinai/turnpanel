import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Space } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { SpaceTile } from "../rail/SpaceTile";
import { SNOOZE_MS } from "../spaces/image-reminder";
import { makeSpace } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { UpdateNotices } from "./UpdateNotices";

const reports = makeSpace({
  id: "spc_reports",
  name: "Reports",
  icon: "R",
  role: "admin",
  imageVersion: "base-2026.10.9",
  latestImageVersion: "base-2026.11.1",
  latestImageRelease: { security: false, notes: "Chromium 142 and a faster start.", notesUrl: null },
});
const member = { id: "per_member", role: "member" as const };

const tools = (o: { running?: () => number; update?: () => unknown; appUpdate?: string } = {}) => ({
  "jobs.list": () => ({
    items: Array.from({ length: o.running?.() ?? 0 }, (_, i) => ({ id: `job_${i}`, status: "running" })),
    next: null,
  }),
  "space.image.update":
    o.update ?? (() => ({ imageVersion: "base-2026.11.1", previous: "base-2026.10.9", rolledBack: false })),
  "settings.get": () => ({
    updates: { checks: true, channel: "stable", policy: "notify", window: { startHour: 2, hours: 2 } },
  }),
  "server.updateStatus": () => ({
    how: "server",
    current: "1.4.1",
    channel: "stable",
    available: o.appUpdate ? { version: o.appUpdate, notes: null } : null,
  }),
});

afterEach(() => window.localStorage.clear());

const card = () => screen.findByRole("region", { name: "Space update available" });

describe("the prompt to update a space's base image", () => {
  it("names the space and both versions, says what happens, and updates it", async () => {
    const view = renderPage(<UpdateNotices space={reports} />, { me: member, tools: tools() });
    const user = userEvent.setup();
    const prompt = await card();
    expect(within(prompt).getByText("Update Reports")).toBeInTheDocument();
    expect(within(prompt).getByText("base-2026.11.1")).toBeInTheDocument();
    expect(within(prompt).getByText("You're on base-2026.10.9")).toBeInTheDocument();
    expect(within(prompt).getByText("Chromium 142 and a faster start.")).toBeInTheDocument();
    await user.click(within(prompt).getByRole("button", { name: "Update space" }));
    const dialog = await screen.findByRole("dialog", { name: "Update Reports?" });
    expect(within(dialog).getByText(/VM restarts on base-2026\.11\.1/)).toBeInTheDocument();
    expect(within(dialog).getByText(/a minute or two/)).toBeInTheDocument();
    expect(within(dialog).getByText("No jobs are running.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Update and restart" }));
    const done = await screen.findByRole("region", { name: "Space update" });
    expect(await within(done).findByText("Reports is updated")).toBeInTheDocument();
    expect(view.callTool).toHaveBeenCalledWith(
      "space.image.update",
      { version: "base-2026.11.1" },
      { space: "spc_reports" },
    );
    await user.click(within(done).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: "Space update" })).toBeNull();
  });

  it("shows the steps while the update runs", async () => {
    let finish: (v: unknown) => void = () => {};
    renderPage(<UpdateNotices space={reports} />, {
      me: member,
      tools: tools({ update: () => new Promise((r) => (finish = r)) }),
    });
    const user = userEvent.setup();
    await user.click(within(await card()).getByRole("button", { name: "Update space" }));
    await user.click(await screen.findByRole("button", { name: "Update and restart" }));
    const running = await screen.findByRole("region", { name: "Space update" });
    expect(within(running).getByText("Updating Reports")).toBeInTheDocument();
    expect(within(running).getByText(/Step 1 of 3/)).toBeInTheDocument();
    expect(within(running).getByRole("meter", { name: "Space update progress" })).toBeInTheDocument();
    finish({ imageVersion: "base-2026.10.9", previous: "base-2026.10.9", rolledBack: true });
    expect(await screen.findByText("Reports went back to base-2026.10.9")).toBeInTheDocument();
  });

  it("puts the prompt off with Later or Escape and remembers it, for a day", async () => {
    renderPage(<UpdateNotices space={reports} />, { me: member, tools: tools() });
    const user = userEvent.setup();
    await user.click(within(await card()).getByRole("button", { name: "Later" }));
    expect(screen.queryByRole("region", { name: "Space update available" })).toBeNull();
    const stored = JSON.parse(window.localStorage.getItem("turnpanel.ui.per_member.imageSnooze") ?? "{}");
    expect(stored.spc_reports.version).toBe("base-2026.11.1");

    // Put off a day ago: it is back.
    window.localStorage.setItem(
      "turnpanel.ui.per_member.imageSnooze",
      JSON.stringify({ spc_reports: { version: "base-2026.11.1", at: Date.now() - SNOOZE_MS - 1 } }),
    );
    renderPage(<UpdateNotices space={reports} />, { me: member, tools: tools() });
    const back = await card();
    within(back).getByRole("button", { name: "Update space" }).focus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Space update available" })).toBeNull());
  });

  it("is never shown to someone who can't update the space", async () => {
    const view = renderPage(<UpdateNotices space={{ ...reports, role: "member" }} />, {
      me: member,
      tools: tools(),
    });
    // The same space with the admin role prompts; with the member role, once the session is in, it doesn't.
    await waitFor(() => expect(view.callTool).toHaveBeenCalledWith("people.me", {}, expect.anything()));
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByRole("region", { name: "Space update available" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update space" })).toBeNull();
  });

  it("offers to wait for running jobs, and updates once they finish", async () => {
    let running = 2;
    const view = renderPage(<UpdateNotices space={reports} />, {
      me: member,
      tools: tools({ running: () => running }),
    });
    const user = userEvent.setup();
    await user.click(within(await card()).getByRole("button", { name: "Update space" }));
    const dialog = await screen.findByRole("dialog", { name: "Update Reports?" });
    expect(await within(dialog).findByText(/2 jobs are running/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Update when jobs finish" }));
    const waiting = await screen.findByRole("region", { name: "Space update" });
    expect(within(waiting).getByText("Reports updates when its jobs finish")).toBeInTheDocument();
    expect(view.callTool).not.toHaveBeenCalledWith(
      "space.image.update",
      expect.anything(),
      expect.anything(),
    );
    running = 0;
    await view.queryClient.invalidateQueries({ queryKey: ["tool", "jobs.list"] });
    expect(await screen.findByText("Reports is updated", {}, { timeout: 4000 })).toBeInTheDocument();
  });
});

describe("with an app update too", () => {
  const admin = { id: "per_admin", role: "admin" as const };

  it("shows the app's update first, and the space's only once that is dismissed", async () => {
    renderPage(<UpdateNotices space={reports} />, { me: admin, tools: tools({ appUpdate: "1.4.2" }) });
    const user = userEvent.setup();
    const app = await screen.findByRole("region", { name: "Update available" });
    expect(screen.queryByRole("region", { name: "Space update available" })).toBeNull();
    await user.click(within(app).getByRole("button", { name: "Dismiss update notice" }));
    expect(await card()).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Update available" })).toBeNull();
  });
});

describe("the quiet indicator", () => {
  const tile = (space: Space, me = member) =>
    renderPage(
      <SpaceTile
        space={space}
        marker={{ attention: 0, running: false, offline: false }}
        selected={false}
        expanded
      />,
      {
        me,
        tools: tools(),
      },
    );

  it("marks a space that is behind on the rail, for someone who may update it", async () => {
    tile(reports);
    expect(
      await screen.findByRole("link", { name: "Reports, a base image update is available" }),
    ).toBeInTheDocument();
    expect(document.querySelector("[data-image-behind]")).not.toBeNull();
  });

  it("tells a member who can't update it to ask an admin", async () => {
    tile({ ...reports, role: "member" });
    expect(
      await screen.findByRole("link", {
        name: "Reports, a base image update is available. Ask an admin to update this space",
      }),
    ).toBeInTheDocument();
  });

  it("is gone once the space is up to date", async () => {
    tile({ ...reports, imageVersion: "base-2026.11.1" });
    expect(await screen.findByRole("link", { name: "Reports" })).toBeInTheDocument();
    expect(document.querySelector("[data-image-behind]")).toBeNull();
  });
});
