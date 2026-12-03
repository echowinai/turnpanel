import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BrowserLiveState } from "@turnpanel/api/browser-live";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StreamProvider } from "../api/hooks";
import type { Channel, StreamClient } from "../api/stream";
import { makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { SpacePanel } from "./SpacePanel";

const state = (over: Partial<BrowserLiveState> = {}): BrowserLiveState => ({
  type: "state",
  status: "running",
  tabs: [
    {
      tabId: "t1",
      url: "https://shop.example.org/plus",
      title: "Garden Shop plans",
      active: true,
      owner: "job_run",
      device: "mobile",
    },
    {
      tabId: "t2",
      url: "https://docs.example.org/",
      title: "",
      active: false,
      owner: "job_run",
      device: "desktop",
    },
    {
      tabId: "t3",
      url: "https://example.org/",
      title: "Someone's tab",
      active: false,
      owner: "person:usr_x",
      device: "desktop",
    },
  ],
  watching: "t1",
  video: "jpeg",
  controller: null,
  handoff: null,
  canControl: true,
  ...over,
});

function fakeStream() {
  const inputs: unknown[] = [];
  const handlers = new Map<string, (e: unknown) => void>();
  const channel: Channel = {
    id: "s1",
    input: (i) => inputs.push(i),
    sendBinary: () => undefined,
    close: vi.fn(),
  };
  const client = {
    open: (topic: string, h: { onEvent(e: unknown): void }) => {
      handlers.set(topic, h.onEvent);
      return channel;
    },
    close: () => undefined,
    subscribe: () => () => undefined,
    onStatusChange: () => () => undefined,
    currentStatus: () => "open",
  } as unknown as StreamClient;
  return {
    client,
    inputs,
    topics: () => [...handlers.keys()],
    emit: (topic: string, e: unknown) => act(() => handlers.get(topic)?.(e)),
  };
}

const JOBS = [
  makeJob({ id: "job_run", title: "Find the plus plan", status: "running" }),
  makeJob({ id: "job_idle", title: "Tidy the brand folder", status: "idle" }),
];

function setup(jobs = JOBS, extra: Record<string, ToolHandler> = {}) {
  const stream = fakeStream();
  const page = renderPage(
    <StreamProvider client={stream.client}>
      <SpacePanel space={marketing} />
    </StreamProvider>,
    {
      tools: {
        "spaces.list": () => ({ items: [marketing] }),
        "rail.layout.get": () => ({ order: [], more: [] }),
        "jobs.list": () => ({ items: jobs, next: null }),
        "apps.list": () => ({ items: [] }),
        "skills.find": () => ({ items: [] }),
        "harnesses.list": () => ({ items: [] }),
        ...extra,
      },
      route: "/spaces/:spaceId/*",
      path: `/spaces/${marketing.id}/jobs`,
      me: { id: owner.id, role: owner.role },
    },
  );
  return { ...page, stream };
}

const TOPIC = `browser:${marketing.id}`;

describe("browser tabs under a job in the space panel", () => {
  beforeEach(() => window.localStorage.clear());

  it("shows one compact row per tab the job has open, titled by the page else its host", async () => {
    const { stream } = setup();
    await screen.findByRole("link", { name: "Find the plus plan, running" });
    await waitFor(() => expect(stream.topics()).toContain(TOPIC));
    await stream.emit(TOPIC, state({ acting: ["job_run"] }));
    const group = await screen.findByRole("group", { name: /Find the plus plan/ });
    const rows = within(group).getAllByRole("link");
    expect(rows.map((r) => r.textContent)).toEqual(["Garden Shop plans, Working", "docs.example.org"]);
    // Only the tab the job acts in carries the dot; other people's tabs are not under any job.
    expect(group.querySelectorAll("[data-sub-row='browser-tab']")).toHaveLength(2);
    expect(within(group).queryByText("Someone's tab")).toBeNull();
    expect(rows[0]).toHaveAttribute("href", `/spaces/${marketing.id}/jobs/job_run/browser?tab=t1`);
  });

  it("keeps the job's tabs and leaves its background tasks out", async () => {
    const { stream } = setup([
      makeJob({
        id: "job_run",
        title: "Find the plus plan",
        status: "running",
        tasks: [
          {
            taskId: "tsk_1",
            kind: "shell",
            title: "npm run dev",
            status: "running",
            callId: "call_9",
            startedAt: "2026-10-20T09:01:00.000Z",
          },
        ],
      }),
    ]);
    await waitFor(() => expect(stream.topics()).toContain(TOPIC));
    await stream.emit(TOPIC, state());
    const group = await screen.findByRole("group", { name: /Find the plus plan/ });
    expect(
      within(group)
        .getAllByRole("link")
        .map((r) => r.textContent),
    ).toEqual(["Garden Shop plans", "docs.example.org"]);
    expect(within(group).queryByText("npm run dev")).toBeNull();
  });

  it("says a tab needs you while its job waits for a person", async () => {
    const { stream } = setup();
    await waitFor(() => expect(stream.topics()).toContain(TOPIC));
    await stream.emit(TOPIC, state({ handoff: { jobId: "job_run", reason: "Sign in to Linear" } }));
    expect(await screen.findByRole("link", { name: /Garden Shop plans, Needs you/ })).toBeInTheDocument();
  });

  it("does not watch the browser while no job is live", async () => {
    const { stream } = setup([makeJob({ id: "job_idle", title: "Tidy the brand folder", status: "idle" })]);
    await screen.findByRole("link", { name: "Tidy the brand folder, done" });
    expect(stream.topics().filter((t) => t.startsWith("browser:"))).toEqual([]);
  });

  it("closes a tab from its menu by taking control for that step and giving it back", async () => {
    const { stream } = setup();
    await waitFor(() => expect(stream.topics()).toContain(TOPIC));
    await stream.emit(TOPIC, state());
    const tab = await screen.findByRole("link", { name: /Garden Shop plans/ });
    await userEvent.pointer({ keys: "[MouseRight]", target: tab });
    await userEvent.click(await screen.findByRole("menuitem", { name: "Close tab" }));
    expect(stream.inputs).toContainEqual({ type: "close_tab", tabId: "t1" });
    const types = stream.inputs.map((i) => (i as { type: string }).type);
    expect(types.slice(types.indexOf("take"))).toEqual(["take", "close_tab", "give_back"]);
  });

  it("will not close a tab while someone else has control", async () => {
    const { stream } = setup();
    await waitFor(() => expect(stream.topics()).toContain(TOPIC));
    await stream.emit(TOPIC, state({ controller: { personId: "usr_x" } }));
    const tab = await screen.findByRole("link", { name: /Garden Shop plans/ });
    await userEvent.pointer({ keys: "[MouseRight]", target: tab });
    expect(await screen.findByRole("menuitem", { name: "Close tab" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });
});
