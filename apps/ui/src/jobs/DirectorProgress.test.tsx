import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DirectorProgress } from "./DirectorProgress";
import { type ToolCall, TranscriptStore } from "./transcript";

const call = (name: string): ToolCall => ({
  type: "tool",
  key: name,
  callId: name,
  name,
  title: name,
  category: "turnpanel",
  status: "running",
  startedAt: "2026-10-20T09:00:00.000Z",
  output: "private output",
  locations: [],
  input: { name: "files.read", input: { path: "/work/private.md" } },
});

it("cycles only active actions, keeps arguments private and stops the job", () => {
  vi.useFakeTimers();
  try {
    const snapshot = new TranscriptStore().getSnapshot();
    const onStop = vi.fn();
    const view = (items: ToolCall[]) => (
      <DirectorProgress snapshot={{ ...snapshot, items }} onStop={onStop} />
    );
    const work = call("director_work");
    const read = call("tools_call");
    const { rerender, unmount } = render(view([work, read]));
    expect(screen.getByRole("status")).toHaveTextContent("Checking active work");
    act(() => vi.advanceTimersByTime(2400));
    expect(screen.getByRole("status")).toHaveTextContent("Reading a file");
    expect(screen.queryByText(/private|tools_call/)).toBeNull();
    rerender(view([work, { ...read, status: "ok" }]));
    expect(screen.getByRole("status")).toHaveTextContent("Checking active work");
    rerender(view([]));
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledOnce();
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("streams the visible update in the live line without showing reasoning or a stale reply", () => {
  const store = new TranscriptStore();
  const delta = (seq: number, text: string) => ({
    id: `evt_${seq}`,
    seq,
    jobId: "job_1",
    spaceId: "spc_1",
    at: "2026-10-20T09:00:00.000Z",
    kind: "message.delta" as const,
    data: { messageId: "m1", text },
  });
  store.apply([delta(1, "<think>Private</think>Checking")]);
  const view = () => <DirectorProgress store={store} snapshot={store.getSnapshot()} onStop={() => {}} />;
  const { rerender } = render(view());
  expect(screen.getByRole("status")).toHaveTextContent("Checking");
  act(() => store.apply([delta(2, " schedules.")]));
  expect(screen.getByRole("status")).toHaveTextContent("Checking schedules.");
  expect(screen.queryByText(/Private/)).toBeNull();
  act(() => store.apply([{ ...delta(3, "Done."), kind: "message.assistant" }]));
  rerender(view());
  expect(screen.queryByText(/Checking schedules|Done/)).toBeNull();
});
