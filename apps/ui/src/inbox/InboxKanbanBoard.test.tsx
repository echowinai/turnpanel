import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { InboxTask } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { InboxKanbanBoard } from "./InboxKanbanBoard";

const sampleTask = (over: Partial<InboxTask> = {}): InboxTask => ({
  id: "tsk_1",
  personId: "usr_sam",
  title: "Choose Q1 pricing tier",
  description: "Pick between $19/mo starter or $29/mo pro.",
  kind: "decision",
  status: "needs_action",
  priority: "urgent",
  createdBy: "director",
  spaceId: marketing.id,
  jobId: "job_1",
  outcomeId: null,
  linkRoute: `/spaces/${marketing.id}/jobs/job_1`,
  response: null,
  dueAt: null,
  resolvedAt: null,
  createdAt: "2026-12-14T10:00:00.000Z",
  updatedAt: "2026-12-14T10:00:00.000Z",
  ...over,
});

describe("InboxKanbanBoard", () => {
  it("focuses the linked task without moving it", () => {
    const { callTool } = renderPage(
      <InboxKanbanBoard tasks={[sampleTask(), sampleTask({ id: "tsk_2" })]} />,
      { path: "/inbox?task=tsk_2", route: "/inbox" },
    );
    expect(document.activeElement).toHaveAttribute("data-inbox-task", "tsk_2");
    expect(callTool).not.toHaveBeenCalled();
  });
  it("groups tasks into Kanban columns, adds new tasks, and submits inline responses to Director", async () => {
    const decision = sampleTask();
    const feedback = sampleTask({
      id: "tsk_2",
      title: "Review landing page copy",
      kind: "feedback",
      status: "backlog",
      priority: "normal",
    });

    const { callTool } = renderPage(<InboxKanbanBoard tasks={[decision, feedback]} spaces={[marketing]} />, {
      tools: {
        "inbox.tasks.create": () => ({ task: sampleTask({ id: "tsk_3", title: "New task" }) }),
        "inbox.tasks.update": () => ({ task: { ...decision, status: "done", response: "Go with $29 pro" } }),
        "inbox.tasks.delete": () => ({ ok: true }),
      },
    });

    expect(screen.getByText("Choose Q1 pricing tier")).toBeInTheDocument();
    expect(screen.getByText("Review landing page copy")).toBeInTheDocument();

    // Respond inline to a Director decision card -> calls inbox.tasks.update with status done + response.
    const card = screen.getByText("Choose Q1 pricing tier").closest("article") as HTMLElement;
    await userEvent.click(within(card).getByRole("button", { name: "Decide" }));
    await userEvent.type(
      within(card).getByLabelText("Response for Choose Q1 pricing tier"),
      "Go with $29 pro",
    );
    await userEvent.click(within(card).getByRole("button", { name: /Send & resolve/i }));

    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "inbox.tasks.update",
        { taskId: "tsk_1", status: "done", response: "Go with $29 pro" },
        expect.anything(),
      ),
    );

    // Quick-add a task right on the board.
    await userEvent.click(screen.getByRole("button", { name: /Add task/i }));
    await userEvent.type(screen.getByLabelText("Task title"), "Share weekly metrics");
    await userEvent.click(screen.getByRole("button", { name: "Add to board" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "inbox.tasks.create",
        expect.objectContaining({ title: "Share weekly metrics", kind: "task", priority: "normal" }),
        expect.anything(),
      ),
    );
  });
});
