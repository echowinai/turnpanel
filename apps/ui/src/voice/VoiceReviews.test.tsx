import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DirectorStatus } from "@turnpanel/api";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { RAIL_KEY, StreamProvider, toolKey } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { LiveVoicePill } from "../director/VoicePill";
import { fieldNotes, makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import type { VoiceClient, VoiceSnapshot } from "./client";
import { ReviewQueue, VoiceReviews } from "./VoiceReviews";

afterEach(() => localStorage.clear());
const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const status = { attention: 0, jobId: "job_director", spaceId: "spc_director" } as DirectorStatus;
const question = { seq: 2, kind: "question.asked", data: { questionId: "q_one", text: "Private question" } };
const approval = {
  seq: 1,
  kind: "approval.requested",
  data: { approvalId: "ap_one", title: "Private command", options: [] },
};
const job = makeJob({ id: "job_one", title: "Private title", status: "waiting" });
const empty = () => ({ items: [], next: null });
const sources = {
  "jobs.list": empty,
  "director.work": empty,
  "director.overview": () => ({ spaces: [] }),
  "inbox.tasks.list": empty,
  "notifications.list": empty,
  "spaces.list": () => ({ items: [marketing, fieldNotes] }),
};

it("reviews a pre-existing request across spaces, follows external resolution and drops revoked spaces", async () => {
  let events = [approval, question];
  const listeners = new Map<string, (raw: unknown) => void>();
  let connection: (s: string) => void = () => {};
  const stream = {
    close: vi.fn(),
    currentStatus: () => "open",
    onStatusChange: (f: typeof connection) => {
      connection = f;
      return () => {};
    },
    subscribe: (topic: string, _after: number, listener: (raw: unknown) => void) => {
      listeners.set(topic, listener);
      return () => listeners.delete(topic);
    },
  } as unknown as StreamClient;
  const stop = vi.fn();
  const client = { stop, onLevel: () => () => {} } as unknown as VoiceClient;
  const snapshot = {
    state: "listening",
    phase: "live",
    recording: true,
    lines: [],
  } as unknown as VoiceSnapshot;
  const { router, queryClient, callTool } = renderPage(
    <StreamProvider client={stream}>
      <LiveVoicePill
        client={client}
        snapshot={snapshot}
        controls={<span>Options</span>}
        reviews={(onReview, compact) => (
          <VoiceReviews status={status} compact={compact} onReview={onReview} />
        )}
      />
    </StreamProvider>,
    {
      route: "*",
      path: "/settings",
      tools: {
        ...sources,
        "jobs.list": (input) =>
          (input as { cursor?: string }).cursor
            ? { items: [job], next: null }
            : { items: [{ ...job, id: "job_other" }], next: "older" },
        "jobs.get": (input) =>
          (input as { jobId: string }).jobId === job.id
            ? { job, pinned: events.slice(0, -1), events: events.slice(-1), to: 2 }
            : { job: { ...job, id: "job_other", ownerId: "usr_other" }, events: [question] },
      },
    },
  );
  act(() => {
    queryClient.setQueryData(RAIL_KEY, { [marketing.id]: { attention: 2 } });
  });
  await screen.findByText("1 of 2");
  expect(screen.queryByText(/Private/)).toBeNull();
  await click("Minimize voice controls");
  await click("Next review");
  await click("Review");
  expect(router.state.location.pathname + router.state.location.search).toBe(
    "/spaces/spc_marketing/jobs/job_one?request=q_one",
  );
  expect(screen.getByText("2 of 2")).toBeVisible();
  expect(screen.getByRole("button", { name: "Mute microphone" })).toBeVisible();
  expect(screen.getByRole("button", { name: "End the voice session" })).toBeVisible();
  expect(stop).not.toHaveBeenCalled();
  await act(() => router.navigate("/settings"));
  events = [approval];
  act(() => listeners.get("job:job_one")?.({ kind: "question.answered" }));
  await screen.findByText("1 of 1");
  expect(screen.getByText("Approval")).toBeVisible();
  events = [approval, question];
  act(() => listeners.get("workspace:rail")?.({ spaceId: marketing.id, attention: 2 }));
  await screen.findByText("2 of 2");
  act(() => connection("reconnecting"));
  events = [question];
  act(() => connection("open"));
  await screen.findByText("1 of 1");
  expect(screen.getByText("Question")).toBeVisible();
  act(() => {
    queryClient.setQueryData(toolKey("spaces.list", null, {}), { items: [fieldNotes] });
  });
  await waitFor(() => expect(screen.queryByText("Review")).toBeNull());
  expect(callTool.mock.calls.filter(([n]) => /respond|dismiss|markRead|cancel/.test(n))).toEqual([]);
});

it("isolates ignored ids per person across remounts and keeps replacements visible", async () => {
  const item = {
    key: "request_A",
    kind: "Approval",
    context: "Field notes",
    route: "/director/chat?request=request_A",
  };
  const queue = (personId: string, key: string) => (
    <MemoryRouter>
      <ReviewQueue key={personId} items={[{ ...item, key }]} personId={personId} onReview={() => {}} />
    </MemoryRouter>
  );
  const first = render(queue("sam", item.key));
  await click("Review");
  expect(screen.getByText("Approval")).toBeVisible();
  await click("Ignore");
  expect(screen.queryByText("Review")).toBeNull();
  first.unmount();
  const next = render(queue("sam", item.key));
  expect(screen.queryByText("Review")).toBeNull();
  next.rerender(queue("lee", item.key));
  expect(screen.getByText("Review")).toBeVisible();
  next.rerender(queue("sam", "request_B"));
  expect(screen.getByText("Review")).toBeVisible();
  expect(JSON.stringify(localStorage)).not.toContain("Field notes");
});

it("checks assigned approvals in delegated jobs, deduplicates helpers and targets Director input", async () => {
  const { router } = renderPage(
    <VoiceReviews status={{ ...status, attention: 1 }} compact={false} onReview={() => {}} />,
    {
      route: "*",
      path: "/",
      tools: {
        ...sources,
        "director.work": () => ({
          items: [{ spaceId: marketing.id, waiting: [{ jobId: job.id }, { jobId: job.id }] }],
        }),
        "jobs.get": (_, ctx) =>
          ctx.space === marketing.id
            ? {
                job: { ...job, ownerId: "usr_else" },
                events: [{ ...approval, data: { ...approval.data, forPerson: owner } }, question],
              }
            : {
                job: { ...job, id: status.jobId, spaceId: status.spaceId },
                events: [
                  {
                    seq: 1,
                    kind: "elicitation.requested",
                    data: { elicitationId: "form_1", message: "Private form" },
                  },
                ],
              },
      },
    },
  );
  await screen.findByText("1 of 2");
  expect(screen.getByText("Approval")).toBeVisible();
  await click("Next review");
  expect(screen.getByText("Input")).toBeVisible();
  await click("Review");
  expect(router.state.location.pathname + router.state.location.search).toBe("/director/chat?request=form_1");
});

it("checks read personal notices against the job and removes resolved requests without an Inbox mutation", async () => {
  const notice = {
    personId: owner.id,
    spaceId: marketing.id,
    kind: "job.question",
    readAt: "2026-11-10",
    request: { jobId: job.id, requestId: "q_one", summary: "Private" },
  };
  let answered = false;
  const { queryClient, callTool } = renderPage(
    <VoiceReviews status={status} compact={false} onReview={() => {}} />,
    {
      tools: {
        ...sources,
        "notifications.list": () => ({ items: [notice], next: null }),
        "jobs.list": () => ({ items: [job], next: null }),
        "jobs.get": () => ({
          job,
          pinned: [question],
          events: answered
            ? [{ seq: 3, kind: "question.answered", data: { questionId: "q_one", answer: "Private" } }]
            : [],
        }),
      },
    },
  );
  await screen.findByText("Question");
  answered = true;
  await act(() => queryClient.invalidateQueries({ queryKey: ["voice-reviews"] }));
  await waitFor(() => expect(screen.queryByText("Review")).toBeNull());
  expect(callTool.mock.calls.some(([name]) => name === "notifications.markRead")).toBe(false);
});

it("uses exact service and personal action board destinations, without rendering their contents", async () => {
  const service = { spaceId: marketing.id, serviceId: "svc_garden", proposalId: "proposal_1" };
  const task = {
    id: "task_one",
    personId: owner.id,
    kind: "decision",
    status: "needs_action",
    title: "Private",
    spaceId: fieldNotes.id,
  };
  const { router } = renderPage(
    <VoiceReviews
      status={{ ...status, serviceReviews: [service], attention: 1 }}
      compact={false}
      onReview={() => {}}
    />,
    {
      route: "*",
      path: "/",
      tools: {
        ...sources,
        "inbox.tasks.list": () => ({
          items: [
            task,
            { ...task, id: "else", personId: "usr_else" },
            { ...task, id: "old", status: "done" },
          ],
        }),
      },
    },
  );
  await screen.findByText("1 of 2");
  expect(screen.queryByText("Private")).toBeNull();
  await click("Review");
  expect(router.state.location.pathname + router.state.location.search).toBe(
    "/spaces/spc_marketing/automations/services/svc_garden?proposal=proposal_1",
  );
  await click("Next review");
  await click("Review");
  expect(router.state.location.pathname + router.state.location.search).toBe("/inbox?task=task_one");
  expect(screen.getByText("2 of 2")).toBeVisible();
});

it("only shows a browser handoff while the browser confirms it and never takes control", async () => {
  const input = vi.fn();
  let emit: ((event: unknown) => void) | undefined;
  const stream = {
    currentStatus: () => "open",
    onStatusChange: () => () => {},
    subscribe: () => () => {},
    close: vi.fn(),
    open: (_topic: string, h: { onEvent: (e: unknown) => void }) => {
      emit = h.onEvent;
      return { input, close: vi.fn() };
    },
  } as unknown as StreamClient;
  const { queryClient, router } = renderPage(
    <StreamProvider client={stream}>
      <VoiceReviews status={status} compact={false} onReview={() => {}} />
    </StreamProvider>,
    {
      route: "*",
      path: "/",
      tools: {
        ...sources,
        "notifications.list": () => ({
          items: [
            {
              id: "notice",
              kind: "job.browser_handoff",
              personId: owner.id,
              spaceId: marketing.id,
              source: { kind: "job", id: job.id },
            },
          ],
        }),
        "jobs.list": () => ({ items: [{ ...job, status: "running" }], next: null }),
      },
    },
  );
  act(() => {
    queryClient.setQueryData(RAIL_KEY, { [marketing.id]: { running: true } });
  });
  await waitFor(() => expect(emit).toBeDefined());
  const state = {
    type: "state",
    status: "running",
    tabs: [],
    watching: null,
    video: "jpeg",
    controller: null,
    canControl: true,
  };
  act(() => emit?.({ ...state, handoff: { jobId: job.id, reason: "Private reason" } }));
  await screen.findByText("Browser handoff");
  expect(screen.queryByText("Private reason")).toBeNull();
  await click("Review");
  expect(router.state.location.search).toBe("?handoff=job_one");
  expect(input.mock.calls).toEqual([[{ type: "pause", paused: true }]]);
  act(() => emit?.({ ...state, handoff: null }));
  expect(screen.queryByText("Review")).toBeNull();
});

it("checks the assigned person before offering service and automation consent", async () => {
  const { router } = renderPage(<VoiceReviews status={status} compact={false} onReview={() => {}} />, {
    route: "*",
    path: "/",
    tools: {
      ...sources,
      "director.overview": () => ({
        spaces: [
          {
            id: marketing.id,
            more: [],
            resources: [
              { kind: "automations", status: "needs_consent" },
              { kind: "services", status: "needs_consent" },
            ],
          },
        ],
      }),
      "services.list": () => ({
        items: [owner.id, "usr_else"].map((personId) => ({
          id: "garden",
          authorization: { state: "pending", revision: "rev1", personId },
        })),
      }),
      "automations.list": () => ({
        items: ["sam", "lee"].map((runAs) => ({
          id: "digest",
          consented: false,
          status: "needs_consent",
          runAs,
        })),
      }),
    },
  });
  await screen.findByText("1 of 2");
  await click("Review");
  expect(router.state.location.search).toBe("?consent=rev1");
  await click("Next review");
  await click("Review");
  expect(router.state.location.search).toBe("?consent=digest");
});
