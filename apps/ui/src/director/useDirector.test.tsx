import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const stream = vi.hoisted(() => ({
  topics: [] as (string | null)[],
  handlers: new Map<string, (event: unknown) => void>(),
}));

vi.mock("../api/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/hooks")>();
  return {
    ...actual,
    useTool: () => ({ data: undefined }),
    useStreamTopic: (topic: string | null, _after: unknown, onEvent: (event: unknown) => void) => {
      stream.topics.push(topic);
      if (topic) stream.handlers.set(topic, onEvent);
    },
  };
});
vi.mock("../auth/session", () => ({ useSession: () => ({ data: { id: "usr_avery" } }) }));

const { toolKey } = await import("../api/hooks");
const { useDirector } = await import("./useDirector");

beforeEach(() => {
  stream.topics.length = 0;
  stream.handlers.clear();
});

describe("useDirector", () => {
  it("follows the person's own Director topic and refetches director.get when it changes", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    renderHook(() => useDirector(), { wrapper });
    expect(stream.topics).toContain("director:usr_avery");
    stream.handlers.get("director:usr_avery")?.({ type: "director.changed" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: toolKey("director.get", null, {}) });
  });

  it("doesn't subscribe when it isn't wanted", () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    renderHook(() => useDirector(false), { wrapper });
    expect(stream.topics.every((t) => t === null)).toBe(true);
  });
});
