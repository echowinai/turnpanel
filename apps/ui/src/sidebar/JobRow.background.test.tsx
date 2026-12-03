import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { Job } from "@turnpanel/api";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { MotionProvider } from "../motion";
import { makeJob } from "../testing/fixtures";
import { JobRow } from "./JobRow";

// Waiting in the background (jobs.md section 3): an idle job whose harness still runs work doesn't look done.

const actions = { rename: vi.fn(), archive: vi.fn(), remove: vi.fn(), compact: vi.fn() };

function setup(job: Job, waitingOn?: string) {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <MotionProvider>
            <JobRow
              job={job}
              to={`/spaces/spc_marketing/jobs/${job.id}`}
              spaceName="Marketing"
              active={false}
              actions={actions}
              can={{ rename: true, archive: true, remove: true, compact: false }}
              compactable={false}
              waitingOn={waitingOn}
            />
          </MotionProvider>
        ),
      },
    ],
    { initialEntries: ["/spaces/spc_marketing/jobs"] },
  );
  const client = { callTool: async () => ({ items: [] }) } as unknown as ApiClient;
  render(
    <ApiProvider client={client}>
      <QueryClientProvider client={createQueryClient(() => {})}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiProvider>,
  );
}

describe("a job row waiting in the background", () => {
  it("says what it waits for with a ripple ring, not as done", () => {
    setup(makeJob({ id: "job_wait", title: "Watch the build", status: "idle" }), "Waiting for npm run watch");
    const dot = screen.getByRole("status", { name: "Waiting for npm run watch" });
    expect(dot).toHaveClass("background-wait-ring");
    expect(dot).not.toHaveClass("sidebar-working-dot");
    expect(screen.getByRole("link", { name: /Watch the build/ })).toHaveAccessibleName(
      "Watch the build, waiting in background",
    );
  });

  it("looks as before when it waits on nothing: done is quiet, running pulses", () => {
    setup(makeJob({ id: "job_done", title: "Draft the notes", status: "idle" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("link", { name: /Draft the notes/ })).toHaveAccessibleName(
      "Draft the notes, done",
    );
  });

  it("keeps a running job's look", () => {
    setup(makeJob({ id: "job_run", title: "Sort the inbox", status: "running" }));
    const dot = screen.getByRole("status", { name: "Running" });
    expect(dot).toHaveClass("sidebar-working-dot");
    expect(dot).not.toHaveClass("background-wait-ring");
  });
});
