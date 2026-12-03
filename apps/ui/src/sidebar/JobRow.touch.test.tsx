import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { MotionProvider } from "../motion";
import { makeJob } from "../testing/fixtures";
import { JobRow } from "./JobRow";
import "./sidebar.css";

const job = makeJob({ id: "job_touch", title: "Plan the offsite" });
const actions = { rename: vi.fn(), archive: vi.fn(), remove: vi.fn(), compact: vi.fn() };

function setup(extra: Partial<Parameters<typeof JobRow>[0]> = {}) {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <MotionProvider>
            <JobRow
              job={job}
              to="/spaces/spc_marketing/jobs/job_touch"
              spaceName="Marketing"
              active={false}
              actions={actions}
              can={{ rename: true, archive: true, remove: true, compact: false }}
              compactable={false}
              {...extra}
            />
          </MotionProvider>
        ),
      },
    ],
    { initialEntries: ["/spaces/spc_marketing/jobs"] },
  );
  // The engine line asks the harness what its default model is; nothing answers here.
  const client = { callTool: async () => ({ items: [] }) } as unknown as ApiClient;
  render(
    <ApiProvider client={client}>
      <QueryClientProvider client={createQueryClient(() => {})}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiProvider>,
  );
  return router;
}

describe("a job row on touch", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("opens its menu after a hold, without opening the job, and the menu stays inert until the finger lifts", () => {
    const router = setup();
    const row = screen.getByRole("link", { name: /Plan the offsite/ });
    fireEvent.touchStart(row, { touches: [{ clientX: 40, clientY: 40 }] });
    act(() => vi.advanceTimersByTime(400));
    const menu = screen.getByRole("menu", { name: "Job actions" });
    expect(menu).toHaveStyle({ pointerEvents: "none" });
    expect(router.state.location.pathname).toBe("/spaces/spc_marketing/jobs");
    // A real finger lifting sends pointerup as well as touchend; the row's handler consumes the touchend.
    fireEvent.pointerUp(row);
    fireEvent.touchEnd(row);
    act(() => vi.advanceTimersByTime(10));
    expect(menu).toHaveStyle({ pointerEvents: "auto" });
  });

  it("cancels the hold when the finger moves, as a scroll does", () => {
    setup();
    const row = screen.getByRole("link", { name: /Plan the offsite/ });
    fireEvent.touchStart(row, { touches: [{ clientX: 40, clientY: 40 }] });
    fireEvent.touchMove(row, { touches: [{ clientX: 40, clientY: 90 }] });
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("swallows the tap that ends a hold so the row isn't opened under the finger", () => {
    const router = setup();
    const row = screen.getByRole("link", { name: /Plan the offsite/ });
    fireEvent.touchStart(row, { touches: [{ clientX: 40, clientY: 40 }] });
    act(() => vi.advanceTimersByTime(400));
    fireEvent.touchEnd(row);
    fireEvent.click(row);
    expect(router.state.location.pathname).toBe("/spaces/spc_marketing/jobs");
  });

  it("offers Pin in the held menu, so a phone and the navigation drawer can pin", async () => {
    const onPin = vi.fn();
    setup({ onPin, pinned: false });
    const row = screen.getByRole("link", { name: /Plan the offsite/ });
    fireEvent.touchStart(row, { touches: [{ clientX: 40, clientY: 40 }] });
    act(() => vi.advanceTimersByTime(400));
    fireEvent.pointerUp(row);
    fireEvent.touchEnd(row);
    act(() => vi.advanceTimersByTime(10));
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
    expect(onPin).toHaveBeenCalledWith(job, true);
  });
});
