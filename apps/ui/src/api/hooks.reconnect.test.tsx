import { QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient, StreamProvider, useSpaceStream } from "./hooks";
import { type SocketLike, StreamClient } from "./stream";

// Ticket #61: the sidebar's job rows and a job's chat agree after the stream came back.

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor() {
    FakeSocket.all.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
}
const last = () => FakeSocket.all[FakeSocket.all.length - 1] as FakeSocket;

function Space() {
  useSpaceStream("spc_1");
  return null;
}

function setup() {
  const stream = new StreamClient({
    url: "ws://test/api/v1/stream",
    socket: () => new FakeSocket(),
    backoff: { baseMs: 100, maxMs: 1000, jitter: 0 },
    // The fake socket never answers a ping; this test is about the page coming back.
    heartbeat: false,
  });
  const queries = createQueryClient(() => {});
  const invalidate = vi.spyOn(queries, "invalidateQueries");
  const wrap = (children: ReactNode) => (
    <QueryClientProvider client={queries}>
      <StreamProvider client={stream}>{children}</StreamProvider>
    </QueryClientProvider>
  );
  render(wrap(<Space />));
  act(() => last().open());
  const listRefetches = () =>
    invalidate.mock.calls.filter(
      ([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(["tool", "jobs.list", "spc_1"]),
    ).length;
  return { listRefetches };
}

function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  setVisibility("visible");
});

describe("the space's job list after the stream comes back", () => {
  it("is fetched again, since its topic doesn't replay what was missed", () => {
    const { listRefetches } = setup();
    expect(listRefetches()).toBe(0);
    act(() => last().drop());
    act(() => vi.advanceTimersByTime(100));
    act(() => last().open());
    expect(listRefetches()).toBe(1);
  });

  it("comes back with a new connection when the page was hidden a while, and not after a glance away", () => {
    const { listRefetches } = setup();
    act(() => setVisibility("hidden"));
    act(() => vi.advanceTimersByTime(5_000));
    act(() => setVisibility("visible"));
    expect(FakeSocket.all).toHaveLength(1);
    act(() => setVisibility("hidden"));
    act(() => vi.advanceTimersByTime(60_000));
    act(() => setVisibility("visible"));
    expect(FakeSocket.all).toHaveLength(2);
    act(() => last().open());
    expect(listRefetches()).toBe(1);
  });
});
