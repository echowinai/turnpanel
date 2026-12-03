import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { StreamProvider, toolKey } from "../api/hooks";
import type { StreamClient } from "../api/stream";
import { useAppsLive } from "./live";

describe("the space's app list", () => {
  it("is read again when an app is installed or removed, and not for an app's own data", () => {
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
    renderHook(() => useAppsLive("spc_marketing"), { wrapper });
    expect(topic).toBe("space:spc_marketing:apps");
    act(() => listener?.({ appId: "app_1", topic: "db.changed", data: {} }));
    expect(invalidate).not.toHaveBeenCalled();
    act(() => listener?.({ appId: "app_1", topic: "app.changed", data: { version: "1.0.0" } }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: toolKey("apps.list", "spc_marketing") });
  });
});
