import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, type DirectorStatus } from "@turnpanel/api";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { StreamProvider, toolKey } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { LiveVoicePill } from "../director/VoicePill";
import { fieldNotes, marketing, owner } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import type { VoiceClient, VoiceSnapshot } from "./client";
import { ReviewQueue, VoiceReviews } from "./VoiceReviews";

afterEach(() => localStorage.clear());
const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const status = { attention: 0, jobId: "job_director", spaceId: "spc_director" } as DirectorStatus;
const question = { id: "q_one", kind: "question", jobId: "job_one", lastSeq: 2 };
const approval = { ...question, id: "ap_one", kind: "approval" };
const empty = () => ({ items: [], next: null });
const sources = {
  "requests.pending": empty,
  "director.overview": () => ({ spaces: [] }),
  "inbox.tasks.pending": empty,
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
        "requests.pending": (_, ctx) => ({ items: ctx.space === marketing.id ? events : [] }),
      },
    },
  );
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

it("Ignore hides a pending question locally without sending a decision or changing the pending result", async () => {
  const { queryClient, callTool } = renderPage(
    <VoiceReviews status={status} compact={false} onReview={() => {}} />,
    {
      route: "*",
      path: "/",
      tools: {
        ...sources,
        "requests.pending": (_, ctx) => (ctx.space === marketing.id ? { items: [question] } : empty()),
      },
    },
  );
  await screen.findByText("Question");
  await click("Ignore");
  await act(() => queryClient.invalidateQueries({ queryKey: ["voice-reviews"] }));
  expect(screen.queryByText("Review")).toBeNull();
  expect(callTool.mock.calls.filter(([name]) => /respond|dismiss|markRead|cancel|send/.test(name))).toEqual(
    [],
  );
  expect(localStorage.length).toBe(1);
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

it("discovers assigned and Director requests with no notices, rail attention or waiting jobs", async () => {
  const { router, callTool } = renderPage(
    <VoiceReviews status={status} compact={false} onReview={() => {}} />,
    {
      route: "*",
      path: "/",
      tools: {
        ...sources,
        "requests.pending": (_, ctx) => ({
          items:
            ctx.space === marketing.id
              ? [approval]
              : ctx.space === status.spaceId
                ? [{ ...question, id: "form_1", kind: "elicitation", jobId: status.jobId }]
                : [],
        }),
      },
    },
  );
  await screen.findByText("1 of 2");
  expect(screen.getByText("Approval")).toBeVisible();
  await click("Next review");
  expect(screen.getByText("Input")).toBeVisible();
  await click("Review");
  expect(router.state.location.pathname + router.state.location.search).toBe("/director/chat?request=form_1");
  expect(
    callTool.mock.calls.filter(([name]) =>
      ["notifications.list", "jobs.list", "jobs.get", "director.work"].includes(name),
    ),
  ).toEqual([]);
});

it("retains the last successful snapshot through navigation and failures, then removes revoked access", async () => {
  let error: ApiError | undefined;
  const { queryClient, callTool, router } = renderPage(
    <VoiceReviews status={status} compact={false} onReview={() => {}} />,
    {
      route: "*",
      path: "/",
      tools: {
        ...sources,
        "requests.pending": (_, ctx) => {
          if (ctx.space !== marketing.id) return empty();
          if (error) throw error;
          return { items: [question] };
        },
      },
    },
  );
  const reload = () => act(() => queryClient.invalidateQueries({ queryKey: ["voice-reviews"] }));
  await screen.findByText("Question");
  await click("Review");
  await act(() => router.navigate("/settings"));
  error = new ApiError("unavailable", "Offline");
  await reload();
  expect(screen.getByText("Question")).toBeVisible();
  error = new ApiError("not_found", "Membership ended");
  await reload();
  await waitFor(() => expect(screen.queryByText("Review")).toBeNull());
  error = new ApiError("unavailable", "Offline");
  await reload();
  expect(screen.queryByText("Review")).toBeNull();
  expect(localStorage.length).toBe(0);
  expect(callTool.mock.calls.filter(([n]) => /respond|dismiss|markRead|cancel|update/.test(n))).toEqual([]);
});

it("keeps a complete Inbox snapshot when a later page fails, including across empty filtered pages", async () => {
  let fail = false;
  let resolved = false;
  const { queryClient, router, callTool } = renderPage(
    <VoiceReviews status={status} compact={false} onReview={() => {}} />,
    {
      route: "*",
      path: "/",
      tools: {
        ...sources,
        "inbox.tasks.pending": (input) => {
          const { cursor } = input as { cursor?: string };
          if (!cursor)
            return {
              items: Array.from({ length: 200 }, (_, i) => ({ id: String(i), kind: "input", spaceId: null })),
              next: "200",
            };
          if (cursor === "200") return { items: [], next: "400" };
          if (fail) throw new ApiError("unavailable", "Offline");
          return { items: resolved ? [] : [{ id: "older", kind: "decision", spaceId: null }], next: null };
        },
      },
    },
  );
  const reload = () => act(() => queryClient.invalidateQueries({ queryKey: ["voice-reviews"] }));
  await screen.findByText("1 of 201");
  await click("Previous review");
  await click("Review");
  expect(router.state.location.search).toBe("?task=older");
  fail = true;
  await reload();
  expect(screen.getByText("201 of 201")).toBeVisible();
  fail = false;
  resolved = true;
  await reload();
  await screen.findByText("1 of 200");
  expect(callTool.mock.calls.filter(([n]) => /update|delete|markRead/.test(n))).toEqual([]);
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
  const { router } = renderPage(<VoiceReviews status={status} compact={false} onReview={() => {}} />, {
    route: "*",
    path: "/",
    tools: {
      ...sources,
      "requests.pending": (_, ctx) => ({ items: [], proposals: ctx.space === marketing.id ? [service] : [] }),
      "inbox.tasks.pending": () => ({ items: [task], next: null }),
    },
  });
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

it("reviews a live handoff without opening a viewer and distinguishes replacements on the same job", async () => {
  let id = "first";
  const { router, queryClient } = renderPage(
    <VoiceReviews status={status} compact={false} onReview={() => {}} />,
    {
      route: "*",
      path: "/",
      tools: {
        ...sources,
        "requests.pending": (_, ctx) => ({
          items: ctx.space === marketing.id && id ? [{ ...question, id, kind: "handoff" }] : [],
        }),
      },
    },
  );
  const reload = () => act(() => queryClient.invalidateQueries({ queryKey: ["voice-reviews"] }));
  await screen.findByText("Browser handoff");
  await click("Review");
  expect(router.state.location.search).toBe("?handoff=job_one");
  await click("Ignore");
  await reload();
  expect(screen.queryByText("Review")).toBeNull();
  id = "second";
  await reload();
  await screen.findByText("Browser handoff");
  id = "";
  await reload();
  await waitFor(() => expect(screen.queryByText("Review")).toBeNull());
});

it("checks the assigned person before offering service and automation consent", async () => {
  let revision = "first";
  const { router, queryClient } = renderPage(
    <VoiceReviews status={status} compact={false} onReview={() => {}} />,
    {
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
            consentRevision: revision,
            status: "needs_consent",
            runAs,
          })),
        }),
      },
    },
  );
  await screen.findByText("1 of 2");
  await click("Review");
  expect(router.state.location.search).toBe("?consent=rev1");
  await click("Next review");
  await click("Review");
  expect(router.state.location.search).toBe("?consent=digest");
  act(() => queryClient.setQueryData(toolKey("director.overview", null, { limit: 100 }), { spaces: [] }));
  expect(screen.getByText("2 of 2")).toBeVisible();
  await click("Ignore");
  const reload = () =>
    act(() => queryClient.invalidateQueries({ queryKey: toolKey("automations.list", marketing.id) }));
  await reload();
  expect(screen.getByText("1 of 1")).toBeVisible();
  revision = "second";
  await reload();
  await screen.findByText("1 of 2");
});
