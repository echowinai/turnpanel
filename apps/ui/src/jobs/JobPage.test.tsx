import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { JobEvent } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { routeFromLink } from "../shell/desktop";
import { makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { JobPage } from "./JobPage";
import { refreshSettledThread, threadCache } from "./thread-cache";

let seq = 0;
function ev<K extends JobEvent["kind"]>(kind: K, data: Extract<JobEvent, { kind: K }>["data"]): JobEvent {
  seq += 1;
  return {
    id: `evt_${seq}`,
    jobId: "job_1",
    spaceId: marketing.id,
    seq,
    at: "2026-10-20T09:00:00.000Z",
    kind,
    data,
  } as JobEvent;
}

describe("the job page", () => {
  it("keeps a stale job's draft until the person confirms the send", async () => {
    const id = "job_stale_context";
    const send = vi.fn(() => ({ delivered: "turn" }));
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: `/jobs/${id}`,
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id, title: "Review", harness: "claude-code", status: "idle" }),
          events: [
            {
              ...ev("context.updated", { usedTokens: 120_000, windowTokens: 200_000 }),
              jobId: id,
              at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
            },
          ],
          more: false,
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "jobs.send": send,
      },
    });

    // The header carries the reading in a few characters, the rest in its tooltip.
    const reading = await screen.findByText("60% context");
    expect(reading).toHaveAttribute("title", expect.stringContaining("Context ~120k / 200k tokens"));
    expect(reading).toHaveAttribute("title", expect.stringContaining("Cache likely expired"));
    const field = screen.getByRole("textbox", { name: /claude-code/ });
    await userEvent.type(field, "Continue the review{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Continue this job?" });
    expect(within(dialog).getByText(/reprocess about 120k tokens/)).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(field).toHaveTextContent("Continue the review");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await userEvent.click(await screen.findByRole("button", { name: "Send anyway" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(
      { jobId: id, message: { text: "Continue the review", attachments: [] } },
      expect.anything(),
    );
  });

  it("shows a message someone else queued behind the turn until its turn records it", async () => {
    const id = "job_helper_queue";
    const by = { type: "person", id: owner.id } as const;
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: `/jobs/${id}`,
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id, title: "Gemini review", harness: "antigravity", status: "running" }),
          events: [
            { ...ev("turn.started", { by, messageId: "u1" }), jobId: id },
            {
              ...ev("message.user", { messageId: "u1", text: "Review the cut", attachments: [] }),
              jobId: id,
            },
            { ...ev("job.status", { status: "running" }), jobId: id },
            {
              ...ev("notice", {
                level: "info",
                code: "message_queued",
                text: "This harness can't take messages mid-turn, so yours will be sent when this turn ends.",
                queued: { messageId: "u2", text: "Also compare it with the original video" },
              }),
              jobId: id,
            },
          ],
          more: false,
        }),
        "jobs.list": () => ({ items: [], next: null }),
      },
    });
    const bubble = await screen.findByText("Also compare it with the original video");
    expect(bubble.closest("[role=status]")).toHaveTextContent("Queued. It will be sent when this turn ends.");

    const thread = threadCache.peek(owner.id, marketing.id, id);
    if (!thread) throw new Error("Expected the open job's thread");
    act(() =>
      thread.append([
        { ...ev("turn.ended", { outcome: "done" }), jobId: id },
        { ...ev("turn.started", { by, messageId: "u2" }), jobId: id },
        {
          ...ev("message.user", {
            messageId: "u2",
            text: "Also compare it with the original video",
            attachments: [],
          }),
          jobId: id,
        },
      ]),
    );
    expect(screen.getAllByText("Also compare it with the original video")).toHaveLength(1);
    expect(screen.queryByText("Queued. It will be sent when this turn ends.")).not.toBeInTheDocument();
  });

  it("brings back the composer when an open job is restored", async () => {
    const id = "job_restore";
    const by = { type: "person", id: owner.id } as const;
    // The notice in the composer's place, with Restore beside it.
    const archivedNotice = /Restore it to send a message/i;
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: `/jobs/${id}`,
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id, title: "Tidy", archivedAt: "2026-10-20T09:00:00.000Z" }),
          events: [],
          more: false,
        }),
        "jobs.list": () => ({ items: [], next: null }),
      },
    });
    expect(await screen.findByText(archivedNotice)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /Message/ })).not.toBeInTheDocument();

    const thread = threadCache.peek(owner.id, marketing.id, id);
    if (!thread) throw new Error("Expected the open job's thread");
    act(() => thread.append([{ ...ev("job.unarchived", { by }), jobId: id }]));

    expect(screen.queryByText(archivedNotice)).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /Message/ })).toBeInTheDocument();

    act(() => thread.append([{ ...ev("job.archived", { by }), jobId: id }]));
    expect(screen.getByText(archivedNotice)).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /Message/ })).not.toBeInTheDocument();
  });

  it("renders the transcript, groups tool calls, and answers an approval inline", async () => {
    seq = 0;
    const events = [
      ev("job.created", {
        harness: "pi",
        createdBy: { type: "person", id: "usr_01j0000000000000000000sam" },
      }),
      ev("message.user", { messageId: "u1", text: "Tidy the folder", attachments: [] }),
      ev("turn.started", { by: { type: "person", id: "usr_01j0000000000000000000sam" }, messageId: "u1" }),
      ev("thinking", { messageId: "m1", text: "Looking around" }),
      ev("tool.started", { callId: "a", name: "ls", title: "List files", category: "read", input: {} }),
      ev("tool.started", { callId: "b", name: "cat", title: "Read notes", category: "read", input: {} }),
      ev("message.assistant", { messageId: "m1", text: "I found **two** folders." }),
      ev("approval.requested", {
        approvalId: "ap1",
        title: "Delete the old folder",
        detail: "rm -rf old",
        options: [
          { id: "o1", label: "Allow once", kind: "allow_once" },
          { id: "o2", label: "Deny", kind: "reject_once" },
        ],
      }),
    ];
    const respond = vi.fn(() => ({ ok: true }));
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Tidy", status: "waiting" }),
          events,
          more: false,
        }),
        "harnesses.list": () => ({
          items: [
            {
              id: "pi",
              label: "pi",
              permissionModes: [{ id: "approve", label: "Ask first", description: "Asks before acting." }],
              permissionMode: "approve",
              capabilities: {
                rewind: true,
                steering: true,
                compaction: true,
                modelSwitch: true,
                images: true,
                anyModel: true,
              },
            },
          ],
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "jobs.respond": respond,
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    expect(await screen.findByText("Tidy the folder")).toBeInTheDocument();
    expect(screen.getByText("two")).toBeInTheDocument();
    // Two reads in a row are one line.
    expect(screen.getByRole("button", { name: /Read 2 files/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reasoning/ })).toBeInTheDocument();
    // The approval shows once, in the composer's place, and answers from there; the chat keeps one line.
    const request = screen.getByRole("region", { name: "Delete the old folder" });
    expect(within(request).getByText("Permission request")).toBeInTheDocument();
    expect(screen.getAllByText("rm -rf old")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Allow once" })).toHaveLength(1);
    expect(screen.getByText("Delete the old folder: waiting for your answer below.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message pi" })).not.toBeInTheDocument();
    // Reply instead swaps in the composer with a reminder; Show brings the request back.
    await userEvent.click(within(request).getByRole("button", { name: "Reply instead" }));
    expect(screen.getByRole("textbox", { name: "Message pi" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Delete the old folder" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    const again = screen.getByRole("region", { name: "Delete the old folder" });
    await userEvent.click(within(again).getByRole("button", { name: "Allow once" }));
    expect(respond).toHaveBeenCalledWith(
      { jobId: "job_1", requestId: "ap1", optionId: "o1" },
      expect.anything(),
    );
    // Answered, the composer is back at once: the turn is running, and pi can be steered.
    expect(screen.queryByRole("region", { name: "Delete the old folder" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /pi/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Steer" })).toBeInTheDocument();
  });
});

it.each([
  { allowed: true, legacy: false },
  { allowed: false, legacy: false },
  { allowed: true, legacy: true },
])("offers policy-gated Codex sandbox recovery ($allowed, legacy: $legacy)", async ({ allowed, legacy }) => {
  const id = "job_codex_sandbox";
  const person = { type: "person", id: owner.id } as const;
  const message = "Codex could not create the user namespace its sandbox needs in this space.";
  const legacyMessage =
    "Codex's sandbox can't run in this space, because its user namespaces are blocked, so it can't ask before acting here.";
  const order: string[] = [];
  const setMode = vi.fn(() => {
    order.push("setMode");
    return { ok: true, permissionMode: "never", applies: "next_turn" };
  });
  const retry = vi.fn(() => {
    order.push("retry");
    return { delivered: "turn" };
  });
  const events = [
    ev("turn.started", { by: person, messageId: "u1" }),
    ev("message.user", { messageId: "u1", text: "Tidy the folder", attachments: [] }),
    ...(legacy
      ? [
          ev("notice", {
            code: "harness_start_failed",
            level: "warning",
            text: "Codex didn't start. Check it or reinstall it on the space's Tools page.",
          }),
        ]
      : []),
    ev("turn.ended", {
      outcome: "failed",
      error: legacy
        ? {
            code: "unavailable",
            message: legacyMessage,
            retryable: true,
          }
        : { code: "space_sandbox_unavailable", message, retryable: false },
    }),
    ...(legacy
      ? [
          ev("error", {
            code: "harness_failed",
            message: `codex failed 3 times in a row (${legacyMessage}). Send a message to try again.`,
            retryable: true,
          }),
        ]
      : []),
  ].map((event) => ({ ...event, jobId: id, turnId: "t1" }));
  renderPage(<JobPage />, {
    route: "/jobs/:jobId",
    path: `/jobs/${id}`,
    tools: {
      "jobs.get": () => ({
        job: makeJob({
          id,
          title: "Tidy",
          harness: "codex",
          permissionMode: "untrusted",
          status: "failed",
        }),
        events,
        more: false,
      }),
      "harnesses.list": () => ({
        items: [
          {
            id: "codex",
            label: "Codex",
            permissionMode: "untrusted",
            capabilities: { permissionSwitch: "next_turn" },
            permissionModes: [
              { id: "untrusted", label: "Ask first", level: "ask" },
              ...(allowed ? [{ id: "never", label: "Always allow", level: "always", risk: "high" }] : []),
            ],
          },
        ],
      }),
      "jobs.list": () => ({ items: [], next: null }),
      "jobs.setPermissionMode": setMode,
      "jobs.retry": retry,
      "voice.settings.get": () => ({ settings: {}, effective: {} }),
    },
  });

  await screen.findByText(message);
  expect(screen.getAllByText(message)).toHaveLength(1);
  expect(screen.queryByText(/reinstall it/)).not.toBeInTheDocument();
  expect(screen.queryByText(/send a message to try again/i)).not.toBeInTheDocument();
  expect(setMode).not.toHaveBeenCalled();
  const label = "Retry with Always allow";
  if (allowed) {
    const button = await screen.findByRole("button", { name: label });
    expect(screen.getByText(/The space will be the only sandbox/)).toBeInTheDocument();
    await userEvent.click(button);
    // One click: the mode changes, then the failed message runs again in it.
    expect(setMode).toHaveBeenCalledWith({ jobId: id, mode: "never" }, expect.anything());
    await waitFor(() => expect(retry).toHaveBeenCalledWith({ jobId: id }, expect.anything()));
    expect(order).toEqual(["setMode", "retry"]);
  } else {
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
  }
});

describe("switching jobs", () => {
  it("shows the job navigated to, even when it has fewer events than the one before", async () => {
    const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
    const at = (jobId: string, i: number) => ({
      jobId,
      spaceId: marketing.id,
      seq: i + 1,
      id: `evt_${jobId}_${i}`,
      at: "2026-03-07T10:00:00.000Z",
    });
    const conversation = (jobId: string, question: string, answer: string, toolCalls: number): JobEvent[] =>
      [
        { kind: "job.created", data: { harness: "pi", model: "turnpanel-free", createdBy: person } },
        { kind: "turn.started", turnId: "t1", data: { by: person, messageId: "u1" } },
        { kind: "message.user", turnId: "t1", data: { messageId: "u1", text: question, attachments: [] } },
        ...Array.from({ length: toolCalls }, (_, n) => [
          {
            kind: "tool.started",
            turnId: "t1",
            data: { callId: `c${n}`, name: "file", title: `notes/${n}.md`, category: "read", input: {} },
          },
          { kind: "tool.ended", turnId: "t1", data: { callId: `c${n}`, status: "ok" } },
        ]).flat(),
        { kind: "thinking", turnId: "t1", data: { messageId: "r1", text: "Check the notes first." } },
        { kind: "message.assistant", turnId: "t1", data: { messageId: "a1", text: answer } },
        { kind: "turn.ended", turnId: "t1", data: { outcome: "done" } },
      ].map((e, i) => ({ ...e, ...at(jobId, i) }) as JobEvent);
    const jobs: Record<string, JobEvent[]> = {
      job_long: conversation("job_long", "Plan a weekend in Porto", "Take the morning train.", 30),
      job_imported: conversation("job_imported", "What is on my list?", "Eggs, flour and seedlings.", 1),
    };
    const { router } = renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_long",
      tools: {
        "jobs.get": (input) => {
          const { jobId } = input as { jobId: string };
          return {
            job: makeJob({ id: jobId, title: jobId, status: "idle" }),
            events: jobs[jobId],
            more: false,
          };
        },
        "harnesses.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    expect(await screen.findByText("Take the morning train.")).toBeInTheDocument();
    await router.navigate("/jobs/job_imported");
    expect(await screen.findByText("Eggs, flour and seedlings.")).toBeInTheDocument();
    expect(screen.queryByText("Take the morning train.")).not.toBeInTheDocument();
    expect(screen.queryByText("Plan a weekend in Porto")).not.toBeInTheDocument();
  });
});

describe("requests and switching jobs", () => {
  it("keeps each job's requests to itself, and lands on them when the job is opened again", async () => {
    const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
    const at = (jobId: string, i: number) => ({
      jobId,
      spaceId: marketing.id,
      seq: i + 1,
      id: `evt_${jobId}_${i}`,
      at: "2026-03-07T10:00:00.000Z",
    });
    const waiting = (jobId: string, title: string): JobEvent[] =>
      [
        { kind: "job.created", data: { harness: "pi", createdBy: person } },
        { kind: "turn.started", turnId: "t1", data: { by: person, messageId: "u1" } },
        {
          kind: "message.user",
          turnId: "t1",
          data: { messageId: "u1", text: `Ask about ${title}`, attachments: [] },
        },
        {
          kind: "approval.requested",
          turnId: "t1",
          data: {
            approvalId: `ap_${jobId}`,
            title,
            detail: "",
            options: [
              { id: "o1", label: "Allow once", kind: "allow_once" },
              { id: "o2", label: "Deny", kind: "reject_once" },
            ],
          },
        },
      ].map((e, i) => ({ ...e, ...at(jobId, i) }) as JobEvent);
    const jobs: Record<string, JobEvent[]> = {
      job_a: waiting("job_a", "Run the backup"),
      job_b: waiting("job_b", "Send the invoice"),
      job_c: [
        { kind: "job.created", data: { harness: "pi", createdBy: person } },
        { kind: "message.user", data: { messageId: "u1", text: "Nothing to ask", attachments: [] } },
      ].map((e, i) => ({ ...e, ...at("job_c", i) }) as JobEvent),
    };
    const { router } = renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_a",
      tools: {
        "jobs.get": (input) => {
          const { jobId } = input as { jobId: string };
          return {
            job: makeJob({ id: jobId, title: jobId, status: jobId === "job_c" ? "idle" : "waiting" }),
            events: jobs[jobId],
            more: false,
          };
        },
        "harnesses.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    expect(await screen.findByRole("region", { name: "Run the backup" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Reply instead" }));
    expect(screen.queryByRole("region", { name: "Run the backup" })).not.toBeInTheDocument();

    // Another job waiting: its own request, once, in the composer's place.
    await router.navigate("/jobs/job_b");
    expect(await screen.findByRole("region", { name: "Send the invoice" })).toBeInTheDocument();
    expect(screen.queryByText("Run the backup")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Allow once" })).toHaveLength(1);

    // A job with nothing waiting has its composer.
    await router.navigate("/jobs/job_c");
    expect(await screen.findByText("Nothing to ask")).toBeInTheDocument();
    expect(document.querySelector("[data-request-panel]")).toBeNull();
    expect(screen.getByRole("textbox")).toBeInTheDocument();

    // Back on the first, opening it lands on its request again.
    await router.navigate("/jobs/job_a");
    expect(await screen.findByRole("region", { name: "Run the backup" })).toBeInTheDocument();
  });

  it("opens on the request a notification pointed at, at the end of the chat", async () => {
    seq = 0;
    const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
    const ask = (approvalId: string, title: string) =>
      ev("approval.requested", {
        approvalId,
        title,
        detail: "",
        options: [
          { id: "o1", label: "Allow once", kind: "allow_once" },
          { id: "o2", label: "Deny", kind: "reject_once" },
        ],
      });
    const events = [
      ev("job.created", { harness: "pi", createdBy: person }),
      ev("message.user", { messageId: "u1", text: "Tidy up", attachments: [] }),
      ask("ap1", "Delete old drafts"),
      ask("ap2", "Empty the bin"),
    ];
    const { router, callTool } = renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1?request=ap2",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Tidy", status: "waiting" }),
          events,
          more: false,
        }),
        "harnesses.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    const request = await screen.findByRole("region", { name: "Empty the bin" });
    expect(within(request).getByText("2 of 2")).toBeInTheDocument();
    await userEvent.click(within(request).getByRole("button", { name: "Next request" }));
    await userEvent.click(screen.getByRole("button", { name: "Reply instead" }));
    expect(document.querySelector("[data-request-panel]")).toBeNull();
    await act(() => router.navigate("/jobs/job_1?request=ap2"));
    const reopened = await screen.findByRole("region", { name: "Empty the bin" });
    expect(within(reopened).getByRole("heading", { name: "Empty the bin" })).toHaveFocus();
    expect(callTool.mock.calls.some(([name]) => name === "jobs.respond")).toBe(false);
  });
});

describe("desktop links", () => {
  it("routes only pages inside the app", () => {
    expect(routeFromLink("turnpanel://spaces/spc_x/jobs/job_1")).toBe("/spaces/spc_x/jobs/job_1");
    expect(routeFromLink("turnpanel://workspace/audit")).toBe("/workspace/audit");
    expect(routeFromLink("turnpanel://evil/path")).toBeNull();
    expect(routeFromLink("https://example.org/spaces/x")).toBeNull();
  });
});

describe("the job page's message actions", () => {
  const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
  const setup = (rewind: boolean, tools: Record<string, (input: unknown) => unknown> = {}) => {
    seq = 0;
    const events = [
      ev("job.created", { harness: "pi", createdBy: person }),
      ev("turn.started", { by: person, messageId: "u1" }),
      ev("message.user", { messageId: "u1", text: "Tidy the folder", attachments: [] }),
      ev("message.assistant", { messageId: "m1", text: "Done." }),
      ev("turn.ended", { outcome: "done" }),
    ];
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Tidy", status: "idle" }),
          events,
          more: false,
        }),
        "harnesses.list": () => ({
          items: [
            {
              id: "pi",
              label: "pi",
              permissionModes: [{ id: "approve", label: "Ask first", description: "Asks before acting." }],
              permissionMode: "approve",
              capabilities: {
                rewind,
                steering: true,
                compaction: true,
                modelSwitch: true,
                images: true,
                anyModel: true,
              },
            },
          ],
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
        ...tools,
      },
    });
  };

  it("forks through a message and rates a reply with the job tools", async () => {
    const fork = vi.fn(() => makeJob({ id: "job_2", title: "Fork" }));
    const feedback = vi.fn(() => ({ ok: true }));
    setup(true, { "jobs.fork": fork, "jobs.feedback": feedback });
    expect(await screen.findByText("Done.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Good response" }));
    expect(feedback).toHaveBeenCalledWith(
      { jobId: "job_1", messageId: "m1", rating: "up" },
      expect.anything(),
    );
    await userEvent.click(
      screen.getAllByRole("button", { name: "Fork a new job through this message" })[0] as HTMLElement,
    );
    expect(fork).toHaveBeenCalledWith({ jobId: "job_1", messageId: "u1" }, expect.anything());
  });

  it("explains, in a tooltip, why a harness that can't continue from an earlier point has no edit or fork", async () => {
    setup(false);
    expect(await screen.findByText("Done.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit message and run again" })).toBeNull();
    const why = screen.getByRole("button", { name: "Edit and fork are unavailable" });
    expect(why.getAttribute("title")).toMatch(/^pi can't continue from an earlier message/);
  });
});

describe("the job page when the harness isn't signed in", () => {
  it("offers the sign-in beside the failure and in place of the composer, in the sign-in dialog", async () => {
    seq = 0;
    const sam = "usr_01j0000000000000000000sam";
    const events = [
      ev("job.created", { harness: "codex", createdBy: { type: "person", id: sam } }),
      ev("message.user", { messageId: "u1", text: "Fix the tests", attachments: [] }),
      ev("error", {
        code: "auth_required",
        message: "Codex isn't signed in for you in this space.",
        retryable: false,
      }),
    ];
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Fix", harness: "codex" }),
          events,
          more: false,
        }),
        "harnesses.list": () => ({
          items: [
            {
              id: "codex",
              label: "Codex",
              loginFlow: "device_code",
              logins: [{ personId: sam, state: "signed_out", accountLabel: null, checkedAt: null }],
              permissionModes: [{ id: "untrusted", label: "Ask first", description: "Asks first." }],
              permissionMode: "untrusted",
              capabilities: {
                rewind: false,
                steering: false,
                compaction: false,
                modelSwitch: false,
                images: false,
                anyModel: false,
              },
            },
          ],
        }),
        "harnesses.models": () => ({
          harness: "codex",
          items: [],
          defaultModel: null,
          source: "none",
          note: null,
        }),
        "harnesses.login": () => ({
          loginId: "req_1",
          flow: "device_code",
          url: "https://auth.openai.com/codex/device",
          userCode: "H8TX-INYJ0",
          instructions: "Open the link and enter the code.",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        "harnesses.loginStatus": () => ({
          state: "pending",
          accountLabel: null,
          checkedAt: "x",
          message: null,
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    expect(await screen.findByText("Codex isn't signed in for you in this space.")).toBeInTheDocument();
    // The sign-in stands where the composer was: a message would only fail again.
    const panel = await screen.findByRole("region", { name: "Sign in to Codex" });
    expect(within(panel).getByText("You're not signed in to Codex")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("What would you like to do?")).toBeNull();
    await userEvent.click(within(panel).getByRole("button", { name: "Sign in to Codex" }));
    expect(await screen.findByRole("dialog", { name: "Sign in to Codex" })).toBeInTheDocument();
    expect(await screen.findByLabelText("Your code")).toHaveTextContent("H8TX-INYJ0");
  });
});

describe("the job page when a turn failed for want of a sign-in nobody had checked", () => {
  it("puts the sign-in in place of the composer", async () => {
    seq = 0;
    const sam = "usr_01j0000000000000000000sam";
    const events = [
      ev("job.created", { harness: "cursor", createdBy: { type: "person", id: sam } }),
      ev("message.user", { messageId: "u1", text: "hi", attachments: [] }),
      ev("turn.ended", {
        outcome: "failed",
        error: {
          code: "auth_required",
          message: "Cursor isn't signed in for you in this space.",
          retryable: false,
        },
      }),
    ];
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "hi", harness: "cursor" }),
          events,
          more: false,
        }),
        "harnesses.list": () => ({
          items: [
            {
              id: "cursor",
              label: "Cursor",
              loginFlow: "browser",
              accountScope: "space",
              // Cursor's sign-in is per space and was never checked here.
              logins: [],
              permissionModes: [{ id: "ask", label: "Ask first", description: "Asks first." }],
              permissionMode: "ask",
              capabilities: {
                rewind: false,
                steering: false,
                compaction: false,
                modelSwitch: false,
                images: false,
                anyModel: false,
              },
            },
          ],
        }),
        "harnesses.models": () => ({
          harness: "cursor",
          items: [],
          defaultModel: null,
          source: "none",
          note: null,
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    const panel = await screen.findByRole("region", { name: "Sign in to Cursor" });
    expect(within(panel).getByText("Sign in once and it works in this space.")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("What would you like to do?")).toBeNull();
  });
});

describe("a harness's own sub-agent", () => {
  const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
  const at = (jobId: string, i: number) => ({
    jobId,
    spaceId: marketing.id,
    seq: i + 1,
    id: `evt_${jobId}_${i}`,
    at: "2026-10-20T09:00:00.000Z",
  });
  const parentEvents = [
    { kind: "job.created", data: { harness: "claude-code", createdBy: person } },
    { kind: "turn.started", turnId: "t1", data: { by: person, messageId: "u1" } },
    {
      kind: "message.user",
      turnId: "t1",
      data: { messageId: "u1", text: "What changed in October?", attachments: [] },
    },
    {
      kind: "tool.started",
      turnId: "t1",
      data: {
        callId: "toolu_1",
        name: "Agent",
        title: "Agent: Find the release notes",
        category: "other",
        input: {},
        childJobId: "job_child",
      },
    },
    {
      kind: "tool.started",
      turnId: "t1",
      data: {
        callId: "toolu_9",
        name: "Task",
        title: "Agent: Check the build",
        category: "other",
        input: {},
      },
    },
    { kind: "tool.ended", turnId: "t1", data: { callId: "toolu_1", status: "ok", childJobId: "job_child" } },
    { kind: "tool.ended", turnId: "t1", data: { callId: "toolu_9", status: "ok" } },
    {
      kind: "message.assistant",
      turnId: "t1",
      data: { messageId: "a1", text: "Faster sync and CSV export." },
    },
    { kind: "turn.ended", turnId: "t1", data: { outcome: "done" } },
  ].map((e, i) => ({ ...e, ...at("job_parent", i) }) as JobEvent);
  const childEvents = [
    {
      kind: "job.created",
      data: {
        harness: "claude-code",
        createdBy: person,
        parentJobId: "job_parent",
        origin: { kind: "harness_subagent", callId: "toolu_1" },
      },
    },
    { kind: "turn.started", turnId: "t9", data: { by: person, messageId: "u9" } },
    {
      kind: "message.user",
      turnId: "t9",
      data: { messageId: "u9", text: "Look in /work/docs for the release notes.", attachments: [] },
    },
    {
      kind: "message.assistant",
      turnId: "t9",
      data: { messageId: "a9", text: "Faster sync for shared folders." },
    },
    { kind: "turn.ended", turnId: "t9", data: { outcome: "done" } },
  ].map((e, i) => ({ ...e, ...at("job_child", i) }) as JobEvent);
  const parent = makeJob({ id: "job_parent", title: "October changes", harness: "claude-code" });
  const child = makeJob({
    id: "job_child",
    title: "Find the release notes",
    harness: "claude-code",
    parentJobId: "job_parent",
    origin: { kind: "harness_subagent", callId: "toolu_1" },
  });
  const tools = {
    "jobs.get": (input: unknown) => {
      const { jobId } = input as { jobId: string };
      return jobId === "job_child"
        ? { job: child, events: childEvents, more: false }
        : { job: parent, events: parentEvents, more: false };
    },
    "harnesses.list": () => ({
      items: [
        {
          id: "claude-code",
          label: "Claude Code",
          permissionModes: [{ id: "default", label: "Ask first", description: "Asks before acting." }],
          permissionMode: "default",
          capabilities: { rewind: false, steering: false, compaction: true, modelSwitch: true, images: true },
        },
      ],
    }),
    "jobs.list": (input: unknown) => ({
      items: (input as { parentJobId?: string }).parentJobId === "job_parent" ? [child] : [],
      next: null,
    }),
    "voice.settings.get": () => ({ settings: {}, effective: {} }),
  };
  const jobPath = (id: string) => `/spaces/${marketing.id}/jobs/${id}`;

  it("is listed under its parent as built in, and the call that ran it opens its job", async () => {
    const { router } = renderPage(<JobPage />, {
      route: "/spaces/:spaceId/jobs/:jobId",
      path: jobPath("job_parent"),
      tools,
    });
    expect(await screen.findByText("Faster sync and CSV export.")).toBeInTheDocument();
    const subJobs = screen.getByRole("region", { name: "Sub-jobs" });
    expect(subJobs).toHaveTextContent("Find the release notes");
    expect(subJobs).toHaveTextContent("Built in");
    // Each call that ran a sub-agent keeps its own row; only the one with a job links to it.
    const open = screen.getByRole("link", {
      name: "Open the sub-agent's job: Agent: Find the release notes",
    });
    expect(open).toHaveAttribute("href", jobPath("job_child"));
    expect(screen.getByRole("button", { name: /Agent: Check the build/ })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /Open the sub-agent's job/ })).toHaveLength(1);
    await userEvent.click(open);
    expect(router.state.location.pathname).toBe(jobPath("job_child"));
    expect(await screen.findByText("Faster sync for shared folders.")).toBeInTheDocument();
  });

  it("opens read-only, saying who ran it inside which job", async () => {
    renderPage(<JobPage />, {
      route: "/spaces/:spaceId/jobs/:jobId",
      path: jobPath("job_child"),
      tools,
    });
    expect(await screen.findByText("Faster sync for shared folders.")).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "October changes" })).toHaveAttribute(
      "href",
      jobPath("job_parent"),
    );
    expect(screen.getByText(/Run by Claude Code inside/)).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message Claude Code" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit message" })).not.toBeInTheDocument();
  });
});

describe("a link to a call", () => {
  it("scrolls to the call that started a background task and rings it", async () => {
    seq = 0;
    const events = [
      ev("job.created", {
        harness: "pi",
        createdBy: { type: "person", id: "usr_01j0000000000000000000sam" },
      }),
      ev("message.user", { messageId: "u1", text: "Start the dev server", attachments: [] }),
      ev("turn.started", { by: { type: "person", id: "usr_01j0000000000000000000sam" }, messageId: "u1" }),
      ev("tool.started", {
        callId: "call_dev",
        name: "bash",
        title: "npm run dev",
        category: "execute",
        input: {},
      }),
      ev("message.assistant", { messageId: "m1", text: "The server is up." }),
    ];
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1?call=call_dev",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Dev", status: "running" }),
          events,
          more: false,
        }),
        "harnesses.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    const target = await screen.findByLabelText("Notification target");
    expect(target.getAttribute("data-target")).toContain("call_dev");
  });
});

describe("a job's background tasks", () => {
  it("lists them in the job's own view, each opening the job at the call that started it", async () => {
    seq = 0;
    const tasks = [
      {
        taskId: "tsk_1",
        kind: "shell" as const,
        title: "npm run dev",
        status: "running" as const,
        callId: "call_dev",
        startedAt: "2026-10-20T09:01:00.000Z",
      },
      {
        taskId: "tsk_2",
        kind: "monitor" as const,
        title: "Watch the test log",
        status: "failed" as const,
        startedAt: "2026-10-20T09:01:00.000Z",
        endedAt: "2026-10-20T09:02:00.000Z",
      },
    ];
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Dev", status: "idle" }),
          events: [ev("job.created", { harness: "claude-code", createdBy: { type: "person", id: "usr_x" } })],
          more: false,
        }),
        "harnesses.list": () => ({ items: [] }),
        // The space's list is live (the space stream patches it); the sub-jobs list has none.
        "jobs.list": (input) =>
          (input as { parentJobId?: string }).parentJobId
            ? { items: [], next: null }
            : { items: [makeJob({ id: "job_1", title: "Dev", status: "idle", tasks })], next: null },
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    const panel = await screen.findByRole("region", { name: "Background tasks" });
    const rows = within(panel).getAllByRole("link");
    expect(rows.map((r) => r.textContent)).toEqual(["npm run devRunning", "Watch the test logFailed"]);
    expect(rows[0]).toHaveAttribute("href", `/spaces/${marketing.id}/jobs/job_1?call=call_dev`);
    // An ended task stays reachable, dimmed; without a call it opens the job.
    expect(rows[1]).toHaveAttribute("href", `/spaces/${marketing.id}/jobs/job_1`);
    expect(rows[1]?.className).toContain("opacity-60");
  });

  it("shows no panel for a job without background tasks", async () => {
    seq = 0;
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Dev", status: "idle" }),
          events: [ev("message.user", { messageId: "u1", text: "Hello there", attachments: [] })],
          more: false,
        }),
        "harnesses.list": () => ({ items: [] }),
        "jobs.list": () => ({ items: [], next: null }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    expect(await screen.findByText("Hello there")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Background tasks" })).not.toBeInTheDocument();
  });
});

describe("a long thread, loaded a page at a time", () => {
  /** A job of `count` turns, served like `jobs.get`: the latest page, the pages before it, one event whole. */
  function thread(count: number, extra: (n: number) => JobEvent[] = () => []) {
    seq = 0;
    const events: JobEvent[] = [];
    for (let n = 1; n <= count; n++) {
      const by = { type: "person" as const, id: "usr_01j0000000000000000000sam" };
      const turn = [
        ev("turn.started", { by, messageId: `u${n}` }),
        ev("message.user", { messageId: `u${n}`, text: `Question ${n}`, attachments: [] }),
        ...extra(n),
        ev("message.assistant", { messageId: `m${n}`, text: `Answer ${n}` }),
        ev("turn.ended", { outcome: "done" }),
      ];
      events.push(...turn.map((e) => ({ ...e, turnId: `t${n}` })));
    }
    const asked: Record<string, unknown>[] = [];
    const get = (input: unknown) => {
      const i = input as { afterSeq?: number; beforeSeq?: number; latest?: boolean; limit: number };
      asked.push(i as Record<string, unknown>);
      const job = makeJob({ id: "job_1", title: "Long", status: "idle", lastSeq: seq });
      if (i.latest || i.beforeSeq !== undefined) {
        const end = i.latest ? seq + 1 : (i.beforeSeq as number);
        const from = Math.max(1, end - 40);
        return {
          job,
          events: events.filter((e) => e.seq >= from && e.seq < end),
          more: end <= seq,
          from,
          to: end - 1,
          older: from > 1,
          pinned: [],
          earlier: {
            turns: Math.floor((from - 1) / 4),
            workedMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            costUsd: null,
          },
        };
      }
      const after = i.afterSeq ?? 0;
      const got = events.filter((e) => e.seq > after).slice(0, i.limit);
      return { job, events: got, more: false, to: got.at(-1)?.seq ?? after };
    };
    return { get, asked, events };
  }
  const tools = (get: (input: unknown) => unknown) => ({
    "jobs.get": get,
    "harnesses.list": () => ({ items: [] }),
    "jobs.list": () => ({ items: [], next: null }),
    "voice.settings.get": () => ({ settings: {}, effective: {} }),
  });

  it("opens on the latest messages only, and counts the whole job", async () => {
    const { get, asked } = thread(60);
    renderPage(<JobPage />, { route: "/jobs/:jobId", path: "/jobs/job_1", tools: tools(get) });
    expect(await screen.findByText("Answer 60")).toBeInTheDocument();
    expect(screen.queryByText("Question 1")).not.toBeInTheDocument();
    expect(asked[0]).toMatchObject({ latest: true, light: true });
    // The toolbar counts the turns before the page too.
    expect(screen.getAllByText(/\b60 turns\b/).length).toBeGreaterThan(0);
  });

  it("loads the page that holds an old message a link points at, and rings it", async () => {
    const { get, asked } = thread(60);
    renderPage(<JobPage />, { route: "/jobs/:jobId", path: "/jobs/job_1?message=u2", tools: tools(get) });
    const target = await screen.findByLabelText("Notification target");
    expect(target.getAttribute("data-target")).toContain("u2");
    expect(asked.some((a) => a.beforeSeq !== undefined)).toBe(true);
    expect(screen.queryByText(/no longer in the job/)).not.toBeInTheDocument();
  });

  it("says a message a link points at is gone only once every page was searched", async () => {
    const { get } = thread(30);
    renderPage(<JobPage />, { route: "/jobs/:jobId", path: "/jobs/job_1?message=u_gone", tools: tools(get) });
    expect(await screen.findByText(/no longer in the job/)).toBeInTheDocument();
  });

  it("loads a shortened call whole when asked", async () => {
    const { get, events } = thread(2, (n) =>
      n === 2
        ? [
            ev("tool.started", {
              callId: "c1",
              name: "bash",
              title: "Run the tests",
              category: "execute",
              input: {},
            }),
            ev("tool.output", { callId: "c1", text: "THE WHOLE OUTPUT" }),
            ev("tool.ended", { callId: "c1", status: "ok" }),
          ]
        : [],
    );
    const output = events.find((e) => e.kind === "tool.output") as JobEvent;
    const light = (input: unknown) => {
      const page = get(input) as { events: JobEvent[] };
      const i = input as { light?: boolean };
      if (!i.light) return page;
      return {
        ...page,
        events: page.events.map((e) =>
          e.seq === output.seq
            ? ({ ...e, data: { callId: "c1", text: "THE…" }, trimmed: true } as JobEvent)
            : e,
        ),
      };
    };
    renderPage(<JobPage />, { route: "/jobs/:jobId", path: "/jobs/job_1", tools: tools(light) });
    await userEvent.click(await screen.findByRole("button", { name: /Run the tests/ }));
    expect(screen.getByText("THE…")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show all of it" }));
    expect(await screen.findByText("THE WHOLE OUTPUT")).toBeInTheDocument();
  });

  it("draws the whole thread for find, loading the pages before", async () => {
    const { get } = thread(60);
    renderPage(<JobPage />, { route: "/jobs/:jobId", path: "/jobs/job_1", tools: tools(get) });
    expect(await screen.findByText("Answer 60")).toBeInTheDocument();
    await userEvent.keyboard("{Control>}f{/Control}");
    expect(await screen.findByText("Question 1")).toBeInTheDocument();
  });
});

it("shows nested helpers in parent-first order with depth indentation", async () => {
  const items = [
    makeJob({
      id: "job_deep",
      title: "Depth three",
      parentJobId: "job_nested",
      origin: { kind: "harness_subagent" },
    }),
    makeJob({
      id: "job_nested",
      title: "Depth two",
      parentJobId: "job_child",
      origin: { kind: "harness_subagent" },
    }),
    makeJob({
      id: "job_child",
      title: "Depth one",
      parentJobId: "job_1",
      origin: { kind: "harness_subagent" },
    }),
  ];
  renderPage(<JobPage />, {
    route: "/jobs/:jobId",
    path: "/jobs/job_1",
    tools: {
      "jobs.get": () => ({ job: makeJob({ id: "job_1", title: "Root" }), events: [], more: false }),
      "jobs.list": (input) =>
        (input as { descendants?: boolean }).descendants ? { items, next: null } : { items: [], next: null },
      "harnesses.list": () => ({ items: [] }),
      "voice.settings.get": () => ({ settings: {}, effective: {} }),
    },
  });
  const list = await screen.findByRole("region", { name: "Sub-jobs" });
  const rows = within(list).getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining("Depth one"),
    expect.stringContaining("Depth two"),
    expect.stringContaining("Depth three"),
  ]);
  expect(rows[1]).toHaveStyle({ marginInlineStart: "16px" });
  expect(rows[2]).toHaveStyle({ marginInlineStart: "32px" });
});

it("follows descendant pages before building a branch whose parent is on a later page", async () => {
  const child = makeJob({ id: "job_child", title: "Older parent", parentJobId: "job_1" });
  const leaves = Array.from({ length: 50 }, (_, i) =>
    makeJob({ id: `job_leaf_${i}`, title: `Leaf ${i}`, parentJobId: child.id }),
  );
  const calls: unknown[] = [];
  renderPage(<JobPage />, {
    route: "/jobs/:jobId",
    path: "/jobs/job_1",
    tools: {
      "jobs.get": () => ({ job: makeJob({ id: "job_1", title: "Root" }), events: [], more: false }),
      "jobs.list": (input) => {
        const page = input as { descendants?: boolean; cursor?: string };
        if (!page.descendants) return { items: [], next: null };
        calls.push(input);
        return page.cursor === "older" ? { items: [child], next: null } : { items: leaves, next: "older" };
      },
      "harnesses.list": () => ({ items: [] }),
      "voice.settings.get": () => ({ settings: {}, effective: {} }),
    },
  });
  const region = await screen.findByRole("region", { name: "Sub-jobs" });
  expect(within(region).getAllByRole("listitem")).toHaveLength(51);
  expect(within(region).getAllByRole("listitem")[0]?.textContent).toContain("Older parent");
  expect(calls).toContainEqual(expect.objectContaining({ cursor: "older" }));
});

describe("permission modes in the request panel", () => {
  it("uses the shared mode switch and confirms bypass in place without answering directly", async () => {
    const setMode = vi.fn(() => ({ ok: true, permissionMode: "bypassPermissions", applies: "now" }));
    const respond = vi.fn();
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({
            id: "job_1",
            title: "Permission test",
            harness: "claude-code",
            permissionMode: "default",
            status: "waiting",
          }),
          more: false,
          events: [
            ev("approval.requested", {
              approvalId: "apr_switch",
              title: "Run command",
              detail: "echo hello",
              options: [{ id: "once", label: "Allow once", kind: "allow_once" }],
            }),
          ],
        }),
        "harnesses.list": () => ({
          items: [
            {
              id: "claude-code",
              label: "Claude Code",
              permissionMode: "default",
              capabilities: { permissionSwitch: "now" },
              permissionModes: [
                { id: "default", label: "Ask first", description: "Asks before acting." },
                { id: "acceptEdits", label: "Accept edits", description: "Edits without asking." },
                {
                  id: "bypassPermissions",
                  label: "Bypass permissions",
                  description: "Runs without asking.",
                  risk: "high",
                },
              ],
            },
          ],
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "jobs.setPermissionMode": setMode,
        "jobs.respond": respond,
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    const panel = await screen.findByRole("region", { name: "Run command" });
    await userEvent.click(within(panel).getByRole("button", { name: "Permissions: Ask first" }));
    expect(screen.getByRole("option", { name: /Ask first/ })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("option", { name: /Accept edits/ }));
    await waitFor(() =>
      expect(setMode).toHaveBeenCalledWith({ jobId: "job_1", mode: "acceptEdits" }, expect.anything()),
    );
    act(() =>
      threadCache.take(owner.id, marketing.id, "job_1").store.apply([
        ev("job.permission_mode", {
          from: "default",
          to: "acceptEdits",
          label: "Accept edits",
          by: { type: "person", id: owner.id },
          applies: "now",
        }),
      ]),
    );
    expect(panel).toBeInTheDocument();
    expect(screen.getByTitle("Permission mode: Accept edits. Edits without asking.")).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Permissions: Accept edits" }));
    await userEvent.click(screen.getByRole("option", { name: /Bypass permissions/ }));
    expect(setMode).toHaveBeenCalledTimes(1);
    expect(within(panel).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(
      within(panel).getByText("The agent will run commands and edit files without asking."),
    ).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Use Bypass permissions" }));
    await waitFor(() =>
      expect(setMode).toHaveBeenCalledWith({ jobId: "job_1", mode: "bypassPermissions" }, expect.anything()),
    );
    expect(respond).not.toHaveBeenCalled();
    expect(within(panel).getByRole("link", { name: "Permission settings" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Reply instead" })).toBeInTheDocument();
  });
});

describe("job options in the top bar (ticket #226)", () => {
  it("changes the permission mode from the top bar the composer's way, and both show the new mode", async () => {
    const setMode = vi.fn(() => ({ ok: true, permissionMode: "acceptEdits", applies: "next_turn" }));
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({
            id: "job_1",
            title: "Top bar test",
            harness: "claude-code",
            permissionMode: "default",
          }),
          more: false,
          events: [],
        }),
        "harnesses.list": () => ({
          items: [
            {
              id: "claude-code",
              label: "Claude Code",
              loginFlow: "none",
              permissionMode: "default",
              capabilities: { permissionSwitch: "next_turn" },
              permissionModes: [
                { id: "default", label: "Ask first", description: "Asks before acting." },
                { id: "acceptEdits", label: "Accept edits", description: "Edits without asking." },
              ],
            },
          ],
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "jobs.setPermissionMode": setMode,
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    const bar = within(await screen.findByRole("region", { name: "Job details" }));
    await userEvent.click(await bar.findByRole("button", { name: "Permission mode: Ask first" }));
    expect(await screen.findByText("Applies from the next turn.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: /Accept edits/ }));
    await waitFor(() =>
      expect(setMode).toHaveBeenCalledWith({ jobId: "job_1", mode: "acceptEdits" }, expect.anything()),
    );
    act(() =>
      threadCache.take(owner.id, marketing.id, "job_1").store.apply([
        ev("job.permission_mode", {
          from: "default",
          to: "acceptEdits",
          label: "Accept edits",
          by: { type: "person", id: owner.id },
          applies: "next_turn",
        }),
      ]),
    );
    expect(await bar.findByRole("button", { name: "Permission mode: Accept edits" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Permissions: Accept edits" })).toBeInTheDocument();
  });
});

describe("coming back to a job that finished while away", () => {
  it("doesn't show the turn still running from the copy held, and shows how it ended once caught up", async () => {
    const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
    const at = (jobId: string, i: number) => ({
      jobId,
      spaceId: marketing.id,
      seq: i + 1,
      id: `evt_${jobId}_${i}`,
      at: "2026-03-07T10:00:00.000Z",
    });
    const mid = (
      [
        { kind: "job.created", data: { harness: "pi", model: "turnpanel-free", createdBy: person } },
        { kind: "turn.started", turnId: "t1", data: { by: person, messageId: "u1" } },
        {
          kind: "message.user",
          turnId: "t1",
          data: { messageId: "u1", text: "Sort the photos", attachments: [] },
        },
        {
          kind: "tool.started",
          turnId: "t1",
          data: { callId: "c1", name: "ls", title: "List photos", category: "read", input: {} },
        },
      ] as const
    ).map((e, i) => ({ ...e, ...at("job_a", i) }) as JobEvent);
    const rest = (
      [
        { kind: "tool.ended", turnId: "t1", data: { callId: "c1", status: "ok" } },
        { kind: "message.assistant", turnId: "t1", data: { messageId: "a1", text: "Sorted into 4 albums." } },
        { kind: "turn.ended", turnId: "t1", data: { outcome: "done" } },
      ] as const
    ).map((e, i) => ({ ...e, ...at("job_a", mid.length + i) }) as JobEvent);
    const other = (
      [
        { kind: "job.created", data: { harness: "pi", model: "turnpanel-free", createdBy: person } },
        {
          kind: "message.user",
          turnId: "t1",
          data: { messageId: "u1", text: "Draft the invite", attachments: [] },
        },
      ] as const
    ).map((e, i) => ({ ...e, ...at("job_b", i) }) as JobEvent);
    // Job A runs while it is open; by the time the person comes back the job list says it is done.
    let aStatus: "running" | "idle" = "running";
    let release: () => void = () => {};
    const caughtUp = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { router, queryClient } = renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_a",
      tools: {
        "jobs.get": async (input) => {
          const { jobId, afterSeq } = input as { jobId: string; afterSeq?: number };
          if (jobId === "job_b")
            return { job: makeJob({ id: "job_b", title: "B", status: "idle" }), events: other, more: false };
          if (afterSeq === undefined)
            return { job: makeJob({ id: "job_a", title: "A", status: "running" }), events: mid, more: false };
          // The catch-up on coming back: held until the test lets it land.
          await caughtUp;
          return { job: makeJob({ id: "job_a", title: "A", status: "idle" }), events: rest, more: false };
        },
        "harnesses.list": () => ({ items: [] }),
        "jobs.list": () => ({
          items: [
            makeJob({ id: "job_a", title: "A", status: aStatus }),
            makeJob({ id: "job_b", title: "B" }),
          ],
          next: null,
        }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    expect(await screen.findByText("Sort the photos")).toBeInTheDocument();
    await router.navigate("/jobs/job_b");
    expect(await screen.findByText("Draft the invite")).toBeInTheDocument();
    // Job A finishes while B is open: the space stream refreshes the job list.
    aStatus = "idle";
    await act(() => queryClient.invalidateQueries());
    await router.navigate("/jobs/job_a");
    // The copy held still has the turn running; it isn't shown while the catch-up is on its way.
    expect(await screen.findByRole("status", { name: "Loading the transcript" })).toBeInTheDocument();
    expect(screen.queryByText("Sort the photos")).not.toBeInTheDocument();
    release();
    expect(await screen.findByText("Sorted into 4 albums.")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading the transcript" })).not.toBeInTheDocument();
  });
});

describe("a job that finished while another was open", () => {
  it("opens finished at once, caught up as it settled, with no wait", async () => {
    const person = { type: "person", id: "usr_01j0000000000000000000sam" } as const;
    const at = (jobId: string, i: number) => ({
      jobId,
      spaceId: marketing.id,
      seq: i + 1,
      id: `evt_${jobId}_${i}`,
      at: "2026-03-07T10:00:00.000Z",
    });
    const mid = (
      [
        { kind: "job.created", data: { harness: "pi", model: "turnpanel-free", createdBy: person } },
        { kind: "turn.started", turnId: "t1", data: { by: person, messageId: "u1" } },
        {
          kind: "message.user",
          turnId: "t1",
          data: { messageId: "u1", text: "Sort the photos", attachments: [] },
        },
        {
          kind: "tool.started",
          turnId: "t1",
          data: { callId: "c1", name: "ls", title: "List photos", category: "read", input: {} },
        },
      ] as const
    ).map((e, i) => ({ ...e, ...at("job_c", i) }) as JobEvent);
    const rest = (
      [
        { kind: "tool.ended", turnId: "t1", data: { callId: "c1", status: "ok" } },
        { kind: "message.assistant", turnId: "t1", data: { messageId: "a1", text: "Sorted into 4 albums." } },
        { kind: "turn.ended", turnId: "t1", data: { outcome: "done" } },
      ] as const
    ).map((e, i) => ({ ...e, ...at("job_c", mid.length + i) }) as JobEvent);
    const other = (
      [
        { kind: "job.created", data: { harness: "pi", model: "turnpanel-free", createdBy: person } },
        {
          kind: "message.user",
          turnId: "t1",
          data: { messageId: "u1", text: "Draft the invite", attachments: [] },
        },
      ] as const
    ).map((e, i) => ({ ...e, ...at("job_d", i) }) as JobEvent);
    let cStatus: "running" | "idle" = "running";
    // Coming back, the view still asks for anything newer; it has nothing to add and is held, so a wait would show.
    const never = new Promise<never>(() => {});
    const { router, queryClient, client } = renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_c",
      tools: {
        "jobs.get": (input) => {
          const { jobId, afterSeq } = input as { jobId: string; afterSeq?: number };
          if (jobId === "job_d")
            return { job: makeJob({ id: "job_d", title: "D", status: "idle" }), events: other, more: false };
          if (afterSeq === undefined)
            return { job: makeJob({ id: "job_c", title: "C", status: "running" }), events: mid, more: false };
          if (afterSeq < mid.length + rest.length)
            return { job: makeJob({ id: "job_c", title: "C", status: "idle" }), events: rest, more: false };
          return never;
        },
        "harnesses.list": () => ({ items: [] }),
        "jobs.list": () => ({
          items: [
            makeJob({ id: "job_c", title: "C", status: cStatus }),
            makeJob({ id: "job_d", title: "D" }),
          ],
          next: null,
        }),
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    expect(await screen.findByText("Sort the photos")).toBeInTheDocument();
    await router.navigate("/jobs/job_d");
    expect(await screen.findByText("Draft the invite")).toBeInTheDocument();
    // Job C settles while D is open: the space's job stream reports it.
    cStatus = "idle";
    refreshSettledThread(client, owner.id, marketing.id, "job_c", "idle");
    await act(() => queryClient.invalidateQueries());
    const thread = threadCache.peek(owner.id, marketing.id, "job_c");
    await waitFor(() => expect(thread?.looksLive).toBe(false));
    await act(() => router.navigate("/jobs/job_c"));
    // No wait: the finished thread is there at once.
    expect(screen.getByText("Sorted into 4 albums.")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading the transcript" })).not.toBeInTheDocument();
  });
});

describe("attaching a file while the agent is working (ticket #197)", () => {
  it("keeps the file through a request, new output and the turn ending, and sends it with the next message", async () => {
    seq = 0;
    const by = { type: "person", id: owner.id } as const;
    const events = [
      ev("job.created", { harness: "pi", createdBy: by }),
      ev("message.user", { messageId: "u1", text: "Tidy the folder", attachments: [] }),
      ev("turn.started", { by, messageId: "u1" }),
    ];
    const write = vi.fn(() => ({}));
    const send = vi.fn(() => ({ delivered: "queued" }));
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Tidy", status: "running" }),
          events,
          more: false,
        }),
        "harnesses.list": () => ({
          items: [
            {
              id: "pi",
              label: "pi",
              permissionModes: [],
              permissionMode: "approve",
              capabilities: { steering: false, images: true },
            },
          ],
        }),
        "jobs.list": () => ({ items: [], next: null }),
        "jobs.send": send,
        "files.write": write,
        "voice.settings.get": () => ({ settings: {}, effective: {} }),
      },
    });
    const field = await screen.findByRole("textbox", { name: /pi/ });
    const file = new File(["x"], "shot.png", { type: "image/png" });
    fireEvent.paste(field, {
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
        files: [file],
      },
    });
    expect(await screen.findAllByRole("button", { name: "Remove shot.png" })).not.toHaveLength(0);
    const apply = (more: JobEvent[]) =>
      act(() => threadCache.take(owner.id, marketing.id, "job_1").store.apply(more));
    // The agent asks for permission mid-turn: the request takes the composer's place for a moment.
    apply([
      ev("message.assistant", { messageId: "m1", text: "Looking around" }),
      ev("approval.requested", {
        approvalId: "ap1",
        title: "List the folder",
        detail: "ls",
        options: [{ id: "o1", label: "Allow once", kind: "allow_once" }],
      }),
    ]);
    expect(screen.queryByRole("textbox", { name: /pi/ })).not.toBeInTheDocument();
    apply([ev("approval.resolved", { approvalId: "ap1", optionId: "o1", by })]);
    expect(await screen.findAllByRole("button", { name: "Remove shot.png" })).not.toHaveLength(0);
    apply([ev("message.assistant", { messageId: "m2", text: "Done looking" })]);
    expect(screen.getAllByRole("button", { name: "Remove shot.png" })).not.toHaveLength(0);
    apply([ev("turn.ended", { outcome: "done" })]);
    expect(screen.getAllByRole("button", { name: "Remove shot.png" })).not.toHaveLength(0);
    // Sent, it carries the file, which went up only the once.
    await userEvent.type(screen.getByRole("textbox", { name: /pi/ }), "This one too");
    await userEvent.click(screen.getByRole("button", { name: /^(Send|Queue)$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(write).toHaveBeenCalledTimes(1);
    const path = (write.mock.calls[0] as unknown as [{ path: string }])[0].path;
    expect(send).toHaveBeenCalledWith(
      { jobId: "job_1", message: { text: "This one too", attachments: [expect.objectContaining({ path })] } },
      expect.anything(),
    );
  });

  it("copies a debug log of the run from the job menu without the conversation", async () => {
    seq = 0;
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderPage(<JobPage />, {
      route: "/jobs/:jobId",
      path: "/jobs/job_1",
      getJson: (path) => (path === "/api/v1/version" ? { version: "9.9.9", edition: "community" } : {}),
      tools: {
        "jobs.get": () => ({
          job: makeJob({ id: "job_1", title: "Private plans", harness: "claude-code", status: "failed" }),
          events: [
            ev("message.user", { messageId: "u1", text: "A private prompt", attachments: [] }),
            ev("error", { code: "harness_exit", message: "Exited 1", retryable: false }),
          ],
          more: false,
        }),
        "jobs.list": () => ({ items: [], next: null }),
      },
    });
    await screen.findByText("A private prompt");
    await userEvent.click(screen.getByRole("button", { name: "Job actions" }));
    expect(await screen.findByRole("menuitem", { name: "Move to space" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: "Copy debug log" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const log = writeText.mock.calls[0]?.[0] ?? "";
    expect(log).toContain("Job id: job_1");
    expect(log).toContain("Harness: claude-code");
    expect(log).toContain("- error harness_exit: Exited 1");
    expect(log).not.toContain("A private prompt");
    expect(log).not.toContain("Private plans");
    expect(log).not.toContain(marketing.name);
  });
});
