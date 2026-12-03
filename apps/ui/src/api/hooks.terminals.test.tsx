import { QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createQueryClient, StreamProvider, useSpaceStream } from "./hooks";
import { type SocketLike, StreamClient } from "./stream";

// Ticket #204: a job's terminal that starts, ends or is stopped shows in the sidebar straight away.

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: { op: string; id?: string; topic?: string }[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  send(data: string | Uint8Array) {
    if (typeof data === "string") this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  deliver(topic: string, event: unknown) {
    const sub = this.sent.find((f) => f.op === "sub" && f.topic === topic);
    if (!sub) throw new Error(`not subscribed to ${topic}`);
    this.onmessage?.({ data: JSON.stringify({ op: "event", sub: sub.id, event }) });
  }
}

function Space() {
  useSpaceStream("spc_1");
  return null;
}

describe("the sidebar's job terminals", () => {
  it("are read again when the space says a job's terminals changed", () => {
    let socket: FakeSocket | undefined;
    const stream = new StreamClient({
      url: "ws://test/api/v1/stream",
      socket: () => {
        socket = new FakeSocket();
        return socket;
      },
    });
    const queries = createQueryClient(() => {});
    const invalidate = vi.spyOn(queries, "invalidateQueries");
    render(
      <QueryClientProvider client={queries}>
        <StreamProvider client={stream}>
          <Space />
        </StreamProvider>
      </QueryClientProvider>,
    );
    act(() => socket?.open());
    const terminalRefetches = () =>
      invalidate.mock.calls.filter(
        ([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(["tool", "terminal.list", "spc_1"]),
      ).length;
    const jobRefetches = () =>
      invalidate.mock.calls.filter(
        ([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(["tool", "jobs.list", "spc_1"]),
      ).length;
    expect(terminalRefetches()).toBe(0);
    act(() => socket?.deliver("space:spc_1:jobs", { type: "terminals.changed" }));
    expect(terminalRefetches()).toBe(1);
    // The job list itself didn't change.
    expect(jobRefetches()).toBe(0);
  });
});
