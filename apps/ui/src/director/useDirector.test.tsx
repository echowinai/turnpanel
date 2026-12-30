import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, CROSS_SPACE_REFRESH_MS, StreamProvider } from "../api/hooks";
import { StreamClient } from "../api/stream";
import { useDirector, useDirectorLive } from "./useDirector";

function setup() {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const callTool = vi.fn(async () => ({ available: true }));
  const stream = new StreamClient();
  const unsubscribe = vi.fn();
  const subscribe = vi.spyOn(stream, "subscribe").mockReturnValue(unsubscribe);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ApiProvider client={{ callTool } as unknown as ApiClient}>
        <StreamProvider client={stream}>{children}</StreamProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
  const tools = [
    "director.get",
    "director.work",
    "director.overview",
    "canvas.get",
    "outcomes.list",
    "outcomes.get",
    "jobs.recent",
    "jobs.list",
  ];
  for (const name of tools) client.setQueryData(["tool", name, null, {}], {});
  const stale = () => tools.filter((name) => client.getQueryState(["tool", name, null, {}])?.isInvalidated);
  const { unmount } = renderHook(
    () => {
      useDirectorLive("usr_avery");
      useDirector();
      useDirector();
      useDirector(false);
    },
    { wrapper },
  );
  const change = (scope?: string) => subscribe.mock.calls[0]?.[2]({ type: "director.changed", scope });
  return { callTool, change, subscribe, unsubscribe, unmount, invalidate, stale };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Director live updates", () => {
  it("shares one personal subscription and refreshes a burst once at the widest scope", async () => {
    const { callTool, change, subscribe, stale, invalidate } = setup();
    expect(subscribe).toHaveBeenCalledExactlyOnceWith("director:usr_avery", undefined, expect.any(Function));
    change("canvas");
    change();
    change("overview");
    change();
    await vi.advanceTimersByTimeAsync(200);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledExactlyOnceWith("director.get", {}, expect.anything());
    expect(stale()).toEqual([
      "director.work",
      "director.overview",
      "canvas.get",
      "outcomes.list",
      "outcomes.get",
      "jobs.recent",
    ]);
  });

  it("keeps canvas and overview changes scoped and defers work in a hidden tab", async () => {
    const { change, stale } = setup();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    change("canvas");
    await vi.advanceTimersByTimeAsync(500);
    expect(stale()).toEqual([]);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(200);
    expect(stale()).toEqual(["canvas.get"]);
    change("overview");
    change("canvas");
    await vi.advanceTimersByTimeAsync(200);
    expect(stale()).toEqual(["director.overview", "canvas.get", "jobs.recent"]);
  });

  it("refreshes the views that ask every space at most once per window", async () => {
    const { change, invalidate } = setup();
    const asked = (name: string) =>
      invalidate.mock.calls.filter(([f]) => f?.predicate?.({ queryKey: ["tool", name] } as never)).length;
    for (let i = 0; i < 20; i++) {
      change();
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(asked("director.work")).toBeGreaterThan(10);
    expect(asked("director.overview")).toBe(1);
    expect(asked("jobs.recent")).toBe(1);
    await vi.advanceTimersByTimeAsync(CROSS_SPACE_REFRESH_MS);
    expect(asked("director.overview")).toBe(2);
    expect(asked("jobs.recent")).toBe(2);
  });

  it("queues one follow-up during a slow refresh and cancels pending work on sign-out", async () => {
    const { change, invalidate, unmount, unsubscribe } = setup();
    const wait = Promise.withResolvers<void>();
    invalidate.mockReturnValueOnce(wait.promise);
    change();
    await vi.advanceTimersByTimeAsync(200);
    change();
    change();
    await vi.advanceTimersByTimeAsync(500);
    expect(invalidate).toHaveBeenCalledTimes(1);
    wait.resolve();
    await vi.advanceTimersByTimeAsync(200);
    expect(invalidate).toHaveBeenCalledTimes(2);
    change();
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    expect(invalidate).toHaveBeenCalledTimes(2);
  });
});
