import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { filterRuns, type RunEntry, RunsFeed } from "./RunsFeed";

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const run = (id: string, status: string, jobId: string | null, minutesAgo = 0) => ({
  id,
  automationId: "a1",
  trigger: "schedule",
  scheduledFor: null,
  startedAt: at(minutesAgo),
  endedAt: status === "running" ? null : at(minutesAgo),
  status,
  reason: null,
  exitCode: null,
  attempt: 1,
  jobId,
  outputBlobId: null,
  outputTail: null,
});

const tools = {
  "automations.runs": () => ({
    items: [
      run("r1", "running", "job_1", 1),
      run("r2", "failed", null, 2),
      run("r3", "succeeded", "job_3", 3),
    ],
    next: null,
  }),
  "automations.list": () => ({ items: [{ id: "a1", name: "Weekly report", actionType: "job" }] }),
};

describe("RunsFeed", () => {
  it("labels each run, watches a live one and opens a finished one", async () => {
    renderPage(<RunsFeed space={marketing} />, { tools });
    const list = await screen.findByRole("list", { name: "Runs" });
    expect(within(list).getAllByText("Job run")).toHaveLength(3);
    const links = within(list).getAllByRole("link");
    expect(links[0]).toHaveAttribute("href", "/spaces/spc_marketing/jobs/job_1");
    expect(within(links[0] as HTMLElement).getByText("Watch live")).toBeInTheDocument();
    expect(within(links[1] as HTMLElement).getByText("Open job")).toBeInTheDocument();
    expect(screen.getByText("3/3")).toBeInTheDocument();
  });

  it("filters by status", async () => {
    renderPage(<RunsFeed space={marketing} />, { tools });
    await screen.findByRole("list", { name: "Runs" });
    await userEvent.click(screen.getByRole("combobox", { name: "Status" }));
    await userEvent.click(await screen.findByRole("option", { name: "Failed" }));
    expect(screen.getByText("1/3")).toBeInTheDocument();
  });

  it("filters pure entries", () => {
    const e = (status: string) => ({ run: run("x", status, null) }) as unknown as RunEntry;
    expect(filterRuns([e("failed"), e("succeeded")], "failed")).toHaveLength(1);
    expect(filterRuns([e("failed"), e("succeeded")], "any")).toHaveLength(2);
  });

  it("says when nothing has run", async () => {
    renderPage(<RunsFeed space={marketing} />, {
      tools: { ...tools, "automations.runs": () => ({ items: [], next: null }) },
    });
    expect(await screen.findByText("No runs yet")).toBeInTheDocument();
  });
});
