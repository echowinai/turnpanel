import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, directorTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { renderPage, type ToolHandler } from "../testing/harness";
import { DirectorWorkPanel } from "./DirectorWork";

const path = directorTools.DIRECTOR_PLAN_PATH;
const open = (over: Record<string, ToolHandler> = {}) =>
  renderPage(
    <DirectorWorkPanel space="spc_private" jobId="job_director" paused={false} onClose={() => {}} />,
    {
      tools: {
        "director.work": () => ({ items: [] }),
        "files.read": () => ({
          encoding: "utf8",
          content: "# To do\n- [ ] Check coverage\n# Scratchpad\nCompare branches",
          etag: "first",
        }),
        ...over,
      },
    },
  );
const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));

describe("Director workspace", () => {
  it("puts the live job and planned work together without losing quick capture across views", async () => {
    open({
      "director.work": () => ({
        items: [
          {
            jobId: "job_a",
            title: "Validate site",
            spaceId: "spc_a",
            spaceName: "Website",
            harness: "pi",
            status: "running",
            updatedAt: "2026-12-12T09:00:00Z",
            waiting: [],
          },
        ],
      }),
    });
    expect(await screen.findByText("Validate site")).toBeInTheDocument();
    expect(await screen.findByText("Check coverage")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("New to-do"), "Plan review");
    await click("Kanban");
    expect(screen.getByLabelText("New to-do")).toHaveValue("Plan review");
    expect(
      within(screen.getByRole("region", { name: "Planned" })).getByText("Check coverage"),
    ).toBeInTheDocument();
  });

  it("drills down from a space to its resources and back without leaving Director", async () => {
    open({
      "director.overview": () => ({
        spaces: ["Atlas", "Orchard"].map((name) => ({
          id: name,
          name,
          status: "running",
          more: [],
          unavailable: [],
          resources: [{ kind: "services", id: "svc_web", name: `${name} preview`, status: "running" }],
        })),
      }),
    });
    await click("Map");
    expect(await screen.findByText("2 spaces")).toBeVisible();
    expect(within(screen.getByRole("row", { name: /Total/ })).getAllByRole("cell")[1]).toHaveTextContent("2");
    await userEvent.click(await screen.findByRole("button", { name: "Orchard · Services · 1" }));
    expect(screen.getByRole("link", { name: /Orchard preview/ })).toHaveAttribute(
      "href",
      "/spaces/Orchard/automations/services/svc_web",
    );
    await click("Organization");
    expect(screen.getByRole("button", { name: "Explore Atlas" })).toBeVisible();
    await userEvent.type(screen.getByLabelText("Search organization"), "orchard preview");
    expect(screen.queryByRole("button", { name: "Explore Atlas" })).toBeNull();
  });
  it("captures private Markdown without starting work, then explicitly hands it to Director", async () => {
    let content = "";
    const { callTool } = open({
      "files.read": () =>
        content ? { content, encoding: "utf8", etag: "first" } : new ApiError("not_found", "No plan yet"),
      "files.write": (input) => {
        content = (input as { content: string }).content;
        return { path, size: content.length };
      },
      "jobs.send": () => ({ delivered: "turn" }),
    });
    await userEvent.type(await screen.findByLabelText("New to-do"), "Review staging");
    await click("Add");
    expect(await screen.findByText("Review staging")).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "files.write",
      expect.objectContaining({
        path,
        ifAbsent: true,
        content: expect.stringContaining("- [ ] Review staging"),
      }),
      expect.objectContaining({ space: "spc_private" }),
    );
    await click("Delegate");
    expect(callTool.mock.calls.some(([tool]) => tool === "jobs.send")).toBe(false);
    await click("Send to Director");
    expect(callTool).toHaveBeenCalledWith(
      "jobs.send",
      { jobId: "job_director", message: { text: expect.stringContaining("Review staging") } },
      expect.objectContaining({ space: "spc_private" }),
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "Review staging" }));
    expect(callTool).toHaveBeenCalledWith(
      "files.write",
      expect.objectContaining({
        path,
        ifMatch: "first",
        content: expect.stringContaining("- [x] Review staging"),
      }),
      expect.anything(),
    );
  });
  it("edits the scratchpad without overwriting checkboxes or standing responsibilities", async () => {
    const content = "# To do\n- [ ] Ship\n# Scratchpad\nTry a spare host\n# Responsibilities\nCheck builds";
    const { callTool } = open({
      "files.read": () => ({ encoding: "utf8", content, etag: "abc" }),
      "files.write": () => ({ path, size: 1 }),
    });
    await userEvent.click(await screen.findByText("Notes and responsibilities"));
    await userEvent.click(await screen.findByRole("button", { name: "Edit Scratchpad" }));
    await userEvent.type(screen.getByLabelText("Scratchpad"), " first");
    await click("Save plan");
    expect(callTool).toHaveBeenCalledWith(
      "files.write",
      { path, ifMatch: "abc", content: content.replace("host", "host first\n") },
      expect.anything(),
    );
  });
  it("keeps unsaved notes after a concurrent edit", async () => {
    let conflict = false;
    open({
      "files.read": () => ({
        content: conflict ? "New work" : "Previous work",
        etag: conflict ? "v2" : "v1",
        encoding: "utf8",
      }),
      "files.write": () => {
        conflict = true;
        return new ApiError("conflict", "Updated elsewhere");
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit Markdown" }));
    const draft = screen.getByLabelText("Plan Markdown");
    await userEvent.type(draft, " plus notes");
    await click("Save plan");
    expect(await screen.findByText("New work")).toBeInTheDocument();
    expect(draft).toHaveValue("Previous work plus notes");
    expect(screen.getByRole("button", { name: "Save plan" })).toBeDisabled();
  });
  it("combines plans with live jobs without changing their state", async () => {
    open({
      "jobs.recent": () => ({
        items: [
          {
            id: "job_live",
            spaceId: "spc_a",
            title: "Review logs",
            status: "idle",
            tasks: [{ status: "running" }],
          },
          { id: "job_wait", spaceId: "spc_b", title: "Test build", status: "waiting" },
        ],
        next: null,
      }),
      "spaces.list": () => ({ items: [{ id: "spc_a", name: "Website" }] }),
    });
    await click("Kanban");
    expect(await screen.findByText("Check coverage")).toBeInTheDocument();
    await click("All jobs");
    expect(
      await within(screen.getByRole("region", { name: "In progress" })).findByText("Review logs"),
    ).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Needs attention" })).getByRole("link")).toHaveAttribute(
      "href",
      "/spaces/spc_b/jobs/job_wait",
    );
  });
  it("navigates and filters the map while keeping unavailable groups visible", async () => {
    open({
      "director.overview": () => ({
        spaces: [
          {
            id: "spc_a",
            name: "Atlas",
            status: "running",
            resources: [
              { kind: "services", id: "svc_web", name: "Preview", status: "failed" },
              { kind: "services", id: "svc_other", name: "Search", status: "running" },
            ],
            more: [],
            unavailable: ["apps"],
          },
        ],
      }),
    });
    await click("Map");
    expect(await screen.findByText("1 group unavailable")).toBeVisible();
    expect(screen.getByTitle("Unknown")).toBeVisible();
    await userEvent.click(await screen.findByRole("button", { name: "Explore Atlas" }));
    expect(await screen.findByRole("link", { name: /Preview/ })).toHaveAttribute(
      "href",
      "/spaces/spc_a/automations/services/svc_web",
    );
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    const services = screen.getByRole("button", { name: /Services/ });
    await userEvent.click(services);
    expect(services).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Preview")).toBeNull();
    await userEvent.click(services);
    expect(screen.getByText("Preview")).toBeInTheDocument();
    await click("Needs attention");
    expect(screen.queryByText("Search")).toBeNull();
    await userEvent.type(screen.getByLabelText("Search organization"), "missing");
    expect(screen.getByText("No matching spaces")).toBeInTheDocument();
  });
});
