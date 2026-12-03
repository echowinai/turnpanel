import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useMatch } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { patchJobEntry } from "../api/hooks";
import { clearToasts, Toaster } from "../design/toast";
import { SpacePanel } from "../spaces/SpacePanel";
import { makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { useJobInactivity } from "./inactivity";

const DAY = 24 * 60 * 60 * 1000;
const home = `/spaces/${marketing.id}/jobs`;
const link = (title: string) => screen.getByRole("link", { name: new RegExp(`^${title},`) });

function setup() {
  const now = Date.now();
  const old = new Date(now - 5 * DAY).toISOString();
  const recent = new Date(now - 4 * DAY).toISOString();
  const inactive = makeJob({ id: "job_old", title: "Old notes", updatedAt: old });
  const service = makeJob({ id: "job_service", title: "Dev server", updatedAt: old });
  const terminal = makeJob({ id: "job_terminal", title: "Live terminal", updatedAt: old });
  const jobs = [
    inactive,
    service,
    terminal,
    makeJob({ id: "job_recent", title: "Recent notes", updatedAt: recent }),
    makeJob({ id: "job_running", title: "Running build", updatedAt: old, status: "running" }),
    makeJob({ id: "job_waiting", title: "Waiting for reply", updatedAt: old, status: "waiting" }),
    makeJob({
      id: "job_task",
      title: "Live monitor",
      updatedAt: old,
      tasks: [
        { taskId: "task_watch", kind: "monitor", title: "Watch build", status: "running", startedAt: old },
      ],
    }),
  ];

  function Panel() {
    const match = useMatch(`${home}/:jobId`);
    const isJobInactive = useJobInactivity(owner.id, match?.params.jobId);
    return (
      <>
        <SpacePanel space={marketing} isJobInactive={isJobInactive} />
        <Toaster />
      </>
    );
  }

  const rendered = renderPage(<Panel />, {
    route: "/spaces/:spaceId/*",
    path: home,
    tools: {
      "spaces.list": () => ({ items: [marketing] }),
      "apps.list": () => ({ items: [] }),
      "jobs.list": () => ({ items: jobs.filter((job) => !job.archivedAt), next: null }),
      "ports.list": () => ({ listening: [{ port: 3000, jobId: service.id }] }),
      "terminal.list": () => ({
        items: [{ terminalId: "term_live", title: "Build shell", jobId: terminal.id, running: true }],
      }),
      "jobs.archive": (input) => {
        const { restore } = input as { restore: boolean };
        const saved = { ...inactive, archivedAt: restore ? null : new Date().toISOString() };
        jobs[0] = saved;
        return saved;
      },
    },
  });
  return { ...rendered, inactive };
}

describe("inactive sidebar jobs", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => clearToasts());

  it("mutes a job at five days and keeps recent jobs and live work at normal contrast", async () => {
    setup();
    await screen.findByRole("link", { name: "Old notes, inactive, done" });
    await screen.findByRole("link", { name: /Build shell/ });
    for (const title of [
      "Recent notes",
      "Running build",
      "Waiting for reply",
      "Live monitor",
      "Live terminal",
      "Dev server",
    ]) {
      expect(link(title)).not.toHaveAccessibleName(/, inactive,/);
    }
  });

  it("clears the inactive state on opening and remembers the opening after leaving", async () => {
    const { router } = setup();
    fireEvent.click(await screen.findByRole("link", { name: "Old notes, inactive, done" }));
    expect(link("Old notes")).toHaveAccessibleName("Old notes, done");
    await act(() => router.navigate(home));
    expect(link("Old notes")).toHaveAccessibleName("Old notes, done");
  });

  it("clears the inactive state when fresh job activity arrives", async () => {
    const { queryClient, inactive } = setup();
    await screen.findByRole("link", { name: "Old notes, inactive, done" });
    act(() => patchJobEntry(queryClient, marketing.id, { ...inactive, updatedAt: new Date().toISOString() }));
    await waitFor(() => expect(link("Old notes")).toHaveAccessibleName("Old notes, done"));
  });

  it("archives in one click and offers Undo", async () => {
    const { callTool, inactive } = setup();
    await screen.findByRole("link", { name: "Old notes, inactive, done" });
    const archive = screen.getByRole("button", { name: "Archive inactive job" });
    expect(archive).toBeVisible();
    fireEvent.click(archive);
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(callTool).toHaveBeenCalledWith(
      "jobs.archive",
      { jobId: inactive.id, restore: false },
      { space: marketing.id },
    );
    await waitFor(() => expect(screen.queryByRole("link", { name: /^Old notes,/ })).toBeNull());
    fireEvent.click(undo);
    await screen.findByRole("link", { name: /^Old notes,/ });
    expect(callTool).toHaveBeenCalledWith(
      "jobs.archive",
      { jobId: inactive.id, restore: true },
      { space: marketing.id },
    );
  });
});
