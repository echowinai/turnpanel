import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { ApiError } from "@turnpanel/api";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, StreamProvider } from "../api/hooks";
import { type SocketLike, StreamClient } from "../api/stream";
import { browserView } from "../browser/warm-view";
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
  const warm = () => {
    const view = browserView(stream, "spc_alpha", "usr_sam", null);
    const off = view.attach({ canvas: document.createElement("canvas"), changed: vi.fn() });
    view.canvas.width = 390;
    off();
    return view;
  };
  return {
    ...hook,
    stream,
    sockets,
    warm,
    setIdentity: (id: string | null) => {
      identity = id;
    },
    refresh: () =>
      act(async () => {
        await hook.result.current.refetch();
      }),
  };
}

describe("session boundaries with warm browser views", () => {
  it("clears the hidden browser and old socket at sign-out, before another person logs in without opening a browser", async () => {
    const t = setup();
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_sam"));
    const view = t.warm();
    expect(view.warm).toBe(true);
    act(() => clearSessionViews(t.stream));
    expect(view.canvas.width).toBe(0);
    expect(view.warm).toBe(false);
    expect(t.sockets[0]?.close).toHaveBeenCalledOnce();
    t.setIdentity("usr_priya");
    await t.refresh();
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_priya"));
    t.stream.subscribe("workspace:rail", undefined, () => undefined);
    expect(t.sockets).toHaveLength(2);
    expect(t.sockets[0]?.onmessage).toBeNull();
  });

  it("reconnects mounted subscriptions and clears retained pixels when the session response changes identity", async () => {
    const t = setup();
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_sam"));
    const view = t.warm();
    t.stream.subscribe("workspace:rail", undefined, () => undefined);
    t.setIdentity("usr_priya");
    await t.refresh();
    expect(view.canvas.width).toBe(0);
    expect(t.sockets[0]?.close).toHaveBeenCalledOnce();
    expect(t.sockets).toHaveLength(2);
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_priya"));
  });

  it("clears a warm browser immediately when the session expires", async () => {
    const t = setup();
    await waitFor(() => expect(t.result.current.data?.id).toBe("usr_sam"));
    const view = t.warm();
    t.setIdentity(null);
    await t.refresh();
    await waitFor(() => expect(t.result.current.data).toBeNull());
    expect(view.canvas.width).toBe(0);
    expect(t.sockets[0]?.close).toHaveBeenCalledOnce();
  });
});
