import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { fieldNotes, marketing } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { InboxPage, SpaceInboxPage } from "./InboxPage";
import type { Notification } from "./notify";

const note = (over: Partial<Notification> = {}): Notification => ({
  id: "ntf_1",
  personId: "usr_sam",
  type: "job_finished",
  kind: "job.finished",
  priority: "info",
  spaceId: marketing.id,
  title: "Draft the post finished",
  body: "The draft is in /work/post.md.",
  link: { route: `/spaces/${marketing.id}/jobs/job_draft` },
  source: { kind: "job", id: "job_draft" },
  request: null,
  createdAt: new Date().toISOString(),
  readAt: null,
  ...over,
});

const approval = note({
  id: "ntf_approve",
  type: "needs_you",
  kind: "job.needs_approval",
  priority: "urgent",
  title: "Run the build script?",
  body: null,
  link: { route: `/spaces/${marketing.id}/jobs/job_build?request=apr_1` },
  request: {
    kind: "approval",
    jobId: "job_build",
    requestId: "apr_1",
    summary: "npm run build",
    options: [
      { id: "opt_deny", label: "Deny", kind: "reject_once" },
      { id: "opt_allow", label: "Allow", kind: "allow_once" },
    ],
  },
});

const question = note({
  id: "ntf_question",
  type: "needs_you",
  kind: "job.question",
  priority: "urgent",
  spaceId: fieldNotes.id,
  title: "Which interviews first?",
  body: null,
  link: { route: `/spaces/${fieldNotes.id}/jobs/job_field?request=q_1` },
  request: { kind: "question", jobId: "job_field", requestId: "q_1", summary: null, options: [] },
});

const global = (tools: Record<string, ToolHandler>, path = "/inbox") =>
  renderPage(<InboxPage />, {
    tools,
    routes: [
      {
        element: <Outlet context={{ spaces: [marketing, fieldNotes] }} />,
        children: [
          { path: "/inbox", element: <InboxPage /> },
          { path: "*", element: <p>Elsewhere</p> },
        ],
      },
    ],
    path,
  });

describe("the inbox", () => {
  it("fetches and focuses a linked review outside the board page without changing it", async () => {
    const { callTool } = global(
      {
        "notifications.list": () => ({ items: [], next: null }),
        "inbox.tasks.list": (input) => {
          const { taskId } = input as { taskId?: string };
          return {
            items: [
              {
                id: taskId ?? "recent",
                title: taskId ? "Older decision" : "Recent task",
                kind: "decision",
                status: "needs_action",
                priority: "normal",
                createdBy: "person",
                createdAt: "2026-12-14T10:00:00.000Z",
              },
            ],
          };
        },
      },
      "/inbox?task=older",
    );
    await waitFor(() => expect(document.activeElement).toHaveAttribute("data-inbox-task", "older"));
    expect(screen.getByText("Recent task")).toBeVisible();
    expect(callTool.mock.calls.filter(([name]) => /update|delete|markRead/.test(name))).toEqual([]);
  });

  it("keeps stored upstream failures out of the row and its tooltip", async () => {
    global({
      "notifications.list": () => ({
        items: [
          note({
            kind: "job.failed",
            title: "A job failed",
            body: 'Draft: 500: {"message":"private-example"}',
          }),
        ],
        next: null,
        unread: 1,
      }),
      "notifications.counts": () => ({ unread: 1, urgent: 0, spaces: {} }),
    });
    const row = await screen.findByText(/temporarily unavailable/);
    expect(row).toHaveTextContent("Try again later");
    expect(row.outerHTML).not.toContain("private-example");
  });

  it("lists every space's notifications with the space named, priority in words, unread marked", async () => {
    const { callTool } = global({
      "notifications.list": () => ({
        items: [note(), question, note({ id: "ntf_old", title: "Backups ran", spaceId: null, readAt: "x" })],
        next: null,
        unread: 2,
      }),
      "notifications.counts": () => ({ unread: 2, urgent: 1, spaces: {} }),
    });
    const list = await screen.findByRole("region", { name: "Notifications" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    // Waiting requests are pinned first under Needs your response; remaining rows sit under their day heading.
    expect(within(list).getByRole("heading", { name: /Needs your response/ })).toBeInTheDocument();
    expect(within(list).getByRole("heading", { name: "Today" })).toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).getByText("Field notes")).toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).getByText("Urgent")).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText("Marketing")).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText("Unread:")).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).queryByText("Unread:")).not.toBeInTheDocument();
    // A question opens its job to be answered there.
    expect(within(rows[0] as HTMLElement).getByRole("link", { name: "Answer" })).toHaveAttribute(
      "href",
      `/spaces/${fieldNotes.id}/jobs/job_field?request=q_1`,
    );
    const first = callTool.mock.calls.find(([name]) => name === "notifications.list");
    expect(first?.[1]).toEqual({ limit: 30, unreadOnly: false });
  });

  it("filters by priority and unread, passing both to the server", async () => {
    const { callTool } = global({
      "notifications.list": () => ({ items: [note()], next: null, unread: 1 }),
      "notifications.counts": () => ({ unread: 1, urgent: 0, spaces: {} }),
    });
    await screen.findByRole("region", { name: "Notifications" });
    await userEvent.click(screen.getByRole("combobox", { name: "Priority" }));
    await userEvent.click(await screen.findByRole("option", { name: "Urgent" }));
    await userEvent.click(
      within(screen.getByRole("radiogroup", { name: "Show" })).getByRole("radio", { name: "Unread" }),
    );
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "notifications.list",
        { limit: 30, unreadOnly: true, priority: "urgent" },
        expect.anything(),
      ),
    );
  });

  it("answers an approval on the row with jobs.respond in its space, then marks it read", async () => {
    const { callTool } = global({
      "notifications.list": () => ({ items: [approval], next: null, unread: 1 }),
      "notifications.counts": () => ({ unread: 1, urgent: 1, spaces: {} }),
      "jobs.respond": () => ({ ok: true }),
      "notifications.markRead": () => ({ updated: 1 }),
    });
    expect(await screen.findByText("npm run build")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "notifications.markRead",
        { ids: ["ntf_approve"] },
        expect.anything(),
      ),
    );
    expect(callTool).toHaveBeenCalledWith(
      "jobs.respond",
      { jobId: "job_build", requestId: "apr_1", optionId: "opt_allow" },
      expect.objectContaining({ space: marketing.id }),
    );
  });

  it("denies with a note to the agent when the deny option takes one", async () => {
    const withNote = {
      ...approval,
      request: approval.request && {
        ...approval.request,
        options: [
          { id: "opt_deny", label: "Deny", kind: "reject_once" as const, feedback: true },
          { id: "opt_allow", label: "Allow", kind: "allow_once" as const },
        ],
      },
    };
    const { callTool } = global({
      "notifications.list": () => ({ items: [withNote], next: null, unread: 1 }),
      "notifications.counts": () => ({ unread: 1, urgent: 1, spaces: {} }),
      "jobs.respond": () => ({ ok: true }),
      "notifications.markRead": () => ({ updated: 1 }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Deny with a note" }));
    const send = screen.getByRole("button", { name: "Deny and send" });
    expect(send).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Tell it what to do instead"), "Run the tests first");
    await userEvent.click(send);
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "jobs.respond",
        { jobId: "job_build", requestId: "apr_1", optionId: "opt_deny", answer: "Run the tests first" },
        expect.objectContaining({ space: marketing.id }),
      ),
    );
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "notifications.markRead",
        { ids: ["ntf_approve"] },
        expect.anything(),
      ),
    );
  });

  it("says why an answer didn't go through, and leaves it unread", async () => {
    const { callTool } = global({
      "notifications.list": () => ({ items: [approval], next: null, unread: 1 }),
      "notifications.counts": () => ({ unread: 1, urgent: 1, spaces: {} }),
      "jobs.respond": () => new Error("This request was already answered."),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Deny" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This request was already answered.");
    expect(callTool.mock.calls.some(([name]) => name === "notifications.markRead")).toBe(false);
  });

  it("opens a notification's link and marks it read", async () => {
    const { callTool, router } = global({
      "notifications.list": () => ({ items: [note()], next: null, unread: 1 }),
      "notifications.counts": () => ({ unread: 1, urgent: 0, spaces: {} }),
      "notifications.markRead": () => ({ updated: 1 }),
    });
    await userEvent.click(await screen.findByRole("link", { name: /Draft the post finished/ }));
    expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/job_draft`);
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("notifications.markRead", { ids: ["ntf_1"] }, expect.anything()),
    );
  });

  it("marks one read from the row without leaving the inbox", async () => {
    const { callTool, router } = global({
      "notifications.list": () => ({ items: [note()], next: null, unread: 1 }),
      "notifications.counts": () => ({ unread: 1, urgent: 0, spaces: {} }),
      "notifications.markRead": () => ({ updated: 1 }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Mark read" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("notifications.markRead", { ids: ["ntf_1"] }, expect.anything()),
    );
    expect(router.state.location.pathname).toBe("/inbox");
  });

  it("says you're all caught up when there is nothing, and loads more pages on request", async () => {
    global({
      "notifications.list": () => ({ items: [], next: null, unread: 0 }),
      "notifications.counts": () => ({ unread: 0, urgent: 0, spaces: {} }),
    });
    expect(await screen.findByText("You're all caught up")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark all read" })).toBeDisabled();
  });

  it("follows the next cursor with Load more", async () => {
    const { callTool } = global({
      "notifications.list": (input) =>
        (input as { cursor?: string }).cursor
          ? { items: [note({ id: "ntf_2", title: "Older one" })], next: null, unread: 2 }
          : { items: [note()], next: "cur_2", unread: 2 },
      "notifications.counts": () => ({ unread: 2, urgent: 0, spaces: {} }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Older one")).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "notifications.list",
      { limit: 30, unreadOnly: false, cursor: "cur_2" },
      expect.anything(),
    );
  });
});

describe("a space's inbox", () => {
  it("lists only that space's notifications and marks all of them read, not every space's", async () => {
    const { callTool } = renderPage(<SpaceInboxPage />, {
      tools: {
        "notifications.list": () => ({ items: [note()], next: null, unread: 1 }),
        "notifications.counts": () => ({
          unread: 5,
          urgent: 0,
          spaces: { [marketing.id]: { unread: 1, urgent: 0 } },
        }),
        "notifications.markRead": () => ({ updated: 1 }),
      },
      route: "/spaces/:spaceId/inbox",
      path: `/spaces/${marketing.id}/inbox`,
    });
    const list = await screen.findByRole("region", { name: "Notifications" });
    // The space is where you are, so rows don't repeat its name.
    expect(within(list).queryByText("Marketing")).not.toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "notifications.list",
      { limit: 30, unreadOnly: false, spaceId: marketing.id },
      expect.anything(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "notifications.markRead",
        { all: true, spaceId: marketing.id },
        expect.anything(),
      ),
    );
  });
});
