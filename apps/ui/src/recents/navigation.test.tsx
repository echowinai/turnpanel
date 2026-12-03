import { act, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adjacentJob,
  createRecentNavigation,
  RecentNavigationContext,
  useRecentNavigation,
} from "./navigation";

const rows = [
  { id: "a", spaceId: "notes" },
  { id: "c", spaceId: "notes" },
  { id: "b", spaceId: "drafts" },
];
afterEach(() => vi.useRealTimers());

describe("Recent navigation", () => {
  it("follows the supplied filtered order, enters from either end, and never wraps", () => {
    expect(adjacentJob(rows, "a", 1)?.id).toBe("c");
    expect(adjacentJob(rows, "b", -1)?.id).toBe("c");
    expect(adjacentJob(rows, "a", -1)?.id).toBe("a");
    expect(adjacentJob(rows, "b", 1)?.id).toBe("b");
    expect(adjacentJob(rows, null, 1)?.id).toBe("a");
    expect(adjacentJob(rows, "settings", -1)?.id).toBe("b");
    expect(adjacentJob([], null, 1)).toBeUndefined();
  });

  it("retains key presses while the closed sidebar mounts, previews immediately and loads only the last job", () => {
    vi.useFakeTimers();
    const channel = createRecentNavigation();
    channel.step(1);
    function Page() {
      const selected = useRecentNavigation(rows, null, true);
      return <output>{selected}</output>;
    }
    const router = createMemoryRouter(
      [
        {
          path: "*",
          element: (
            <RecentNavigationContext.Provider value={channel}>
              <Page />
            </RecentNavigationContext.Provider>
          ),
        },
      ],
      { initialEntries: ["/settings"] },
    );
    render(<RouterProvider router={router} />);
    expect(screen.getByRole("status")).toHaveTextContent("a");
    act(() => {
      channel.step(1);
      channel.step(1);
    });
    expect(screen.getByRole("status")).toHaveTextContent("b");
    expect(router.state.location.pathname).toBe("/settings");
    act(() => vi.advanceTimersByTime(179));
    expect(router.state.location.pathname).toBe("/settings");
    act(() => vi.advanceTimersByTime(1));
    expect(router.state.location.pathname).toBe("/spaces/drafts/jobs/b");
  });

  function mount(initial: string, openId: (pathname: string) => string | null = () => null) {
    const channel = createRecentNavigation();
    function Page() {
      const { pathname } = useLocation();
      const selected = useRecentNavigation(rows, openId(pathname), true);
      return <output>{selected}</output>;
    }
    const router = createMemoryRouter(
      [
        {
          path: "*",
          element: (
            <RecentNavigationContext.Provider value={channel}>
              <Page />
            </RecentNavigationContext.Provider>
          ),
        },
      ],
      { initialEntries: [initial] },
    );
    render(<RouterProvider router={router} />);
    return { channel, router };
  }

  it("keeps a press made while the page an earlier press opened is still arriving", () => {
    vi.useFakeTimers();
    const { channel, router } = mount("/settings", (pathname) => pathname.split("/").at(-1) ?? null);
    act(() => channel.step(1));
    // The first press settles and opens its page; the next press comes before that page has rendered.
    act(() => {
      vi.advanceTimersByTime(180);
      channel.step(1);
    });
    expect(router.state.location.pathname).toBe("/spaces/notes/jobs/a");
    expect(screen.getByRole("status")).toHaveTextContent("c");
    act(() => vi.advanceTimersByTime(180));
    expect(router.state.location.pathname).toBe("/spaces/notes/jobs/c");
    act(() => channel.step(-1));
    act(() => vi.advanceTimersByTime(180));
    expect(router.state.location.pathname).toBe("/spaces/notes/jobs/a");
  });

  it("drops a press still settling when the person goes somewhere else", () => {
    vi.useFakeTimers();
    const { channel, router } = mount("/settings");
    act(() => channel.step(1));
    act(() => void router.navigate("/files"));
    act(() => vi.advanceTimersByTime(500));
    expect(router.state.location.pathname).toBe("/files");
  });
});
