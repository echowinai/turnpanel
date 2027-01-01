import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { StreamProvider } from "../api/hooks";
import type { Channel, StreamClient } from "../api/stream";
import { makeJob, marketing, owner } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { SpacePanel } from "./SpacePanel";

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

it("does not open a shared browser when a job is running", async () => {
  const { stream } = setup();
  await screen.findByRole("link", { name: "Find the plus plan, running" });
  expect(stream.topics()).not.toContain(`browser:${marketing.id}`);
  expect(screen.getByRole("link", { name: "Desktop" }).getAttribute("href")).toBe(
    `/spaces/${marketing.id}/desktop`,
  );
});
