import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { ApiError } from "@turnpanel/api";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, StreamProvider } from "../api/hooks";
import { type SocketLike, StreamClient } from "../api/stream";
import { clearSessionViews, useSession } from "./session";

function setup() {
  let identity: string | null = "usr_sam";
  const sockets: SocketLike[] = [];
  const stream = new StreamClient({
    socket: () => {
      const socket: SocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: vi.fn(),
        close: vi.fn(),
      };
      sockets.push(socket);
      return socket;
    },
  });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const api = {
    callTool: vi.fn(async () => {
      if (!identity) throw new ApiError("unauthenticated", "Sign in again.");
      return { person: { id: identity, name: "Sam Rivera", email: "sam@example.org", role: "member" } };
    }),
  } as unknown as ApiClient;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiProvider client={api}>
      <QueryClientProvider client={query}>
        <StreamProvider client={stream}>{children}</StreamProvider>
      </QueryClientProvider>
    </ApiProvider>
  );
  const hook = renderHook(() => useSession(), { wrapper });
  return {
    ...hook,
    stream,
    sockets,
    setIdentity: (id: string | null) => {
      identity = id;
    },
    refresh: () =>
      act(async () => {
        await hook.result.current.refetch();
      }),
  };
}

describe("session boundaries with desktop subscriptions", () => {
  it("closes the authenticated socket at sign-out before another person logs in", async () => {
    const t = setup();
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_sam"));
    t.stream.subscribe("desktop:spc_alpha", undefined, () => undefined);
    act(() => clearSessionViews(t.stream));
    expect(t.sockets[0]?.close).toHaveBeenCalledOnce();
    t.setIdentity("usr_priya");
    await t.refresh();
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_priya"));
    t.stream.subscribe("workspace:rail", undefined, () => undefined);
    expect(t.sockets).toHaveLength(2);
    expect(t.sockets[0]?.onmessage).toBeNull();
  });

  it("reconnects mounted subscriptions when the session response changes identity", async () => {
    const t = setup();
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_sam"));
    t.stream.subscribe("desktop:spc_alpha", undefined, () => undefined);
    t.stream.subscribe("workspace:rail", undefined, () => undefined);
    t.setIdentity("usr_priya");
    await t.refresh();
    expect(t.sockets[0]?.close).toHaveBeenCalledOnce();
    expect(t.sockets).toHaveLength(2);
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_priya"));
  });

  it("closes the desktop connection when the session expires", async () => {
    const t = setup();
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_sam"));
    t.stream.subscribe("desktop:spc_alpha", undefined, () => undefined);
    t.setIdentity(null);
    await t.refresh();
    await waitFor(() => expect(t.result.current.data).toBeNull());
    expect(t.sockets[0]?.close).toHaveBeenCalledOnce();
  });
});
