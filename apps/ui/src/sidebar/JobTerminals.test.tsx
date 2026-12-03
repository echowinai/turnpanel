import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { makeJob } from "../testing/fixtures";
import { JobTerminals } from "./JobTerminals";

function setup(archived = false) {
  const job = makeJob({
    id: "job_build",
    title: "Build the demo",
    archivedAt: archived ? "2026-01-01" : null,
  });
  const client = {
    callTool: async () => ({
      items: [
        { terminalId: "term_dev", jobId: job.id, title: "npm run dev", running: true },
        {
          terminalId: "term_question",
          jobId: job.id,
          title: "Installer",
          running: true,
          waiting: "Enter password",
        },
        { terminalId: "term_done", jobId: job.id, title: "Finished", running: false, exitCode: 2 },
        { terminalId: "term_other", jobId: "job_other", title: "Other job", running: true },
        { terminalId: "term_personal", title: "Personal shell", running: true },
      ],
    }),
  } as unknown as ApiClient;
  const router = createMemoryRouter([{ path: "*", element: <JobTerminals job={job} /> }]);
  render(
    <ApiProvider client={client}>
      <QueryClientProvider client={createQueryClient(() => {})}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiProvider>,
  );
  return job;
}

describe("terminals under their owning job", () => {
  it("shows only running job sessions, status and a direct open link", async () => {
    const job = setup();
    const link = await screen.findByRole("link", { name: /npm run dev/ });
    expect(link).toHaveAttribute("href", `/spaces/${job.spaceId}/terminal?session=term_dev`);
    expect(screen.getByRole("group", { name: "Terminals for Build the demo" })).toContainElement(link);
    expect(screen.getByText("Waiting for input")).toBeInTheDocument();
    expect(screen.queryByText("Finished")).toBeNull();
    expect(screen.queryByText("Other job")).toBeNull();
    expect(screen.queryByText("Personal shell")).toBeNull();
  });
  it("does not show terminals for archived jobs", () => {
    setup(true);
    expect(screen.queryByRole("group")).toBeNull();
  });
});
