import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { StreamProvider, toolKey } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { useAutomationsLive } from "./live";

describe("the space's automation list", () => {
  it("is read again when a consent is decided elsewhere, such as on a job's card", () => {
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
    renderHook(() => useAutomationsLive("spc_marketing"), { wrapper });
    expect(topic).toBe("space:spc_marketing:automations");
    act(() => listener?.({ nonsense: true }));
    expect(invalidate).not.toHaveBeenCalled();
    act(() => listener?.({ type: "automation.changed", automationId: "aut_1" }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: toolKey("automations.list", "spc_marketing") });
  });
});
