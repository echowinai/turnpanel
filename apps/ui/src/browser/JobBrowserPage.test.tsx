import { act, screen, waitFor } from "@testing-library/react";
import type { BrowserLiveState } from "@turnpanel/api/browser-live";
import { describe, expect, it, vi } from "vitest";
import { StreamProvider } from "../api/hooks";
import type { Channel, StreamClient } from "../api/stream";
import type { Item } from "../jobs/transcript";
import { makeJob, marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { JobBrowserPage } from "./JobBrowserPage";
import { JobBrowserStrip } from "./JobBrowserStrip";

const state = (over: Partial<BrowserLiveState> = {}): BrowserLiveState => ({
  type: "state",
  status: "running",
  tabs: [
    {
      tabId: "t1",
      url: "https://docs.example.org/",
      title: "Docs",
      active: false,
      owner: "job_2",
      device: "desktop",
    },
    {
      tabId: "t2",
      url: "https://shop.example.org/plus",
      title: "Garden Shop plans",
      active: true,
      owner: "job_1",
      device: "mobile",
    },
  ],
  watching: "t1",
  video: "jpeg",
  controller: null,
  handoff: null,
  canControl: true,
  viewers: 1,
  acting: [],
  ...over,
});

function fakeStream() {
  const inputs: unknown[] = [];
  let onEvent: ((e: unknown) => void) | undefined;
  const channel: Channel = {
    id: "s1",
    input: (i) => inputs.push(i),
    sendBinary: () => undefined,
    close: vi.fn(),
  };
  const client = {
    open: (_t: string, h: { onEvent(e: unknown): void }) => {
      onEvent = h.onEvent;
      return channel;
    },
    subscribe: () => () => undefined,
    close: () => undefined,
    onStatusChange: () => () => undefined,
    currentStatus: () => "open",
  } as unknown as StreamClient;
  return { client, inputs, emit: (e: unknown) => act(() => onEvent?.(e)) };
}

const browserCall: Item = {
  type: "tool",
  key: "k",
  callId: "c",
  name: "browser_open",
  title: "browser_open",
  category: "browser",
  input: {},
  locations: [],
  status: "ok",
  startedAt: "2026-10-25T09:00:00.000Z",
  output: "",
};

describe("a job's browser view", () => {
  function page(path: string) {
    const stream = fakeStream();
    renderPage(
      <StreamProvider client={stream.client}>
        <JobBrowserPage />
      </StreamProvider>,
      {
        route: "/spaces/:spaceId/jobs/:jobId/browser",
        path,
        tools: {
          "jobs.list": () => ({ items: [makeJob({ id: "job_1", title: "Find the plus plan" })], next: null }),
          "people.list": () => ({ items: [], next: null }),
        },
      },
    );
    return stream;
  }

  it("names the job, links back to it, and points the browser at the job's tab", async () => {
    const stream = page(`/spaces/${marketing.id}/jobs/job_1/browser`);
    expect(await screen.findByRole("link", { name: "Back to job" })).toHaveAttribute(
      "href",
      `/spaces/${marketing.id}/jobs/job_1`,
    );
    expect(await screen.findByRole("heading", { name: "Find the plus plan" })).toBeInTheDocument();
    // The way back to the chat names the job, apart from the page's own Back.
    expect(screen.getByRole("link", { name: "Back to job" })).toHaveTextContent("Find the plus plan");
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    await stream.emit(state());
    await waitFor(() => expect(stream.inputs).toContainEqual({ type: "watch", tabId: "t2" }));
  });

  it("goes back to the job's chat once the job's last tab closes, and not before it has had one", async () => {
    const stream = page(`/spaces/${marketing.id}/jobs/job_1/browser`);
    await screen.findByRole("link", { name: "Back to job" });
    const other = state().tabs.filter((t) => t.owner !== "job_1");
    // A browser with none of the job's tabs yet keeps the view open.
    await stream.emit(state({ tabs: other }));
    expect(screen.getByRole("link", { name: "Back to job" })).toBeInTheDocument();
    await stream.emit(state());
    await stream.emit(state({ tabs: other, watching: "t1" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: "Back to job" })).not.toBeInTheDocument());
  });

  it("does not take the view from a person who is using the browser", async () => {
    const stream = page(`/spaces/${marketing.id}/jobs/job_1/browser`);
    await stream.emit(state({ controller: { personId: "usr_x" } }));
    await screen.findByRole("heading", { name: "Find the plus plan" });
    expect(stream.inputs).not.toContainEqual(expect.objectContaining({ type: "watch" }));
  });
});

describe("the browser chip and handoff prompt on the job page", () => {
  function strip(items: Item[]) {
    const stream = fakeStream();
    renderPage(
      <StreamProvider client={stream.client}>
        <JobBrowserStrip spaceId={marketing.id} jobId="job_1" items={items} />
      </StreamProvider>,
    );
    return stream;
  }

  it("shows nothing until the job has a tab, and never opens the browser before the job used it", async () => {
    const quiet = strip([]);
    await quiet.emit(state());
    expect(document.querySelector("[data-browser-chip]")).toBeNull();
    expect(quiet.inputs).toEqual([]);
  });

  it("is a small chip that opens the job's browser, saying Live while the job acts", async () => {
    const stream = strip([browserCall]);
    await stream.emit(state({ acting: ["job_1"] }));
    const chip = await screen.findByRole("link", { name: /Browser: Garden Shop plans/ });
    expect(chip).toHaveTextContent("Live");
    expect(chip).toHaveAttribute("href", `/spaces/${marketing.id}/jobs/job_1/browser?tab=t2`);
  });

  it("puts the handoff in the chat area with an Open browser button", async () => {
    const stream = strip([browserCall]);
    await stream.emit(state({ handoff: { jobId: "job_1", reason: "Sign in to Linear" } }));
    expect(await screen.findByText("Sign in to Linear")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open browser" })).toHaveAttribute(
      "href",
      `/spaces/${marketing.id}/jobs/job_1/browser?tab=t2`,
    );
    expect(screen.getByRole("link", { name: /Browser: Garden Shop plans/ })).toHaveTextContent("Your turn");
  });

  it("ignores another job's handoff", async () => {
    const stream = strip([browserCall]);
    await stream.emit(state({ handoff: { jobId: "job_2", reason: "Sign in to Linear" } }));
    await screen.findByRole("link", { name: /Browser:/ });
    expect(screen.queryByText("Sign in to Linear")).toBeNull();
  });
});
