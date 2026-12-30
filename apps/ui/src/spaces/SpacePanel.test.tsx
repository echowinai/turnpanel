import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addJobEntry } from "../api/hooks";
import {
  newJobDraftKey,
  readComposerDraft,
  resetComposerDraftsForTests,
  writeComposerDraft,
} from "../composer/drafts";
import { fieldNotes, makeJob, makeSpace, marketing, owner } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { SpacePanel } from "./SpacePanel";

const JOBS = [
  makeJob({ id: "job_old", title: "Tidy the brand folder", updatedAt: "2026-10-01T09:00:00.000Z" }),
  makeJob({
    id: "job_wait",
    title: "Pick the launch date",
    status: "waiting",
    updatedAt: "2026-10-20T09:00:00.000Z",
  }),
  makeJob({
    id: "job_run",
    title: "Draft the post",
    status: "running",
    model: "claude-sonnet-4",
    updatedAt: "2026-10-21T09:00:00.000Z",
  }),
];
const ARCHIVED = makeJob({
  id: "job_arch",
  title: "Old onboarding copy",
  archivedAt: "2026-09-01T09:00:00.000Z",
  updatedAt: "2026-09-01T09:00:00.000Z",
});

function tools(extra: Record<string, ToolHandler> = {}): Record<string, ToolHandler> {
  return {
    "spaces.list": () => ({ items: [marketing, fieldNotes] }),
    "rail.layout.get": () => ({ order: [], more: [] }),
    "rail.layout.set": (input) => input,
    "jobs.list": (input) => ({
      next: null,
      items: (input as { archivedOnly?: boolean }).archivedOnly
        ? [ARCHIVED]
        : (input as { includeArchived?: boolean }).includeArchived
          ? [...JOBS, ARCHIVED]
          : JOBS,
    }),
    "apps.list": () => ({
      items: [
        {
          id: "app_budget",
          name: "Budget tracker",
          description: "Spend per campaign",
          version: "1",
          status: "installed",
          enabled: true,
          capabilities: [],
          views: [],
          problem: null,
        },
      ],
    }),
    "skills.find": () => ({
      items: [
        { name: "brand-voice", description: "Our tone", path: "skills/brand-voice", thirdParty: false },
      ],
    }),
    "harnesses.list": () => ({
      items: [{ id: "pi", label: "Pi", capabilities: { compaction: true } }],
    }),
    "jobs.archive": (input) => ({
      ...JOBS[0],
      archivedAt: (input as { restore: boolean }).restore ? null : "now",
    }),
    "jobs.rename": () => ({}),
    "jobs.delete": () => ({ ok: true }),
    "jobs.compact": () => ({ ok: true }),
    "apps.uninstall": () => ({ ok: true }),
    "apps.home": () => ({ appId: null }),
    "spaces.update": () => ({}),
    ...extra,
  };
}

function setup(extra: Record<string, ToolHandler> = {}, path = `/spaces/${marketing.id}/jobs`, me = owner) {
  return renderPage(<SpacePanel space={marketing} />, {
    tools: tools(extra),
    route: "/spaces/:spaceId/*",
    path,
    me: { id: me.id, role: me.role },
  });
}

const KEY = `turnpanel.ui.${owner.id}.panelSections.v2`;

describe("SpacePanel", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetComposerDraftsForTests();
  });

  it("lists jobs with the ones that need you or are running first, in v1's two-line rows", async () => {
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const rows = await within(panel).findAllByRole("link", { name: /, (needs you|running|done)$/ });
    expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
      "Pick the launch date, needs you",
      "Draft the post, running",
      "Tidy the brand folder, done",
    ]);
    // The second line says who does the job: the harness, then its model.
    expect(within(panel).getByText("claude-sonnet-4")).toBeInTheDocument();
  });

  it("asks for its jobs in the order it shows them, live first then latest activity (ticket #221)", async () => {
    const asked: Array<Record<string, unknown>> = [];
    setup({
      "jobs.list": (input) => {
        asked.push(input as Record<string, unknown>);
        return { next: null, items: JOBS };
      },
    });
    await screen.findByRole("link", { name: "Draft the post, running" });
    const regular = asked.find((i) => i.excludeAppIds && !i.archivedOnly && !i.ids);
    expect(regular).toMatchObject({ order: "activity", limit: 50 });
  });

  it("marks the open job as the current page and lights its row", async () => {
    setup({}, `/spaces/${marketing.id}/jobs/job_run`);
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const open = await within(panel).findByRole("link", { name: "Draft the post, running" });
    expect(open).toHaveAttribute("aria-current", "page");
    expect(open.closest("[data-job-row]")).toHaveClass("panel-row-active");
  });

  it("shows a draft row for the new job page, and none elsewhere", async () => {
    setup({}, `/spaces/${marketing.id}/jobs/new`);
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    expect(await within(panel).findByRole("link", { name: /^New job/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("keeps the new job's row while its composer holds an unsent draft, until it is discarded", async () => {
    writeComposerDraft(newJobDraftKey(marketing.id), {
      text: "Connect the support inbox\nand more",
      pastes: [],
    });
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const row = await within(panel).findByRole("link", { name: "New job draft: Connect the support inbox" });
    expect(row).toHaveAttribute("href", `/spaces/${marketing.id}/jobs/new`);
    expect(row).not.toHaveAttribute("aria-current");
    await userEvent.click(within(panel).getByRole("button", { name: "Discard new job draft" }));
    await waitFor(() => expect(within(panel).queryByRole("link", { name: /^New job/ })).toBeNull());
    expect(readComposerDraft(newJobDraftKey(marketing.id)).text).toBe("");
  });

  it("uses the Skills tile and keeps Jobs open", async () => {
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const grid = within(panel).getByRole("navigation", { name: "Space pages" });
    const skills = within(grid).getByRole("link", { name: "Skills" });
    expect(skills).toHaveAttribute("title", "Skills");
    expect(skills).toHaveAttribute("href", `/spaces/${marketing.id}/skills`);
    await userEvent.click(skills);
    expect(skills).toHaveAttribute("aria-current", "page");
    expect(await within(panel).findByRole("link", { name: "Draft the post, running" })).toBeInTheDocument();
    expect(within(panel).queryByTitle("Expand Skills")).not.toBeInTheDocument();
  });

  it("uses the Jobs accordion when the saved sidebar had Skills open", async () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ open: "skills", appsOpen: false, showArchived: false }),
    );
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    expect(await within(panel).findByRole("link", { name: "Draft the post, running" })).toBeInTheDocument();
    expect(within(panel).queryByRole("link", { name: "Budget tracker" })).not.toBeInTheDocument();
  });

  it("reads archived jobs only after the archive toggle is pressed, and opens that section", async () => {
    const { callTool } = setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    await within(panel).findByRole("link", { name: "Draft the post, running" });
    expect(callTool).not.toHaveBeenCalledWith(
      "jobs.list",
      expect.objectContaining({ archivedOnly: true }),
      expect.anything(),
    );
    await userEvent.click(within(panel).getByRole("button", { name: "Show archived" }));
    expect(await within(panel).findByRole("link", { name: /Old onboarding copy/ })).toBeInTheDocument();
    expect(callTool).toHaveBeenCalledWith(
      "jobs.list",
      expect.objectContaining({ archivedOnly: true }),
      expect.objectContaining({ space: marketing.id }),
    );
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? "{}")).toMatchObject({
      open: "archived",
      showArchived: true,
    });
  });

  describe("my jobs only", () => {
    const theirs = makeJob({
      id: "job_theirs",
      title: "Check the ad budget",
      ownerId: "usr_priya",
      updatedAt: "2026-10-22T09:00:00.000Z",
    });
    const show = (personal: boolean) =>
      renderPage(<SpacePanel space={marketing} />, {
        tools: tools({ "jobs.list": () => ({ next: null, items: [...JOBS, theirs] }) }),
        route: "/spaces/:spaceId/*",
        path: `/spaces/${marketing.id}/jobs`,
        me: { id: owner.id, role: owner.role },
        getJson: (path) => (path === "/api/sign-in/methods" ? { turnpanel: false, personal } : null),
      });

    it("hides other people's jobs while it is on, and remembers it", async () => {
      show(false);
      const jobs = await screen.findByRole("region", { name: "Jobs" });
      expect(await within(jobs).findByText("Check the ad budget")).toBeInTheDocument();
      const toggle = await screen.findByRole("button", { name: "My jobs only" });
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      await userEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-pressed", "true");
      expect(within(jobs).queryByText("Check the ad budget")).toBeNull();
      expect(within(jobs).getByText("Draft the post")).toBeInTheDocument();
      expect(JSON.parse(window.localStorage.getItem(KEY) ?? "{}")).toMatchObject({ mineOnly: true });
    });
  });

  describe("pinned jobs", () => {
    /** The server's pins for the signed-in person, as jobs.pins and jobs.pin keep them. */
    function pinTools(start: string[] = []) {
      let ids = [...start];
      return {
        "jobs.pins": () => ({ jobIds: ids }),
        "jobs.pin": (input: unknown) => {
          const { jobId, pinned } = input as { jobId: string; pinned: boolean };
          ids = pinned ? (ids.includes(jobId) ? ids : [...ids, jobId]) : ids.filter((id) => id !== jobId);
          return { jobIds: ids };
        },
      } satisfies Record<string, ToolHandler>;
    }
    const order = async () => {
      const jobs = await screen.findByRole("region", { name: "Jobs" });
      return within(jobs)
        .getAllByRole("link", { name: /, (pinned, )?(needs you|running|done)$/ })
        .map((r) => r.getAttribute("aria-label"));
    };

    it("shows a pin whatever page its job is on, read by id with the Jobs section's filters (ticket #221)", async () => {
      const far = makeJob({ id: "job_far", title: "Migration test", updatedAt: "2026-09-01T09:00:00.000Z" });
      const asked: Array<Record<string, unknown>> = [];
      setup({
        ...pinTools(["job_far"]),
        "jobs.list": (input) => {
          const i = input as { ids?: string[]; archivedOnly?: boolean };
          asked.push(input as Record<string, unknown>);
          if (i.ids) return { next: null, items: i.ids.includes("job_far") ? [far] : [] };
          // job_far is past the first page.
          return { next: i.archivedOnly ? null : "more", items: i.archivedOnly ? [] : JOBS };
        },
      });
      await waitFor(async () =>
        expect(await order()).toEqual([
          "Migration test, pinned, done",
          "Pick the launch date, needs you",
          "Draft the post, running",
          "Tidy the brand folder, done",
        ]),
      );
      expect(asked).toContainEqual(
        expect.objectContaining({ ids: ["job_far"], excludeAppIds: ["app_budget"] }),
      );
    });

    it("lists the person's pins first, in the order pinned, each with a pin", async () => {
      setup(pinTools(["job_old", "job_run"]));
      await waitFor(async () =>
        expect(await order()).toEqual([
          "Tidy the brand folder, pinned, done",
          "Draft the post, pinned, running",
          "Pick the launch date, needs you",
        ]),
      );
      const jobs = screen.getByRole("region", { name: "Jobs" });
      expect(jobs.querySelectorAll("[data-job-pinned]")).toHaveLength(2);
    });

    it("pins from the job's menu at once, and unpinning puts it back in its place", async () => {
      const { callTool } = setup(pinTools());
      const link = await screen.findByRole("link", { name: "Tidy the brand folder, done" });
      fireEvent.contextMenu(link);
      const menu = await screen.findByRole("menu", { name: "Job actions" });
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Pin" }));
      expect((await order())[0]).toBe("Tidy the brand folder, pinned, done");
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "jobs.pin",
          { jobId: "job_old", pinned: true },
          expect.objectContaining({ space: marketing.id }),
        ),
      );

      fireEvent.contextMenu(await screen.findByRole("link", { name: "Tidy the brand folder, pinned, done" }));
      const again = await screen.findByRole("menu", { name: "Job actions" });
      await userEvent.click(within(again).getByRole("menuitem", { name: "Unpin" }));
      await waitFor(async () =>
        expect(await order()).toEqual([
          "Pick the launch date, needs you",
          "Draft the post, running",
          "Tidy the brand folder, done",
        ]),
      );
    });

    it("keeps pins in the one list, set apart by a tint rather than a divider", async () => {
      setup(pinTools(["job_old"]));
      await waitFor(async () => expect((await order())[0]).toBe("Tidy the brand folder, pinned, done"));
      const jobs = screen.getByRole("region", { name: "Jobs" });
      expect(within(jobs).queryByRole("separator")).toBeNull();
      const row = (id: string) => jobs.querySelector(`[data-job-row="${id}"]`);
      expect(row("job_old")).toHaveClass("bg-splash/6");
      expect(row("job_wait")).not.toHaveClass("bg-splash/6");

      fireEvent.contextMenu(await screen.findByRole("link", { name: "Tidy the brand folder, pinned, done" }));
      const menu = await screen.findByRole("menu", { name: "Job actions" });
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Unpin" }));
      await waitFor(() => expect(row("job_old")).not.toHaveClass("bg-splash/6"));
    });

    /** Every row in Jobs from the top, the new job's draft row included. */
    const rowsInJobs = () =>
      within(screen.getByRole("region", { name: "Jobs" }))
        .getAllByRole("link")
        .map((r) => r.getAttribute("aria-label") ?? r.textContent ?? "")
        .filter((name) => name.startsWith("New job") || /, (needs you|running|done)$/.test(name));

    it("puts the new job's draft row at the top of the regular rows, below the pins", async () => {
      setup(pinTools(["job_old"]), `/spaces/${marketing.id}/jobs/new`);
      await waitFor(() =>
        expect(rowsInJobs()).toEqual([
          "Tidy the brand folder, pinned, done",
          expect.stringMatching(/^New job/),
          "Pick the launch date, needs you",
          "Draft the post, running",
        ]),
      );
    });

    it("puts the draft row below the pins even when every job is pinned", async () => {
      setup(pinTools(["job_old", "job_run", "job_wait"]), `/spaces/${marketing.id}/jobs/new`);
      await waitFor(() => expect(rowsInJobs()).toHaveLength(4));
      expect(rowsInJobs().at(-1)).toMatch(/^New job/);
    });

    it("shows a just-started job at the top of the regular rows at once, and still after a reload", async () => {
      const started = makeJob({
        id: "job_new",
        title: "Plan the spring campaign",
        status: "running",
        updatedAt: "2026-10-22T09:00:00.000Z",
      });
      let items = [...JOBS];
      // While `held` is set the server's list answer waits, so only the row put in place at once is on screen.
      let held: Promise<void> | null = null;
      const listed = {
        "jobs.list": async () => {
          if (held) await held;
          return { next: null, items };
        },
      };
      const { queryClient, router } = setup(
        { ...pinTools(["job_old", "job_wait"]), ...listed },
        `/spaces/${marketing.id}/jobs/new`,
      );
      await waitFor(() => expect(rowsInJobs()[2]).toMatch(/^New job/));

      // What the composer does once jobs.start answers, before the server's list has answered with the job.
      let release = () => {};
      held = new Promise((resolve) => {
        release = resolve;
      });
      addJobEntry(queryClient, marketing.id, started);
      await router.navigate(`/spaces/${marketing.id}/jobs/job_new`);
      const expected = [
        "Tidy the brand folder, pinned, done",
        "Pick the launch date, pinned, needs you",
        "Plan the spring campaign, running",
        "Draft the post, running",
      ];
      await waitFor(() => expect(rowsInJobs()).toEqual(expected));

      // The refetch that follows, and a fresh load, find it in the same place.
      items = [...JOBS, started];
      held = null;
      release();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(rowsInJobs()).toEqual(expected);
      cleanup();
      setup({ ...pinTools(["job_old", "job_wait"]), ...listed }, `/spaces/${marketing.id}/jobs/job_new`);
      await waitFor(() => expect(rowsInJobs()).toEqual(expected));
    });

    it("leaves archived jobs out of the pinned rows and offers no Pin in the archive", async () => {
      window.localStorage.setItem(KEY, JSON.stringify({ open: "jobs", appsOpen: true, showArchived: true }));
      setup(pinTools(["job_arch", "job_old"]));
      await waitFor(async () => expect((await order())[0]).toBe("Tidy the brand folder, pinned, done"));
      expect(await order()).toHaveLength(3);
      await userEvent.click(screen.getByRole("button", { name: /^Archived/ }));
      fireEvent.contextMenu(await screen.findByRole("link", { name: /Old onboarding copy/ }));
      const menu = await screen.findByRole("menu", { name: "Job actions" });
      expect(within(menu).queryByRole("menuitem", { name: /^(Pin|Unpin)$/ })).toBeNull();
    });

    it("keeps pins working with My jobs only", async () => {
      const theirs = makeJob({ id: "job_theirs", title: "Check the ad budget", ownerId: "usr_priya" });
      renderPage(<SpacePanel space={marketing} />, {
        tools: tools({
          ...pinTools(["job_theirs", "job_old"]),
          "jobs.list": () => ({ next: null, items: [...JOBS, theirs] }),
        }),
        route: "/spaces/:spaceId/*",
        path: `/spaces/${marketing.id}/jobs`,
        me: { id: owner.id, role: owner.role },
        getJson: (path) => (path === "/api/sign-in/methods" ? { turnpanel: false, personal: false } : null),
      });
      await waitFor(async () => expect((await order())[0]).toBe("Check the ad budget, pinned, done"));
      await userEvent.click(await screen.findByRole("button", { name: "My jobs only" }));
      expect(await order()).toEqual([
        "Tidy the brand folder, pinned, done",
        "Pick the launch date, needs you",
        "Draft the post, running",
      ]);
    });
  });

  describe("child jobs", () => {
    const withChild = {
      "jobs.list": () => ({
        next: null,
        items: [
          ...JOBS,
          makeJob({ id: "job_fork", title: "Try a shorter draft", parentJobId: "job_old", status: "idle" }),
        ],
      }),
    };

    it("hangs a forked job under its parent behind a caret, collapsed with a count", async () => {
      setup(withChild);
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      expect(
        await within(panel).findByRole("link", { name: "Tidy the brand folder, done" }),
      ).toBeInTheDocument();
      expect(
        within(panel).queryByRole("link", { name: "Try a shorter draft, done" }),
      ).not.toBeInTheDocument();
      const caret = within(panel).getByRole("button", {
        name: /Show jobs started from Tidy the brand folder/,
      });
      expect(caret).toHaveAttribute("aria-expanded", "false");
      await userEvent.click(caret);
      expect(
        await within(panel).findByRole("link", { name: "Try a shorter draft, done" }),
      ).toBeInTheDocument();
      // The choice is remembered per person.
      expect(Object.values(window.localStorage).some((v) => v.includes('"job_old":true'))).toBe(true);
    });

    it("opens a group by itself while a job under it is running", async () => {
      setup({
        "jobs.list": () => ({
          next: null,
          items: [
            ...JOBS,
            makeJob({
              id: "job_fork",
              title: "Try a shorter draft",
              parentJobId: "job_old",
              status: "running",
            }),
          ],
        }),
      });
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      expect(
        await within(panel).findByRole("link", { name: "Try a shorter draft, running" }),
      ).toBeInTheDocument();
    });
  });

  it.each(["local", "super"] as const)("omits Desktop from the %s grid and editor", async (kind) => {
    renderPage(<SpacePanel space={{ ...marketing, kind }} />, {
      route: "/spaces/:spaceId/*",
      path: `/spaces/${marketing.id}/jobs`,
      tools: tools(),
    });
    await screen.findByRole("link", { name: "Files" });
    expect(screen.queryByRole("link", { name: "Desktop" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit apps" }));
    expect(await screen.findByRole("button", { name: "Files" })).toBeInTheDocument();
    expect(screen.queryByText("Desktop")).toBeNull();
  });

  it("saves shortcut edits for the space and lets you restore hidden apps and default pages", async () => {
    setup();
    await screen.findByRole("link", { name: "Budget tracker" });
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    click("Edit apps");
    click("Desktop");
    click("Move earlier");
    click("Hide Files");
    expect(screen.getByRole("button", { name: "Desktop" })).toHaveAttribute("aria-pressed", "true");
    click("Hide Budget tracker");
    click("Done");
    cleanup();
    setup();
    const grid = within(await screen.findByRole("navigation", { name: "Space pages" }));
    expect(grid.getAllByRole("link")[0]).toHaveAccessibleName("Desktop");
    expect(grid.queryByRole("link", { name: "Files" })).toBeNull();
    expect(grid.queryByRole("link", { name: "Budget tracker" })).toBeNull();
    click("Edit apps");
    await screen.findByRole("button", { name: "Add Budget tracker" });
    click("Add Budget tracker");
    click("Add Files");
    click("Done");
    expect(grid.getByRole("link", { name: "Budget tracker" })).toBeInTheDocument();
    expect(grid.getByRole("link", { name: "Files" })).toBeInTheDocument();
    click("Edit apps");
    click("Reset");
    click("Cancel");
    expect(grid.getAllByRole("link")[0]).toHaveAccessibleName("Desktop");
  });

  it("combines built-in pages and installed apps in the same grid below the space name", async () => {
    setup();
    const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
    const bar = within(panel).getByRole("navigation", { name: "Space pages" });
    await within(bar).findByRole("link", { name: "Budget tracker" });
    const links = within(bar).getAllByRole("link");
    expect(links.map((l) => l.getAttribute("aria-label"))).toEqual([
      "Inbox",
      "Desktop",
      "Files",
      "Terminal",
      "Memory",
      "Skills",
      "Automations",
      "Settings",
      "Budget tracker",
    ]);
    expect(links[0]).toHaveAttribute("href", `/spaces/${marketing.id}/inbox`);
    expect(links[0]?.querySelector("svg")?.getAttribute("class")).not.toContain("drop-shadow");
    expect(links[1]).toHaveAttribute("href", `/spaces/${marketing.id}/desktop`);
    expect(links[2]).toHaveAttribute("href", `/spaces/${marketing.id}/files`);
    // Under the header, inside the Apps section.
    const header = panel.querySelector("[data-space-header]") as Node;
    const sections = panel.querySelector("[data-sidebar-sections]") as Node;
    expect(header.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sections).toContainElement(bar);
  });

  it.each([0, 1])(
    "lights up the space Inbox without a badge for unread notifications (%i urgent)",
    async (urgent) => {
      setup({
        "notifications.counts": () => ({
          unread: 9,
          urgent: 2,
          spaces: { [marketing.id]: { unread: 3, urgent }, [fieldNotes.id]: { unread: 6, urgent: 1 } },
        }),
      });
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      const bar = within(panel).getByRole("navigation", { name: "Space pages" });
      const inbox = await within(bar).findByRole("link", {
        name: urgent ? "Inbox, 3 unread, 1 urgent" : "Inbox, 3 unread",
      });
      expect(inbox.querySelector("[data-inbox-badge]")).toBeNull();
      expect(inbox.querySelector("svg")?.getAttribute("class")).toContain("drop-shadow");
      expect(
        within(bar).getByRole("link", { name: "Desktop" }).querySelector("svg")?.getAttribute("class"),
      ).not.toContain("drop-shadow");
    },
  );

  it("keeps the name and organization above the shortcut grid", async () => {
    renderPage(<SpacePanel space={marketing} />, {
      tools: tools(),
      getJson: () => ({ turnpanel: false, organization: "Northwind Studio", logoUrl: null }),
      route: "/spaces/:spaceId/*",
      path: `/spaces/${marketing.id}/jobs`,
      me: { id: owner.id, role: owner.role },
    });
    const org = (await screen.findByText("Northwind Studio")).closest("[data-space-organization]");
    // Two layers: the header's card holds the organization and, inside, the card with the name.
    const header = document.querySelector("[data-space-header]") as HTMLElement;
    const card = document.querySelector("[data-space-card]") as HTMLElement;
    expect(header).toContainElement(org as HTMLElement);
    expect(header).toContainElement(card);
    expect(card).toContainElement(document.querySelector("[data-space-current-name]") as HTMLElement);
    expect(card).not.toContainElement(screen.getByRole("navigation", { name: "Space pages" }));
    expect(card).not.toContainElement(org as HTMLElement);
  });

  it("tints the page that is open in the row of icons", async () => {
    renderPage(<SpacePanel space={marketing} />, {
      tools: tools(),
      route: "/spaces/:spaceId/*",
      path: `/spaces/${marketing.id}/desktop`,
    });
    const bar = await screen.findByRole("navigation", { name: "Space pages" });
    const open = within(bar).getByRole("link", { name: "Desktop" });
    const other = within(bar).getByRole("link", { name: "Files" });
    expect(open).toHaveAttribute("aria-current", "page");
    expect(other).not.toHaveAttribute("aria-current");
    // Real class names reach the element (a className function would arrive through the tooltip as its source).
    expect(open).toHaveClass("flex", "items-center", "justify-center", "bg-well", "text-ink");
    expect(other).toHaveClass("flex", "items-center", "justify-center", "text-ink-muted");
    expect(other).not.toHaveClass("bg-well");
  });

  it("gives a viewer no Terminal row, and members an Open terminal in the space's menu", async () => {
    const watching = makeSpace({ id: "spc_watch", name: "Watching", role: "viewer" });
    renderPage(<SpacePanel space={watching} />, {
      tools: tools({ "spaces.list": () => ({ items: [watching, marketing] }) }),
      route: "/spaces/:spaceId/*",
      path: "/spaces/spc_watch/jobs",
      me: { id: "usr_viewer", role: "member" },
    });
    const panel = await screen.findByRole("navigation", { name: "Watching panel" });
    expect(await within(panel).findByRole("link", { name: "Files" })).toBeInTheDocument();
    expect(within(panel).queryByRole("link", { name: "Terminal" })).not.toBeInTheDocument();
  });

  describe("a job's menu", () => {
    async function openMenu(title: RegExp) {
      const link = await screen.findByRole("link", { name: title });
      fireEvent.contextMenu(link);
      return screen.findByRole("menu", { name: "Job actions" });
    }

    it("archives with jobs.archive", async () => {
      const { callTool } = setup();
      const menu = await openMenu(/Tidy the brand folder/);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "jobs.archive",
          { jobId: "job_old", restore: false },
          expect.objectContaining({ space: marketing.id }),
        ),
      );
    });

    it("restores an archived job with jobs.archive and restore true", async () => {
      window.localStorage.setItem(
        KEY,
        JSON.stringify({ open: "archived", appsOpen: true, showArchived: true }),
      );
      const { callTool } = setup();
      const menu = await openMenu(/Old onboarding copy/);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Restore" }));
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "jobs.archive",
          { jobId: "job_arch", restore: true },
          expect.anything(),
        ),
      );
    });

    it("renames inline with jobs.rename, on Enter", async () => {
      const { callTool } = setup();
      const menu = await openMenu(/Tidy the brand folder/);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Rename" }));
      const input = await screen.findByRole("textbox", { name: "Job name" });
      await userEvent.clear(input);
      await userEvent.type(input, "Tidy the brand assets{Enter}");
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "jobs.rename",
          { jobId: "job_old", title: "Tidy the brand assets" },
          expect.anything(),
        ),
      );
    });

    it("leaves a rename alone on Escape", async () => {
      const { callTool } = setup();
      const menu = await openMenu(/Tidy the brand folder/);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Rename" }));
      const input = await screen.findByRole("textbox", { name: "Job name" });
      await userEvent.type(input, " more{Escape}");
      expect(callTool).not.toHaveBeenCalledWith("jobs.rename", expect.anything(), expect.anything());
    });

    it("asks before deleting, then calls jobs.delete", async () => {
      const { callTool } = setup();
      const menu = await openMenu(/Tidy the brand folder/);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Delete" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(callTool).not.toHaveBeenCalledWith("jobs.delete", expect.anything(), expect.anything());
      await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith("jobs.delete", { jobId: "job_old" }, expect.anything()),
      );
    });

    it("cancels a delete", async () => {
      const { callTool } = setup();
      const menu = await openMenu(/Tidy the brand folder/);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Delete" }));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }),
      );
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(callTool).not.toHaveBeenCalledWith("jobs.delete", expect.anything(), expect.anything());
    });

    it("compacts with jobs.compact where the harness can, and disables it while the job is busy", async () => {
      const { callTool } = setup();
      let menu = await openMenu(/Tidy the brand folder/);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Compact now" }));
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith("jobs.compact", { jobId: "job_old" }, expect.anything()),
      );
      menu = await openMenu(/Draft the post/);
      expect(within(menu).getByRole("menuitem", { name: "Compact now" })).toBeDisabled();
    });

    it("leaves Compact out when the harness has no compaction", async () => {
      setup({
        "harnesses.list": () => ({ items: [{ id: "pi", label: "Pi", capabilities: { compaction: false } }] }),
      });
      const menu = await openMenu(/Tidy the brand folder/);
      expect(within(menu).queryByRole("menuitem", { name: "Compact now" })).not.toBeInTheDocument();
    });

    it("copies the job id", async () => {
      const writeText = vi.fn(async () => {});
      Object.assign(navigator, { clipboard: { writeText } });
      setup();
      const menu = await openMenu(/Tidy the brand folder/);
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Copy job ID" }));
      expect(writeText).toHaveBeenCalledWith("job_old");
      expect(await screen.findByText("Job ID copied")).toBeInTheDocument();
    });

    it("opens the job first when right-clicked, as v1 did", async () => {
      const { router } = setup();
      await openMenu(/Tidy the brand folder/);
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/job_old`),
      );
    });

    it("offers no archive, rename or delete to someone who can't use those tools", async () => {
      setup({}, `/spaces/${marketing.id}/jobs`, { ...owner, role: "member" });
      const link = await screen.findByRole("link", { name: /Tidy the brand folder/ });
      fireEvent.contextMenu(link);
      const menu = await screen.findByRole("menu", { name: "Job actions" });
      expect(within(menu).queryByRole("menuitem", { name: "Delete" })).not.toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: "Open job" })).toBeInTheDocument();
    });
  });

  it("archives from the hover button too", async () => {
    const { callTool } = setup();
    const row = (await screen.findByRole("link", { name: /Tidy the brand folder/ })).closest(
      "[data-job-row]",
    );
    expect(row).not.toBeNull();
    await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Archive this job" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "jobs.archive",
        { jobId: "job_old", restore: false },
        expect.anything(),
      ),
    );
  });

  describe("the space selector", () => {
    // A Tab press moves focus: the key comes first, so the browser (and jsdom) count the focus as the keyboard's.
    const tabTo = (el: HTMLElement) => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab" });
      el.focus();
    };

    it("opens on a click, turns the name into a search box and filters the spaces", async () => {
      setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.click(
        within(panel).getByRole("button", { name: /Switch space, current space: Marketing/ }),
      );
      const search = await within(panel).findByRole("searchbox", { name: /Search spaces/ });
      await userEvent.type(search, "field");
      const list = within(panel).getByRole("list", { name: "Spaces" });
      expect(within(list).getByRole("button", { name: "Open Field notes" })).toBeInTheDocument();
      expect(within(list).queryByRole("button", { name: "Open Marketing" })).not.toBeInTheDocument();
    });

    it("switches space on a click in the list", async () => {
      const { router } = setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.click(within(panel).getByRole("button", { name: /Switch space/ }));
      await userEvent.click(
        within(panel).getAllByRole("button", { name: "Open Field notes" })[0] as HTMLElement,
      );
      // The space's own address; its index picks the Home app or Jobs (apps/home.test.tsx).
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}`);
    });

    it("renames a space inline with spaces.update on that space", async () => {
      const { callTool } = setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.click(within(panel).getByRole("button", { name: /Switch space/ }));
      const row = within(panel)
        .getByRole("list", { name: "Spaces" })
        .querySelector(`[data-space-drop-id="${fieldNotes.id}"]`);
      fireEvent.contextMenu(within(row as HTMLElement).getByRole("button", { name: "Open Field notes" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const input = await screen.findByRole("textbox", { name: "Space name" });
      await userEvent.clear(input);
      await userEvent.type(input, "Research{Enter}");
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "spaces.update",
          { name: "Research" },
          expect.objectContaining({ space: fieldNotes.id }),
        ),
      );
    });

    it("saves a keyboard reorder through rail.layout.set", async () => {
      const { callTool } = setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.click(within(panel).getByRole("button", { name: /Switch space/ }));
      const handle = within(panel).getByRole("button", { name: /^Reorder Marketing/ });
      handle.focus();
      await userEvent.keyboard("{ArrowDown}");
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "rail.layout.set",
          { order: [fieldNotes.id, marketing.id], more: [] },
          expect.anything(),
        ),
      );
    });

    it("previews the list with New space when the mouse is over the name, and hides it when the mouse leaves", async () => {
      const { router } = setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      const name = within(panel).getByRole("button", { name: /Switch space, current space: Marketing/ });
      const list = document.getElementById(name.getAttribute("aria-controls") as string) as HTMLElement;
      expect(list).toHaveClass("hidden");
      fireEvent.pointerEnter(name.closest(".group\\/space-header") as HTMLElement, { pointerType: "mouse" });
      await waitFor(() => expect(list).not.toHaveClass("hidden"));
      // The picker stays ahead of the shortcuts in the tab order.
      const header = panel.querySelector("[data-space-header]") as HTMLElement;
      const grid = within(panel).getByRole("navigation", { name: "Space pages" });
      expect(header).toContainElement(list);
      expect(list.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const newSpace = within(list).getByRole("button", { name: "New space" });
      expect(newSpace).toBeInTheDocument();
      fireEvent.pointerLeave(panel.querySelector("[data-space-selector]") as HTMLElement, {
        pointerType: "mouse",
      });
      await waitFor(() => expect(list).toHaveClass("hidden"));
      fireEvent.pointerEnter(name.closest(".group\\/space-header") as HTMLElement, { pointerType: "mouse" });
      await waitFor(() => expect(list).not.toHaveClass("hidden"));
      await userEvent.click(newSpace);
      expect(router.state.location.pathname).toBe("/setup/first-space");
    });

    it("previews the list on keyboard focus, with New space the last stop in it", async () => {
      setup({ "space.status": () => ({ status: "none" }) });
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      const name = within(panel).getByRole("button", { name: /Switch space, current space: Marketing/ });
      const list = document.getElementById(name.getAttribute("aria-controls") as string) as HTMLElement;
      tabTo(name);
      await waitFor(() => expect(list).not.toHaveClass("hidden"));
      expect(name).toHaveAttribute("aria-expanded", "true");
      // Still the name, not the search box: only an activation turns it into one.
      expect(within(panel).queryByRole("searchbox")).not.toBeInTheDocument();
      const stops = Array.from(
        panel.querySelectorAll<HTMLElement>(
          "[data-space-selector] button:not([disabled]), [data-space-selector] a",
        ),
      );
      const after = stops
        .slice(stops.indexOf(name) + 1)
        .filter((el) => !el.closest("[data-space-header-actions]"));
      const inList = after.filter((el) => list.contains(el));
      expect(inList.at(-1)).toHaveAccessibleName("New space");
      expect(inList.at(-1)?.compareDocumentPosition(within(list).getByRole("list", { name: "Spaces" }))).toBe(
        Node.DOCUMENT_POSITION_PRECEDING,
      );
      await userEvent.keyboard("{Enter}");
      expect(await within(panel).findByRole("searchbox", { name: /Search spaces/ })).toHaveFocus();
      expect(list).not.toHaveClass("hidden");
    });

    it("closes the preview when focus moves on to the grid it covers", async () => {
      setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      const name = within(panel).getByRole("button", { name: /Switch space, current space: Marketing/ });
      const list = document.getElementById(name.getAttribute("aria-controls") as string) as HTMLElement;
      tabTo(name);
      await waitFor(() => expect(list).not.toHaveClass("hidden"));
      within(panel).getByRole("link", { name: "Files" }).focus();
      await waitFor(() => expect(list).toHaveClass("hidden"));
    });

    it("doesn't reopen the preview when Escape hands focus back to the name", async () => {
      setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.click(within(panel).getByRole("button", { name: /Switch space/ }));
      await within(panel).findByRole("searchbox", { name: /Search spaces/ });
      await userEvent.keyboard("{Escape}");
      const name = await within(panel).findByRole("button", { name: /Switch space/ });
      await waitFor(() => expect(name).toHaveFocus());
      expect(name).toHaveAttribute("aria-expanded", "false");
    });

    it("offers New space on a tap, where there is no hover", async () => {
      const { router } = setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      const name = within(panel).getByRole("button", { name: /Switch space/ });
      fireEvent.pointerDown(name, { pointerType: "touch" });
      fireEvent.click(name, { detail: 1 });
      const list = within(panel).getByRole("list", { name: "Spaces" }).parentElement as HTMLElement;
      expect(list).not.toHaveClass("hidden");
      await userEvent.click(within(list).getByRole("button", { name: "New space" }));
      expect(router.state.location.pathname).toBe("/setup/first-space");
    });

    it("offers New space only to someone who can create spaces", async () => {
      setup({}, `/spaces/${marketing.id}/jobs`, { ...owner, role: "member" });
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      expect(within(panel).queryByRole("button", { name: "New space" })).not.toBeInTheDocument();
    });
  });

  describe("the organization's name in the header", () => {
    const withOrganization = (organization: string | null, logoUrl: string | null = null) =>
      renderPage(<SpacePanel space={marketing} />, {
        tools: tools(),
        getJson: () => ({ turnpanel: false, organization, logoUrl }),
        route: "/spaces/:spaceId/*",
        path: `/spaces/${marketing.id}/jobs`,
        me: { id: owner.id, role: owner.role },
      });

    it("shows it as a small muted line above the space's name", async () => {
      withOrganization("Northwind Studio");
      const text = await screen.findByText("Northwind Studio");
      const org = text.closest("[data-space-organization]") as HTMLElement;
      const name = document.querySelector("[data-space-current-name]");
      expect(org).toHaveClass("text-micro", "text-ink-subtle");
      expect(org.querySelector("[data-organization-logo]")).toBeNull();
      expect(name).toHaveTextContent("Marketing");
      // The organization has its own row above the name's, inside the header.
      const header = document.querySelector("[data-space-header]");
      expect(org.parentElement).toBe(header);
      expect(org.compareDocumentPosition(name as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("draws the logo small and rounded before the name when the organization has one", async () => {
      withOrganization("Northwind Studio", "/api/sign-in/logo?v=7");
      const text = await screen.findByText("Northwind Studio");
      const logo = text.closest("[data-space-organization]")?.querySelector("img");
      expect(logo).toHaveAttribute("src", "/api/sign-in/logo?v=7");
      expect(logo).toHaveAttribute("data-organization-logo");
      expect(logo?.nextElementSibling).toBe(text);
    });

    it("falls back to the name alone when the logo fails to load", async () => {
      withOrganization("Northwind Studio", "/api/sign-in/logo?v=7");
      const text = await screen.findByText("Northwind Studio");
      const logo = text.closest("[data-space-organization]")?.querySelector("img") as HTMLElement;
      fireEvent.error(logo);
      await waitFor(() => expect(document.querySelector("[data-organization-logo]")).toBeNull());
      expect(text).toBeInTheDocument();
    });

    const organizationAs = (role: "owner" | "admin" | "member", onNavigate = vi.fn()) => ({
      onNavigate,
      ...renderPage(<SpacePanel space={marketing} onNavigate={onNavigate} />, {
        tools: tools(),
        getJson: () => ({ turnpanel: false, organization: "Northwind Studio", logoUrl: null }),
        route: "/spaces/:spaceId/*",
        path: `/spaces/${marketing.id}/jobs`,
        me: { id: owner.id, role },
      }),
    });

    it("opens the organization's settings on a click, closing the phone drawer", async () => {
      const { router, onNavigate } = organizationAs("owner");
      const link = await screen.findByRole("link", { name: "Northwind Studio settings" });
      expect(link).toHaveAttribute("href", "/settings/organization");
      expect(link).toHaveClass("cursor-pointer", "hover:bg-wash", "focus-visible:ring-2");
      await userEvent.click(link);
      expect(router.state.location.pathname).toBe("/settings/organization");
      expect(onNavigate).toHaveBeenCalled();
    });

    it("opens them from the keyboard too", async () => {
      const { router } = organizationAs("admin");
      const link = await screen.findByRole("link", { name: "Northwind Studio settings" });
      link.focus();
      await userEvent.keyboard("{Enter}");
      expect(router.state.location.pathname).toBe("/settings/organization");
    });

    it("keeps the space's name as the space switcher", async () => {
      const { router } = organizationAs("owner");
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      await screen.findByRole("link", { name: "Northwind Studio settings" });
      await userEvent.click(
        within(panel).getByRole("button", { name: /Switch space, current space: Marketing/ }),
      );
      expect(await within(panel).findByRole("searchbox", { name: /Search spaces/ })).toBeInTheDocument();
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`);
    });

    it("leaves it as plain text for a member, whose Settings has no Organization page", async () => {
      organizationAs("member");
      const text = await screen.findByText("Northwind Studio");
      expect(text.closest("[data-space-organization]")).not.toBeNull();
      expect(screen.queryByRole("link", { name: /Northwind Studio/ })).toBeNull();
    });
  });

  describe("an app's menu", () => {
    it("shows a square app shortcut with only its icon and label", async () => {
      setup();
      const link = await screen.findByRole("link", { name: "Budget tracker" });
      expect(link).toHaveClass("aspect-square");
      expect(within(link).queryByText("Spend per campaign")).toBeNull();
    });

    it("adds an app to the right sidebar and takes it off again, per space", async () => {
      setup();
      const key = `turnpanel.ui.${owner.id}.sidebarApps.${marketing.id}`;
      fireEvent.contextMenu(await screen.findByRole("link", { name: "Budget tracker" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Show in right sidebar" }));
      expect(JSON.parse(localStorage.getItem(key) ?? "[]")).toEqual(["app_budget"]);

      fireEvent.contextMenu(screen.getByRole("link", { name: "Budget tracker" }));
      expect(screen.queryByRole("menuitem", { name: "Show in right sidebar" })).toBeNull();
      await userEvent.click(await screen.findByRole("menuitem", { name: "Remove from right sidebar" }));
      expect(JSON.parse(localStorage.getItem(key) ?? "[]")).toEqual([]);
    });

    it("uninstalls with apps.uninstall after a confirmation", async () => {
      const { callTool } = setup();
      const link = await screen.findByRole("link", { name: "Budget tracker" });
      fireEvent.contextMenu(link);
      await userEvent.click(await screen.findByRole("menuitem", { name: "Uninstall" }));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Uninstall" }),
      );
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "apps.uninstall",
          { appId: "app_budget", removeFiles: false },
          expect.objectContaining({ space: marketing.id }),
        ),
      );
    });

    it("deletes the app's files too when that is ticked in the confirmation", async () => {
      const { callTool } = setup();
      fireEvent.contextMenu(await screen.findByRole("link", { name: "Budget tracker" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Uninstall" }));
      const dialog = within(await screen.findByRole("alertdialog"));
      await userEvent.click(dialog.getByRole("checkbox", { name: /Also delete its files/ }));
      await userEvent.click(dialog.getByRole("button", { name: "Uninstall and delete" }));
      await waitFor(() =>
        expect(callTool).toHaveBeenCalledWith(
          "apps.uninstall",
          { appId: "app_budget", removeFiles: true },
          expect.objectContaining({ space: marketing.id }),
        ),
      );
    });

    it("opens All jobs from the Jobs header, beside its other buttons", async () => {
      const { router } = setup();
      await userEvent.click(await screen.findByRole("link", { name: "All jobs" }));
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/all`);
    });

    it("links to the Apps page from the section's header", async () => {
      const { router } = setup();
      await userEvent.click(await screen.findByRole("link", { name: "All apps" }));
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/apps`);
    });

    it("opens the app from its menu", async () => {
      const { router } = setup();
      fireEvent.contextMenu(await screen.findByRole("link", { name: "Budget tracker" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Open" }));
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/apps/app_budget`);
    });
  });

  it("names a space that is only a fictional extra, without crashing on a spaces.list that lags", async () => {
    const lonely = makeSpace({ id: "spc_lonely", name: "Lonely" });
    renderPage(<SpacePanel space={lonely} />, {
      tools: tools({ "spaces.list": () => new Promise(() => {}) }),
      route: "/spaces/:spaceId/*",
      path: `/spaces/${lonely.id}/jobs`,
    });
    expect(await screen.findByRole("navigation", { name: "Lonely panel" })).toBeInTheDocument();
  });
});
