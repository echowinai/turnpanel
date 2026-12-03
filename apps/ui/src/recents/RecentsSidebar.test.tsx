import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Job } from "@turnpanel/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { personKey } from "../shell/persist";
import { fieldNotes, makeJob, marketing, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { RecentsSidebar } from "./RecentsSidebar";

const NOW = Date.now();
const ago = (m: number) => new Date(NOW - m * 60000).toISOString();
const key = (name: string) => personKey(sam.id, name);

const jobs: Job[] = [
  makeJob({ id: "j1", title: "Draft the launch note", status: "waiting", updatedAt: ago(2) }),
  makeJob({ id: "j2", title: "Check the pricing page", status: "running", updatedAt: ago(3) }),
  makeJob({ id: "j3", title: "Summarise the webinar", status: "idle", updatedAt: ago(30) }),
  makeJob({
    id: "j4",
    title: "Fix the invoice test",
    status: "idle",
    spaceId: fieldNotes.id,
    updatedAt: ago(60),
  }),
  makeJob({
    id: "j5",
    title: "Plan the quarter",
    status: "idle",
    spaceId: fieldNotes.id,
    updatedAt: ago(90),
  }),
];

const harnesses = {
  items: [{ id: "pi", capabilities: { compaction: true } }],
};

/** Renders, then waits for the signed-in person to arrive: the card starts its per-person memory fresh then. */
async function show(
  props: Partial<Parameters<typeof RecentsSidebar>[0]> = {},
  options: {
    items?: Job[];
    path?: string;
    tools?: Record<string, (input: unknown, ctx: { space?: string }) => unknown>;
  } = {},
) {
  const page = renderPage(<RecentsSidebar spaces={[marketing, fieldNotes]} {...props} />, {
    me: { id: sam.id, role: "member" },
    route: "/spaces/:spaceId/jobs/:jobId",
    path: options.path ?? `/spaces/${marketing.id}/jobs/new`,
    tools: {
      "jobs.recent": () => ({ items: options.items ?? jobs, next: null }),
      "harnesses.list": () => harnesses,
      "jobs.rename": (input) => ({ ...jobs[0], ...(input as object) }),
      "jobs.archive": () => jobs[0],
      "jobs.delete": () => ({ ok: true }),
      "jobs.compact": () => ({ ok: true }),
      ...options.tools,
    },
  });
  await waitFor(() => expect(page.callTool).toHaveBeenCalledWith("people.me", {}, expect.anything()));
  await new Promise((resolve) => setTimeout(resolve, 30));
  return page;
}

const row = (title: string) => screen.findByRole("link", { name: new RegExp(title) });

beforeEach(() => localStorage.clear());

describe("recent jobs card", () => {
  it("lists the jobs with the state in words and the space beside it, the one that needs you first", async () => {
    await show();
    const first = await row("Draft the launch note");
    expect(first).toHaveTextContent("Needs you");
    expect(first).toHaveTextContent("Marketing");
    expect(await row("Check the pricing page")).toHaveTextContent("Running");
    const links = screen.getAllByRole("link");
    expect(links[0]).toHaveTextContent("Draft the launch note");
    expect(links[1]).toHaveTextContent("Check the pricing page");
    expect(screen.getByText("2 live")).toBeInTheDocument();
  });

  it("opens a job in its own space", async () => {
    await show();
    expect(await row("Fix the invoice test")).toHaveAttribute("href", `/spaces/${fieldNotes.id}/jobs/j4`);
  });

  it("switches to the live face and remembers it for this person", async () => {
    await show();
    await row("Draft the launch note");
    await userEvent.click(screen.getByRole("button", { name: "Live only" }));
    expect(screen.queryByRole("link", { name: /Summarise the webinar/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Check the pricing page/ })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key("recentsFace")) ?? "null")).toBe("live");
  });

  it("pins a job to the top and keeps the pin", async () => {
    await show();
    await row("Plan the quarter");
    await userEvent.click(screen.getByRole("button", { name: "Pin Plan the quarter" }));
    expect(screen.getByRole("button", { name: "Pin Plan the quarter" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getAllByRole("link")[0]).toHaveTextContent("Plan the quarter");
    expect(JSON.parse(localStorage.getItem(key("recentsPins")) ?? "[]")).toEqual(["j5"]);
    await userEvent.click(screen.getByRole("button", { name: "Pin Plan the quarter" }));
    expect(JSON.parse(localStorage.getItem(key("recentsPins")) ?? "[]")).toEqual([]);
  });

  it("hides the jobs apps started and their sub-agents, says how many, and remembers it for this person", async () => {
    const withApps: Job[] = [
      ...jobs,
      makeJob({
        id: "a1",
        title: "Ticket 12",
        updatedAt: ago(1),
        origin: { kind: "app", appId: "app_board" },
      }),
      makeJob({
        id: "a2",
        title: "Explore the codebase",
        updatedAt: ago(4),
        parentJobId: "a1",
        origin: { kind: "harness_subagent", callId: "c1" },
      }),
    ];
    await show({}, { items: withApps });
    await row("Ticket 12");
    const toggle = screen.getByRole("button", { name: "Hide app jobs" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(toggle);
    expect(screen.queryByRole("link", { name: /Ticket 12/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Explore the codebase/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Draft the launch note/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show app jobs" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("2 app jobs hidden")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key("recentsHideApps")) ?? "null")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(await row("Ticket 12")).toBeInTheDocument();
    expect(screen.queryByText(/app jobs? hidden/)).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key("recentsHideApps")) ?? "null")).toBe(false);
  });

  it("says so when every job left is an app's, rather than showing nothing", async () => {
    localStorage.setItem(key("recentsHideApps"), "true");
    await show(
      {},
      {
        items: [
          makeJob({
            id: "a1",
            title: "Ticket 12",
            updatedAt: ago(1),
            origin: { kind: "app", appId: "app_board" },
          }),
        ],
      },
    );
    expect(await screen.findByText("No jobs of your own here.")).toBeInTheDocument();
    expect(screen.getByText("1 app job hidden")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Ticket 12/ })).not.toBeInTheDocument();
  });

  it("narrows to the ticked spaces with a chip that names them and clears the filter", async () => {
    await show();
    await row("Draft the launch note");
    await userEvent.click(screen.getByRole("button", { name: "Filter jobs" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Field notes" }));
    expect(screen.queryByRole("link", { name: /Draft the launch note/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Fix the invoice test/ })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key("recentsSpaces")) ?? "[]")).toEqual([fieldNotes.id]);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Showing Field notes. Show all spaces" }));
    expect(await row("Draft the launch note")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key("recentsSpaces")) ?? "[]")).toEqual([]);
  });

  it("shows only the jobs assigned to me, counts them, remembers it and clears from the chip", async () => {
    const mixed: Job[] = [
      makeJob({ id: "m1", title: "My running job", status: "running", updatedAt: ago(1) }),
      makeJob({
        id: "o1",
        title: "Their running job",
        status: "running",
        ownerId: "per_other",
        updatedAt: ago(2),
      }),
      makeJob({
        id: "o2",
        title: "Their waiting job",
        status: "waiting",
        ownerId: "per_other",
        updatedAt: ago(3),
      }),
      makeJob({ id: "u1", title: "Nobody's job", status: "running", ownerId: "", updatedAt: ago(4) }),
      makeJob({ id: "m2", title: "My quiet job", status: "idle", updatedAt: ago(50) }),
    ];
    await show({}, { items: mixed });
    await row("Their running job");
    expect(screen.getByText("4 live")).toBeInTheDocument();
    const funnel = screen.getByRole("button", { name: "Filter jobs" });
    expect(funnel.className).not.toContain("bg-splash");
    await userEvent.click(funnel);
    await userEvent.click(await screen.findByRole("checkbox", { name: "Assigned to me" }));
    // Immediately: only the person's own jobs, and the count follows the visible rows.
    expect(screen.queryByRole("link", { name: /Their running job/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Their waiting job/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Nobody's job/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /My running job/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /My quiet job/ })).toBeInTheDocument();
    expect(screen.getByText("1 live")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key("recentsMine")) ?? "false")).toBe(true);
    await userEvent.keyboard("{Escape}");
    // The funnel is tinted while the filter is on.
    expect(screen.getByRole("button", { name: "Filter jobs, showing assigned to me" }).className).toContain(
      "bg-splash",
    );
    // Combined with the space filter: nothing of mine in Field notes, so the card says so.
    await userEvent.click(screen.getByRole("button", { name: "Filter jobs, showing assigned to me" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Field notes" }));
    expect(screen.queryByRole("link", { name: /My running job/ })).not.toBeInTheDocument();
    expect(screen.getByText("No jobs assigned to you in Field notes.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await row("Their running job")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key("recentsMine")) ?? "true")).toBe(false);
    // On again, then off from its chip.
    await userEvent.click(screen.getByRole("checkbox", { name: "Assigned to me" }));
    await userEvent.keyboard("{Escape}");
    await userEvent.click(
      screen.getByRole("button", { name: "Showing jobs assigned to me. Show everyone's jobs" }),
    );
    expect(await row("Their waiting job")).toBeInTheDocument();
    expect(screen.getByText("4 live")).toBeInTheDocument();
  });

  it("starts with the remembered assigned-to-me filter and says when nothing is assigned", async () => {
    localStorage.setItem(key("recentsMine"), "true");
    await show(
      {},
      { items: [makeJob({ id: "o1", title: "Their running job", status: "running", ownerId: "per_other" })] },
    );
    expect(await screen.findByText("No jobs assigned to you.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Their running job/ })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Showing jobs assigned to me. Show everyone's jobs" }),
    ).toBeInTheDocument();
  });

  it("draws the folded strip with no job bars, and opens on a click", async () => {
    const onToggle = vi.fn();
    await show({ collapsed: true, onToggle });
    await screen.findByLabelText("Recent jobs, folded");
    expect(screen.queryByTitle("1 need you")).not.toBeInTheDocument();
    expect(screen.queryByTitle("1 running")).not.toBeInTheDocument();
    expect(screen.queryByText("RUN")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open the recent jobs column" }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("has the fold chevron call the frame's toggle", async () => {
    const onToggle = vi.fn();
    await show({ onToggle });
    await row("Draft the launch note");
    await userEvent.click(screen.getByRole("button", { name: "Fold the recent jobs column" }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("stands in for the open job at the top when it is not one of the rows", async () => {
    const many = [...jobs];
    for (let i = 0; i < 25; i++)
      many.push(makeJob({ id: `x${i}`, title: `Older job ${i}`, updatedAt: ago(1000 + i) }));
    await show(
      {},
      {
        items: [...many, makeJob({ id: "far", title: "Very old job", updatedAt: ago(99999) })],
        path: `/spaces/${marketing.id}/jobs/far`,
      },
    );
    const shadow = await screen.findByRole("link", { name: "Very old job, current" });
    expect(shadow).toHaveAttribute("aria-current", "page");
    expect(shadow).toHaveTextContent("Current");
  });

  it("keeps a finished job where it stood when it is opened, without the Done mark", async () => {
    localStorage.setItem(key("recentsSince"), JSON.stringify(ago(24 * 60)));
    const done = [
      makeJob({ id: "a", title: "Newest quiet", status: "running", updatedAt: ago(1) }),
      makeJob({ id: "b", title: "Finished earlier", status: "idle", updatedAt: ago(40) }),
      makeJob({ id: "c", title: "Quiet one", status: "idle", updatedAt: ago(5000) }),
    ];
    localStorage.setItem(key("recentsLooked"), JSON.stringify({ c: ago(0) }));
    const { router } = await show({}, { items: done });
    expect(await row("Finished earlier")).toHaveTextContent("Done");
    await router.navigate(`/spaces/${marketing.id}/jobs/b`);
    const opened = await row("Finished earlier");
    await waitFor(() => expect(opened).not.toHaveTextContent("Done"));
    const links = screen.getAllByRole("link");
    expect(links[0]).toHaveTextContent("Newest quiet");
    expect(links[1]).toHaveTextContent("Finished earlier");
    expect(opened).toHaveAttribute("aria-current", "page");
  });
});

describe("a job's actions, each one a registry tool in the job's own space", () => {
  const openMenu = async (title: string) => {
    fireEvent.contextMenu(await row(title));
    return screen.findByRole("menu", { name: "Job actions" });
  };

  it("renames inline from the menu: Rename, type, Enter calls jobs.rename", async () => {
    const { callTool } = await show();
    const menu = await openMenu("Fix the invoice test");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Rename" }));
    const input = await screen.findByLabelText("Rename Fix the invoice test");
    await userEvent.clear(input);
    await userEvent.type(input, "Fix the flaky invoice test{Enter}");
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "jobs.rename",
        { jobId: "j4", title: "Fix the flaky invoice test" },
        { space: fieldNotes.id },
      ),
    );
  });

  it("archives from the menu and from the hover button", async () => {
    const { callTool } = await show();
    const menu = await openMenu("Draft the launch note");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "jobs.archive",
        { jobId: "j1", restore: false },
        { space: marketing.id },
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Archive Summarise the webinar" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "jobs.archive",
        { jobId: "j3", restore: false },
        { space: marketing.id },
      ),
    );
  });

  it("deletes only after a confirmation", async () => {
    const { callTool } = await show(
      { spaces: [{ ...marketing, role: "admin" }, fieldNotes] },
      { items: jobs },
    );
    const menu = await openMenu("Summarise the webinar");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(callTool).not.toHaveBeenCalledWith("jobs.delete", expect.anything(), expect.anything());
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(callTool).not.toHaveBeenCalledWith("jobs.delete", expect.anything(), expect.anything());
    const again = await openMenu("Summarise the webinar");
    await userEvent.click(within(again).getByRole("menuitem", { name: "Delete" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("jobs.delete", { jobId: "j3" }, { space: marketing.id }),
    );
  });

  it("offers Compact now only where the harness can, and calls jobs.compact", async () => {
    const { callTool } = await show();
    const menu = await openMenu("Summarise the webinar");
    const compact = await within(menu).findByRole("menuitem", { name: "Compact now" });
    await waitFor(() => expect(compact).toBeEnabled());
    await userEvent.click(compact);
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("jobs.compact", { jobId: "j3" }, { space: marketing.id }),
    );
  });

  it("leaves Compact now out for a harness that cannot compact, and Delete out for someone who cannot delete", async () => {
    await show(
      {},
      { tools: { "harnesses.list": () => ({ items: [{ id: "pi", capabilities: { compaction: false } }] }) } },
    );
    const menu = await openMenu("Summarise the webinar");
    await waitFor(() =>
      expect(within(menu).queryByRole("menuitem", { name: "Compact now" })).not.toBeInTheDocument(),
    );
    // A plain member is not a space admin: jobs.delete is space_admin.
    expect(within(menu).queryByRole("menuitem", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("copies the job id", async () => {
    const user = userEvent.setup();
    await show();
    fireEvent.contextMenu(await row("Draft the launch note"));
    const menu = await screen.findByRole("menu", { name: "Job actions" });
    await user.click(within(menu).getByRole("menuitem", { name: "Copy job ID" }));
    expect(await navigator.clipboard.readText()).toBe("j1");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });

  it("opens the job from the menu", async () => {
    const { router } = await show();
    const menu = await openMenu("Fix the invoice test");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Open job" }));
    expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs/j4`);
  });

  it("opens the same menu on a touch hold, inert until the finger lifts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show();
      const link = await row("Draft the launch note");
      // jsdom's TouchEvent cannot carry touch points, so a plain event stands in with the one `touches` read.
      const start = new Event("touchstart", { bubbles: true, cancelable: true });
      const touches = Object.assign([{ clientX: 40, clientY: 40 }], { item: (i: number) => touches[i] });
      Object.defineProperty(start, "touches", { value: touches });
      fireEvent(link, start);
      await vi.advanceTimersByTimeAsync(400);
      const menu = await screen.findByRole("menu", { name: "Job actions" });
      expect(menu).toHaveStyle({ pointerEvents: "none" });
      fireEvent.touchEnd(link);
      await vi.advanceTimersByTimeAsync(50);
      await waitFor(() => expect(menu).toHaveStyle({ pointerEvents: "auto" }));
    } finally {
      vi.useRealTimers();
    }
  });
});
