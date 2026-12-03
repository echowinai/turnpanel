import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Job } from "@turnpanel/api";
import { beforeEach, describe, expect, it } from "vitest";
import { makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { SpacePanel } from "./SpacePanel";

const task = (over: Partial<NonNullable<Job["tasks"]>[number]> = {}): NonNullable<Job["tasks"]>[number] => ({
  taskId: "tsk_1",
  kind: "shell",
  title: "npm run dev",
  status: "running",
  startedAt: "2026-10-20T09:01:00.000Z",
  ...over,
});

function setup(jobs: Job[]) {
  return renderPage(<SpacePanel space={marketing} />, {
    tools: {
      "spaces.list": () => ({ items: [marketing] }),
      "rail.layout.get": () => ({ order: [], more: [] }),
      "jobs.list": () => ({ items: jobs, next: null }),
      "apps.list": () => ({ items: [] }),
      "skills.find": () => ({ items: [] }),
      "harnesses.list": () => ({ items: [] }),
    },
    route: "/spaces/:spaceId/*",
    path: `/spaces/${marketing.id}/jobs`,
    me: { id: owner.id, role: owner.role },
  });
}

const jobPath = (id: string) => `/spaces/${marketing.id}/jobs/${id}`;

describe("background tasks are left out of the space panel", () => {
  beforeEach(() => window.localStorage.clear());

  it("lists no background command, monitor or internal task, running or ended, under any job", async () => {
    setup([
      makeJob({
        id: "job_run",
        title: "Fix the signup form",
        status: "running",
        tasks: [
          task({ callId: "call_9" }),
          task({ taskId: "tsk_2", kind: "monitor", title: "Watch the test log" }),
          task({ taskId: "tsk_3", kind: "other", title: "Index the repository", status: "failed" }),
        ],
      }),
      makeJob({
        id: "job_idle",
        title: "Tidy the brand folder",
        status: "idle",
        tasks: [task({ taskId: "tsk_4", title: "Dev server" })],
      }),
    ]);
    expect(await screen.findByRole("link", { name: "Fix the signup form, running" })).toHaveAttribute(
      "href",
      jobPath("job_run"),
    );
    // Its turn is over but its dev server still runs: it waits in the background (ticket #57), said by its own
    // dot, never by a task row.
    expect(
      screen.getByRole("link", { name: "Tidy the brand folder, waiting in background" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Waiting for Dev server" })).toBeInTheDocument();
    for (const name of [/npm run dev/, /Watch the test log/, /Index the repository/, /Dev server/])
      expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
    expect(document.querySelector("[data-sub-row='task']")).toBeNull();
    // A job with only tasks has nothing under it in the panel, so it has no caret to open.
    expect(screen.queryByRole("group", { name: /Fix the signup form/ })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Show jobs started from Fix the signup form/ }),
    ).not.toBeInTheDocument();
  });
});

describe("background agents in the space panel", () => {
  beforeEach(() => window.localStorage.clear());

  const agent = (over: Partial<Job> & Pick<Job, "id" | "title">): Job =>
    makeJob({ parentJobId: "job_parent", origin: { kind: "harness_subagent" }, ...over });

  it("lists every harness's agents under the parent as ordinary children, like helpers, but not its tasks", async () => {
    setup([
      makeJob({
        id: "job_parent",
        title: "Review the pull request",
        status: "running",
        harness: "claude-code",
        tasks: [task()],
      }),
      agent({
        id: "job_codex",
        title: "Check the migration",
        status: "running",
        harness: "codex",
        origin: { kind: "harness_subagent", callId: "call_1" },
      }),
      agent({ id: "job_cc", title: "Read the tests", status: "idle", harness: "claude-code" }),
      makeJob({ id: "job_helper", title: "Write the changelog", status: "idle", parentJobId: "job_parent" }),
      makeJob({
        id: "job_tool",
        title: "Draft the release notes",
        status: "running",
        harness: "codex",
        parentJobId: "job_codex",
      }),
    ]);
    const group = await screen.findByRole("group", {
      name: /Jobs and activity under Review the pull request/,
    });
    // No separate agents group: agents and helpers sit side by side under the parent, each an ordinary job row.
    expect(within(group).queryByRole("group", { name: /Background agents of/ })).not.toBeInTheDocument();
    expect(within(group).queryByRole("button", { name: /agents?,/ })).not.toBeInTheDocument();
    expect(within(group).getByRole("link", { name: "Check the migration, running" })).toHaveAttribute(
      "href",
      jobPath("job_codex"),
    );
    expect(within(group).getByRole("link", { name: "Read the tests, done" })).toHaveAttribute(
      "href",
      jobPath("job_cc"),
    );
    expect(within(group).getByRole("link", { name: "Write the changelog, done" })).toBeInTheDocument();
    expect(within(group).getByRole("link", { name: "Draft the release notes, running" })).toBeInTheDocument();
    // The parent's background command is neither a job row nor a task row here; the job's own view lists it.
    expect(within(group).queryByRole("link", { name: /npm run dev/ })).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /Hide jobs started from Review the pull request/ }),
    );
    expect(screen.queryByRole("link", { name: /Check the migration/ })).not.toBeInTheDocument();
  });

  it("lists an archived agent in Archived like any job", async () => {
    setup([
      makeJob({ id: "job_parent", title: "Review the pull request", status: "idle" }),
      agent({
        id: "job_cc",
        title: "Read the tests",
        status: "idle",
        archivedAt: "2026-10-20T10:00:00.000Z",
      }),
    ]);
    await userEvent.click(await screen.findByRole("button", { name: /Show archived/ }));
    expect(await screen.findByRole("link", { name: /Read the tests/ })).toHaveAttribute(
      "href",
      jobPath("job_cc"),
    );
  });
});
