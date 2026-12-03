import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { StreamProvider } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { useAccountsLive } from "./accounts-live";

describe("the person's accounts", () => {
  it("are read again wherever they show when the one in use changes, as automatic switching does", () => {
    let listener: ((e: unknown) => void) | undefined;
    let topic = "";
    const stream = {
      close: () => undefined,
      subscribe: (t: string, _after: unknown, on: (e: unknown) => void) => {
        topic = t;
        listener = on;
        return () => undefined;
      },
    } as unknown as StreamClient;
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <StreamProvider client={stream}>{children}</StreamProvider>
      </QueryClientProvider>
    );
    renderHook(() => useAccountsLive(), { wrapper });
    expect(topic).toBe("workspace:accounts");
    act(() => listener?.({ type: "something.else" }));
    expect(invalidate).not.toHaveBeenCalled();
    act(() => listener?.({ type: "account.changed", personId: "usr_sam", service: "claude-code" }));
    const read = invalidate.mock.calls.map(([filters]) => filters?.queryKey?.[1]);
    expect(read).toEqual(
      expect.arrayContaining(["accounts.list", "harnesses.accounts", "harnesses.list", "harnesses.usage"]),
    );
    // A newer usage reading in the server's cache reads only the Usage widget again.
    invalidate.mockClear();
    act(() => listener?.({ type: "usage.changed", personId: "usr_sam", harness: "codex" }));
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey?.[1])).toEqual(["harnesses.usage"]);
  });
});
