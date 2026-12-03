import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Toaster } from "../design/toast";
import { makeJob, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { JobList } from "./JobList";

const jobs = [
  makeJob({
    id: "j1",
    title: "Draft the launch note",
    status: "waiting",
    updatedAt: "2026-10-20T10:00:00.000Z",
  }),
  makeJob({
    id: "j2",
    title: "Check the pricing page",
    status: "running",
    harness: "claude-code",
    ownerId: "usr_other",
  }),
  makeJob({ id: "j3", title: "Summarise the webinar", status: "idle" }),
];

function record(calls: unknown[][], what: string, input: unknown) {
  calls.push([what, input]);
  return { ok: true };
}

const show = (items = jobs) =>
  renderPage(<JobList />, {
    tools: { "jobs.list": () => ({ items, next: null }) },
    me: { id: sam.id, role: "member" },
  });

describe("all jobs", () => {
  it("lists jobs with the one that needs you first, and says each state in words", async () => {
    show();
    const rows = await screen.findAllByRole("link", { name: /Draft|Check|Summarise/ });
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Draft the launch note"),
      expect.stringContaining("Check the pricing page"),
      expect.stringContaining("Summarise the webinar"),
    ]);
    expect(within(rows[0] as HTMLElement).getAllByText("Needs you").length).toBeGreaterThan(0);
  });

  it("filters by title, owner and harness, and says when nothing matches", async () => {
    show();
    await screen.findByText("Draft the launch note");
    await userEvent.type(screen.getByLabelText("Search jobs by title"), "pricing");
    expect(screen.queryByText("Draft the launch note")).not.toBeInTheDocument();
    expect(screen.getByText("Check the pricing page")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "Mine" }));
    expect(await screen.findByText("No job matches")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("Draft the launch note")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("combobox", { name: "Harness" }));
    await userEvent.click(await screen.findByRole("option", { name: "claude-code" }));
    expect(screen.queryByText("Draft the launch note")).not.toBeInTheDocument();
    expect(screen.getByText("Check the pricing page")).toBeInTheDocument();
  });

  it("asks for archived jobs only when the switch is on", async () => {
    const seen: unknown[] = [];
    renderPage(<JobList />, {
      tools: {
        "jobs.list": (input) => {
          seen.push(input);
          return { items: jobs, next: null };
        },
      },
    });
    await screen.findByText("Draft the launch note");
    await userEvent.click(screen.getByRole("checkbox", { name: "Archived" }));
    await screen.findByText("Draft the launch note");
    // In the order the list shows, so paging never leaves a busy older job off the first page (ticket #221).
    expect(seen).toContainEqual({
      order: "activity",
      includeArchived: true,
      includeSuperseded: false,
      limit: 50,
    });
  });

  it("says so when the space has no jobs", async () => {
    show([]);
    expect(await screen.findByText("No jobs in Marketing yet")).toBeInTheDocument();
  });

  describe("context menu", () => {
    const rightClick = (name: RegExp) =>
      userEvent.pointer({ keys: "[MouseRight]", target: screen.getByRole("link", { name }) });

    const withTools = (calls: unknown[][] = []) => {
      let pins: string[] = [];
      return renderPage(<JobList />, {
        tools: {
          "jobs.list": () => ({ items: jobs, next: null }),
          "jobs.pins": () => ({ jobIds: pins }),
          "jobs.pin": (input) => {
            record(calls, "pin", input);
            const { jobId, pinned } = input as { jobId: string; pinned: boolean };
            pins = pinned ? [...pins, jobId] : pins.filter((id) => id !== jobId);
            return { jobIds: pins };
          },
          "jobs.archive": (input) => record(calls, "archive", input),
          "jobs.delete": (input) => record(calls, "delete", input),
          "jobs.rename": (input) => record(calls, "rename", input),
        },
        me: { id: sam.id, role: "owner" },
      });
    };

    it("offers the job's actions on right-click and archives through jobs.archive", async () => {
      const calls: unknown[][] = [];
      withTools(calls);
      await screen.findByText("Draft the launch note");
      await rightClick(/Draft the launch note/);
      for (const name of [
        "Open job",
        "Pin to top",
        "Rename",
        "Archive",
        "Copy link",
        "Copy job ID",
        "Delete",
      ])
        expect(await screen.findByRole("menuitem", { name })).toBeInTheDocument();
      await userEvent.click(screen.getByRole("menuitem", { name: "Archive" }));
      await waitFor(() => expect(calls).toContainEqual(["archive", { jobId: "j1", restore: false }]));
    });

    it.each(["success", "failure"])("hides the row while archive is pending (%s)", async (outcome) => {
      const title = "Draft the launch note";
      const archived = makeJob({ id: "j1", title, archivedAt: "2026-10-21T10:00:00.000Z" });
      const request = Promise.withResolvers<typeof archived>();
      let items = jobs;
      renderPage(
        <>
          <JobList />
          <Toaster />
        </>,
        {
          tools: {
            "jobs.list": () => ({ items, next: null }),
            "jobs.archive": () => request.promise,
          },
          me: { id: sam.id, role: "owner" },
        },
      );

      await screen.findByText(title);
      await rightClick(/Draft the launch note/);
      await userEvent.click(screen.getByRole("menuitem", { name: "Archive" }));
      await waitFor(() => expect(screen.queryByText(title)).not.toBeInTheDocument());
      expect(screen.getByText("Check the pricing page")).toBeInTheDocument();

      if (outcome === "failure") {
        await act(() => request.reject(new Error("Archive refused")));
        expect(await screen.findByText(title)).toBeInTheDocument();
        expect(await screen.findByText("Archive refused")).toBeInTheDocument();
      } else {
        items = jobs.slice(1);
        await act(() => request.resolve(archived));
        expect(screen.queryByText(title)).not.toBeInTheDocument();
      }
    });

    it("renames and deletes with the right tool, deleting only after a confirmation", async () => {
      const calls: unknown[][] = [];
      withTools(calls);
      await screen.findByText("Check the pricing page");
      await rightClick(/Check the pricing page/);
      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const title = await screen.findByLabelText("Job title");
      await userEvent.clear(title);
      await userEvent.type(title, "Pricing page review");
      await userEvent.click(screen.getByRole("button", { name: "Rename" }));
      await waitFor(() =>
        expect(calls).toContainEqual(["rename", { jobId: "j2", title: "Pricing page review" }]),
      );

      await rightClick(/Check the pricing page|Pricing page review/);
      await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
      expect(calls.some((c) => c[0] === "delete")).toBe(false);
      await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
      await waitFor(() => expect(calls).toContainEqual(["delete", { jobId: "j2" }]));
    });

    it("pins a job to the top through jobs.pin, the same pins as the space panel's", async () => {
      const calls: unknown[][] = [];
      withTools(calls);
      await screen.findByText("Summarise the webinar");
      await rightClick(/Summarise the webinar/);
      await userEvent.click(await screen.findByRole("menuitem", { name: "Pin to top" }));
      const rows = screen.getAllByRole("link", { name: /Draft|Check|Summarise/ });
      expect(rows[0]).toHaveTextContent("Summarise the webinar");
      await waitFor(() => expect(calls).toContainEqual(["pin", { jobId: "j3", pinned: true }]));
    });

    it("selects several and archives them with one bulk call", async () => {
      const calls: unknown[][] = [];
      withTools(calls);
      await screen.findByText("Draft the launch note");
      await userEvent.click(screen.getByRole("button", { name: "Select" }));
      await userEvent.click(screen.getByRole("link", { name: /Draft the launch note/ }));
      await userEvent.click(screen.getByRole("link", { name: /Summarise the webinar/ }));
      expect(screen.getByText("2 selected")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Archive" }));
      await waitFor(() =>
        expect(calls.filter((c) => c[0] === "archive")).toEqual([
          ["archive", { jobIds: ["j1", "j3"], restore: false }],
        ]),
      );
    });
  });
});
