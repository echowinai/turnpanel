import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, StreamProvider } from "../api/hooks";
import { StreamClient } from "../api/stream";
import { makeJob } from "../testing/fixtures";
import { threadCache } from "./thread-cache";
import { useJobTranscript } from "./useJobTranscript";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup() {
  const job = makeJob({ id: "job_orchard", spaceId: "spc_garden", title: "Orchard" });
  const base = { jobId: job.id, spaceId: job.spaceId, at: job.createdAt };
  const text = `start${"x".repeat(48000)}end`;
  const output = { ...base, kind: "tool.output", seq: 2, id: "evt_2", data: { callId: "c1", text } };
  const callTool = vi.fn(async (_name: string, input: { latest?: boolean }) => ({
    job,
    events: input.latest ? [] : [output],
  }));
  const stream = new StreamClient();
  const subscribe = vi.spyOn(stream, "subscribe").mockReturnValue(() => {});
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiProvider client={{ callTool } as unknown as ApiClient}>
      <StreamProvider client={stream}>{children}</StreamProvider>
    </ApiProvider>
  );
  const { result } = renderHook(() => useJobTranscript(job.spaceId, job.id), { wrapper });
  await waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
  const emit = subscribe.mock.calls[0]?.[2];
  vi.useFakeTimers();
  return { base, emit, job, result, callTool, output, text };
}

it("batches tool activity at a lower rate than streamed text and keeps every event in order", async () => {
  const { base, emit, result } = await setup();
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  emit?.({
    ...base,
    kind: "tool.started",
    seq: 1,
    id: "evt_1",
    data: { callId: "c1", name: "bash", title: "Read", category: "execute", input: {} },
  });
  advance(65);
  expect(result.current.snapshot.lastSeq).toBe(0);
  emit?.({ ...base, kind: "tool.output", seq: 2, id: "evt_2", data: { callId: "c1", text: "hello" } });
  advance(35);
  expect(result.current.snapshot.items[0]).toMatchObject({ output: "hello" });
  emit?.({ ...base, kind: "message.delta", seq: 3, id: "evt_3", data: { messageId: "a1", text: "Working" } });
  advance(65);
  expect(result.current.store.getText("a:a1")).toBe("Working");
});

it("batches hidden activity, caches a light preview and loads the original by seq on demand", async () => {
  const { base, emit, job, result, callTool, output, text } = await setup();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  emit?.({
    ...base,
    kind: "tool.started",
    seq: 1,
    id: "evt_1",
    data: { callId: "c1", name: "bash", title: "Read", category: "execute", input: {} },
  });
  emit?.(output);
  emit?.({ ...base, kind: "tool.ended", seq: 3, id: "evt_3", data: { callId: "c1", status: "ok" } });
  act(() => {
    vi.advanceTimersByTime(200);
  });
  expect(result.current.snapshot.items).toHaveLength(0);
  hidden.mockReturnValue(false);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const call = result.current.snapshot.items[0];
  expect(call).toMatchObject({ type: "tool", status: "ok", trimmed: [2] });
  expect(call?.type === "tool" && call.output.length).toBeLessThan(4096);
  expect(threadCache.peek("", job.spaceId, job.id)?.saved()?.events[1]).toMatchObject({ trimmed: true });
  await act(() => result.current.history.loadWhole([2]));
  expect(callTool).toHaveBeenLastCalledWith(
    "jobs.get",
    { jobId: job.id, afterSeq: 1, limit: 1 },
    { space: job.spaceId },
  );
  expect(result.current.snapshot.items[0]).toMatchObject({ type: "tool", output: text });
  expect(result.current.snapshot.items[0]).not.toHaveProperty("trimmed");
});
