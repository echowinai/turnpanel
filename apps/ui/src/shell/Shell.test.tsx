import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Space } from "@turnpanel/api";
import { ApiError } from "@turnpanel/api";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import type { Me } from "../auth/session";
import { TipProvider } from "../design/tip";
import { clearToasts, Toaster } from "../design/toast";
import { MotionProvider } from "../motion";
import { routes } from "../routes";
import { drawerControl, useDrawer } from "../terminal/tabs";
import { fieldNotes, makeJob, marketing, owner, superSpace } from "../testing/fixtures";

const JOBS: Record<string, ReturnType<typeof makeJob>[]> = {
  [marketing.id]: [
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
      updatedAt: "2026-10-21T09:00:00.000Z",
    }),
  ],
  [fieldNotes.id]: [
    makeJob({
      id: "job_field",
      spaceId: fieldNotes.id,
      title: "Transcribe the interviews",
      updatedAt: "2026-10-22T09:00:00.000Z",
    }),
  ],
};

/** A window wide enough for both columns, or narrow enough that each is a drawer (the frame's queries are max-width). */
function wide(isWide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width") ? !isWide : isWide,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

function setup(
  path = `/spaces/${marketing.id}/jobs`,
  spaces: Space[] = [marketing, fieldNotes],
  methods?: Record<string, unknown>,
  role: Me["role"] = owner.role,
  sessionCheck?: () => void,
) {
  const person = { ...owner, role, shortId: "sam", createdAt: "2026-10-01T09:00:00.000Z", removedAt: null };
  let history: object[] = [];
  const client = {
    postJson: vi.fn(async () => ({})),
    getJson: vi.fn(async (path: string) => {
      if (path === "/api/sign-in/methods" && methods) return methods;
      throw new ApiError("unavailable", "no list");
    }),
    callTool: vi.fn(async (name: string, _input: unknown, ctx: { space?: string } = {}) => {
      if (name === "preferences.get")
        return { walkthroughVersion: 999, expandEdits: false, prefillSuggestions: true };
      if (name === "search.history.get") return { items: history };
      if (name === "search.history.record") {
        history = [
          ...history,
          ...(_input as { items: object[] }).items.map((item) => ({ ...item, at: Date.now() })),
        ];
        return {};
      }
      if (name === "search.history.clear") {
        history = [];
        return {};
      }
      if (name === "jobs.pins") return { jobIds: [] };
      if (name === "terminal.list") return { items: [] };
      if (name === "files.read")
        return { path: "/work/launch-notes.md", encoding: "utf8", content: "Draft", size: 5, more: false };
      if (name === "files.list")
        return {
          path: "/work",
          entries: [
            { name: "launch-notes.md", path: "/work/launch-notes.md", kind: "file", size: 5, modifiedAt: "" },
          ],
        };
      if (name === "people.me") {
        sessionCheck?.();
        return { person, caller: "session" };
      }
      if (name === "spaces.list") return { items: spaces };
      if (name === "jobs.list") return { next: null, items: JOBS[ctx.space ?? ""] ?? [] };
      if (name === "jobs.recent")
        return {
          next: null,
          items: Object.values(JOBS)
            .flat()
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        };
      if (name === "jobs.search") {
        const query = (_input as { query: string }).query;
        const job = JOBS[fieldNotes.id]?.[0];
        return {
          next: null,
          items:
            query.includes("deadline") && job
              ? [
                  {
                    job,
                    spaceId: fieldNotes.id,
                    snippet: "the deadline moved to Friday",
                    matchedIn: "message",
                    rank: 1,
                  },
                ]
              : [],
        };
      }
      if (name === "apps.list")
        return {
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
        };
      if (name === "skills.find")
        return {
          items: [
            { name: "brand-voice", description: "Our tone", path: "skills/brand-voice", thirdParty: false },
          ],
        };
      if (name === "memory.search")
        return {
          items: [
            {
              name: "launch-checklist",
              description: "Before launch",
              kind: "reference",
              pinned: false,
              path: "m/launch.md",
            },
          ],
        };
      throw new ApiError("not_found", `unexpected tool ${name}`);
    }),
  } as unknown as ApiClient;
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const queryClient = createQueryClient(() => {});
  queryClient.setDefaultOptions({ queries: { retry: false } });
  render(
    <MotionProvider>
      <ApiProvider client={client}>
        <QueryClientProvider client={queryClient}>
          <TipProvider>
            <RouterProvider router={router} />
          </TipProvider>
        </QueryClientProvider>
      </ApiProvider>
    </MotionProvider>,
  );
  return { client, router };
}

/** The quick terminal's open state, read the way a component would. */
function drawerState() {
  let state = { open: false, height: 0 };
  function Probe() {
    state = useDrawer();
    return null;
  }
  const view = render(<Probe />);
  view.unmount();
  return state;
}

const ctrl = (k: string) => userEvent.keyboard(`{Control>}${k === "[" ? "[[" : k}{/Control}`);

describe("the frame", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    window.localStorage.clear();
    // The setup tour opens for anyone who hasn't seen it; these tests are about the frame.
    wide(true);
    drawerControl.reset();
  });

  it("waits through a dev proxy failure and opens the original route without signing in again", async () => {
    const path = `/spaces/${marketing.id}/jobs`;
    const check = vi.fn().mockImplementationOnce(() => {
      throw new ApiError("internal", "Proxy error");
    });
    const { router, client } = setup(path, undefined, undefined, owner.role, check);
    expect(await screen.findByText("Reconnecting to TurnPanel")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(path);
    await screen.findByRole("navigation", { name: "Marketing panel" }, { timeout: 5000 });
    expect(router.state.location.pathname).toBe(path);
    expect(check).toHaveBeenCalledTimes(2);
    expect(client.postJson).not.toHaveBeenCalled();
  });

  describe("the space panel", () => {
    it("lists the space's apps directly, and opening one goes to it", async () => {
      const { router } = setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.click(await within(panel).findByRole("link", { name: "Budget tracker" }));
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/apps/app_budget`);
    });

    it("lists jobs with the ones that need you or are running first", async () => {
      setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      const rows = await within(panel).findAllByRole("link", { name: /, (needs you|running|done)$/ });
      expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
        "Pick the launch date, needs you",
        "Draft the post, running",
        "Tidy the brand folder, done",
      ]);
    });

    it("folds a section, and remembers that after a reload", async () => {
      setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      expect(await within(panel).findByRole("link", { name: "Budget tracker" })).toBeInTheDocument();
      await userEvent.click(within(panel).getByTitle("Collapse Apps"));
      // The body folds shut on a spring, so it leaves the page when the motion has run.
      await waitFor(() =>
        expect(within(panel).queryByRole("link", { name: "Budget tracker" })).not.toBeInTheDocument(),
      );
      expect(Object.values(window.localStorage).some((v) => v.includes('"appsOpen":false'))).toBe(true);
    });

    it("starts folded where the person folded it last time", async () => {
      window.localStorage.setItem(
        `turnpanel.ui.${owner.id}.panelSections.v2`,
        JSON.stringify({ open: null, appsOpen: false, showArchived: false }),
      );
      setup();
      const panel = await screen.findByRole("navigation", { name: "Marketing panel" });
      expect(within(panel).queryByRole("link", { name: "Skills" })).not.toBeInTheDocument();
      expect(within(panel).getByTitle("Expand Jobs")).toBeInTheDocument();
      expect(within(panel).queryByRole("link", { name: "Budget tracker" })).not.toBeInTheDocument();
      await userEvent.setup().click(within(panel).getByTitle("Expand Apps"));
      expect(await within(panel).findByRole("link", { name: "Skills" })).toBeInTheDocument();
    });

    it("hides and shows the whole panel with Ctrl+B, remembered", async () => {
      setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("b");
      // The column springs shut, so it leaves the page when the motion has run.
      await waitFor(() =>
        expect(screen.queryByRole("navigation", { name: "Marketing panel" })).not.toBeInTheDocument(),
      );
      expect(window.localStorage.getItem(`turnpanel.ui.${owner.id}.panelOpen`)).toBe("false");
      await ctrl("b");
      expect(await screen.findByRole("navigation", { name: "Marketing panel" })).toBeInTheDocument();
    });

    it("on a tablet-width window, docks navigation beside Settings", async () => {
      // About 875px wide: the same docked mode as every viewport from 768px.
      window.matchMedia = ((query: string) => ({
        matches: ["(max-width: 960px)", "(max-width: 1023.98px)"].includes(query),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia;
      const { router } = setup(`/spaces/${marketing.id}/settings`);
      await screen.findByRole("navigation", { name: "Settings sections" });
      expect(screen.getByRole("navigation", { name: "Marketing panel" })).toBeInTheDocument();
      const [panel] = await screen.findAllByRole("navigation", { name: "Marketing panel" });
      if (!panel) throw new Error("no panel");
      await userEvent.click(await within(panel).findByRole("link", { name: "Draft the post, running" }));
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/job_run`);
    });

    it("leaves the title bar's menu out where the panel is a column of its own", async () => {
      setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      expect(screen.queryByRole("button", { name: "Open navigation" })).not.toBeInTheDocument();
    });
  });

  describe("mobile navigation outside a space", () => {
    it.each([
      [fieldNotes.id, fieldNotes.name],
      [null, "Marketing"],
      ["spc_deleted", "Marketing"],
    ])("chooses an accessible space with last space %s", async (lastId, name) => {
      wide(false);
      if (lastId) window.localStorage.setItem(`turnpanel.ui.${owner.id}.lastSpace`, JSON.stringify(lastId));
      const { router } = setup("/settings");
      await userEvent.click(await screen.findByRole("button", { name: "Open navigation" }));
      const panel = await within(
        document.getElementById("mobile-nav-drawer-panel") as HTMLElement,
      ).findByRole("navigation", { name: `${name} panel` });
      expect(router.state.location.pathname).toBe("/settings");
      await userEvent.click(await within(panel).findByRole("link", { name: "Budget tracker" }));
      const space = lastId === fieldNotes.id ? fieldNotes : marketing;
      expect(router.state.location.pathname).toBe(`/spaces/${space.id}/apps/app_budget`);
    });

    it("remembers a visited space and keeps Settings open until a job is chosen", async () => {
      wide(false);
      const { router } = setup(`/spaces/${marketing.id}/jobs`);
      await screen.findByRole("button", { name: "Open navigation" });
      await router.navigate("/settings");
      await screen.findByRole("navigation", { name: "Settings sections" });
      await userEvent.click(screen.getByRole("button", { name: "Open navigation" }));
      const activePanel = () =>
        within(document.getElementById("mobile-nav-drawer-panel") as HTMLElement).findByRole("navigation", {
          name: "Marketing panel",
        });
      await activePanel();
      expect(router.state.location.pathname).toBe("/settings");
      await userEvent.click(screen.getByRole("button", { name: "Close navigation" }));
      expect(router.state.location.pathname).toBe("/settings");
      await userEvent.click(screen.getByRole("button", { name: "Open navigation" }));
      // Closing can unmount the drawer. Find the panel again after opening it.
      const panel = await activePanel();
      await userEvent.click(await within(panel).findByRole("link", { name: "Draft the post, running" }));
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/job_run`);
    });

    it("falls back to Computer when it is the only space", async () => {
      wide(false);
      setup("/settings", [superSpace]);
      await userEvent.click(await screen.findByRole("button", { name: "Open navigation" }));
      expect(
        await within(document.getElementById("mobile-nav-drawer-panel") as HTMLElement).findByRole(
          "navigation",
          { name: `${superSpace.name} panel` },
        ),
      ).toBeInTheDocument();
    });

    it("offers Create a space when no spaces exist, without leaving Settings", async () => {
      wide(false);
      const { router } = setup("/settings", []);
      await userEvent.click(await screen.findByRole("button", { name: "Open navigation" }));
      expect(
        await within(document.getElementById("mobile-nav-drawer-panel") as HTMLElement).findByRole(
          "heading",
          {
            name: "Make your first space",
          },
        ),
      ).toBeInTheDocument();
      expect(router.state.location.pathname).toBe("/settings");
      await userEvent.click(
        within(document.getElementById("mobile-nav-drawer-panel") as HTMLElement).getByRole("button", {
          name: "Create a space",
        }),
      );
      expect(await screen.findByRole("dialog", { name: "New space" })).toBeInTheDocument();
    });

    it("keeps the panel absent outside a space on desktop", async () => {
      setup("/settings");
      await screen.findByRole("navigation", { name: "Settings sections" });
      expect(screen.queryByRole("navigation", { name: "Marketing panel" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Open navigation" })).not.toBeInTheDocument();
    });
  });

  describe("New space on the rail (ticket #161)", () => {
    it("pins the + below the scrolling list, where it opens the New space dialog", async () => {
      setup();
      const rail = await screen.findByRole("navigation", { name: "Spaces" });
      const plus = await within(rail).findByRole("button", { name: "New space" });
      expect(plus).toHaveAttribute("title", "New space");
      const list = within(rail).getByRole("region", { name: "Space list" });
      expect(list).not.toContainElement(plus);
      expect(list.compareDocumentPosition(plus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await userEvent.click(plus);
      expect(await screen.findByRole("dialog", { name: "New space" })).toBeInTheDocument();
    });

    it("on a phone, is a tap away in the navigation drawer, which closes as the dialog opens", async () => {
      wide(false);
      setup();
      await userEvent.click(await screen.findByRole("button", { name: "Open navigation" }));
      const rails = await screen.findAllByRole("navigation", { name: "Spaces" });
      const rail = rails.at(-1) as HTMLElement;
      const plus = within(rail).getByRole("button", { name: "New space" });
      await userEvent.pointer({ keys: "[TouchA]", target: plus });
      expect(await screen.findByRole("dialog", { name: "New space" })).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Open navigation", hidden: true })).toHaveAttribute(
          "aria-expanded",
          "false",
        ),
      );
    });

    it("isn't there for someone who can't create spaces", async () => {
      setup(undefined, undefined, undefined, "member");
      const rail = await screen.findByRole("navigation", { name: "Spaces" });
      await within(rail).findByRole("link", { name: /Marketing/ });
      expect(within(rail).queryByRole("button", { name: "New space" })).not.toBeInTheDocument();
    });
  });

  describe("recent jobs", () => {
    it.each([
      { open: true, page: "recents", destinationOpen: false, keepsRecent: true },
      { open: true, page: "recents", destinationOpen: true, keepsRecent: true },
      { open: false, page: "recents", destinationOpen: true, keepsRecent: false },
      { open: true, page: "widgets", destinationOpen: true, keepsRecent: false },
    ])(
      "switches spaces from $page with right sidebar open=$open and destination open=$destinationOpen",
      async ({ open, page, destinationOpen, keepsRecent }) => {
        const key = (name: string, spaceId: string) => `turnpanel.ui.${owner.id}.${name}.${spaceId}`;
        window.localStorage.setItem(key("recentsOpen", marketing.id), JSON.stringify(open));
        window.localStorage.setItem(key("sidebarPage", marketing.id), JSON.stringify(page));
        window.localStorage.setItem(key("recentsOpen", fieldNotes.id), JSON.stringify(destinationOpen));
        window.localStorage.setItem(key("sidebarPage", fieldNotes.id), JSON.stringify("widgets"));
        const destination = `/spaces/${fieldNotes.id}/jobs/all`;
        window.localStorage.setItem(
          key("lastPlace", fieldNotes.id),
          JSON.stringify({ path: destination, top: 0, atEnd: true }),
        );
        const { router } = setup();
        const rail = await screen.findByRole("navigation", { name: "Spaces" });
        await userEvent.click(within(rail).getByRole("link", { name: /Field notes/ }));

        await waitFor(() => expect(router.state.location.pathname).toBe(destination));
        expect(await screen.findByRole("navigation", { name: "Field notes panel" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Hide recent jobs" })).toHaveAttribute(
          "aria-expanded",
          "true",
        );
        expect(screen.getByRole("tab", { name: keepsRecent ? "Recent jobs" : "Widgets" })).toHaveAttribute(
          "aria-selected",
          "true",
        );
      },
    );

    it("opens the folded column on Recent and steps through its displayed jobs only in the desktop shell", async () => {
      window.localStorage.setItem(`turnpanel.ui.${owner.id}.recentsOpen`, "false");
      window.localStorage.setItem(`turnpanel.ui.${owner.id}.sidebarPage`, JSON.stringify("widgets"));
      const { router } = setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("]");
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`);
      expect(screen.getByRole("button", { name: "Open the recent jobs column" })).toBeInTheDocument();
      vi.stubGlobal("__TAURI__", {
        core: { invoke: vi.fn(() => Promise.resolve()) },
        event: { listen: vi.fn(() => Promise.resolve(() => {})) },
      });
      await ctrl("]");
      const recents = await screen.findByRole("tabpanel", { name: "Recent jobs" });
      expect(recents).not.toHaveAttribute("aria-hidden", "true");
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/job_wait`),
      );
      await ctrl("]");
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/job_run`),
      );
      await ctrl("[");
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/job_wait`),
      );
    });

    it("lists jobs from every reachable space, newest activity first", async () => {
      setup();
      const recents = await screen.findByRole("tabpanel", { name: "Recent jobs" });
      const rows = await within(recents).findAllByRole("link");
      expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
        // v1's order: jobs that need you or run first, then the rest by recent activity.
        "Pick the launch date, Needs you",
        "Draft the post, Running",
        "Transcribe the interviews",
        "Tidy the brand folder",
      ]);
    });

    it("opens a job in its own space when clicked", async () => {
      const { router, client } = setup();
      const recents = await screen.findByRole("tabpanel", { name: "Recent jobs" });
      await userEvent.click(await within(recents).findByRole("link", { name: /Transcribe the interviews/ }));
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs/job_field`);
      await waitFor(() =>
        expect(client.callTool).toHaveBeenCalledWith(
          "search.history.record",
          {
            items: [
              { type: "space", id: fieldNotes.id, spaceId: fieldNotes.id },
              { type: "job", id: "job_field", spaceId: fieldNotes.id },
            ],
          },
          expect.anything(),
        ),
      );
    });

    it("closes from the title bar and stays closed after a reload", async () => {
      setup();
      await screen.findByRole("tabpanel", { name: "Recent jobs" });
      await userEvent.click(screen.getByRole("button", { name: "Hide recent jobs" }));
      expect(screen.queryByRole("complementary", { name: "Recent jobs" })).not.toBeInTheDocument();
      expect(window.localStorage.getItem(`turnpanel.ui.${owner.id}.recentsOpen`)).toBe("false");
    });

    it("is a drawer on narrow windows, closed until asked for", async () => {
      wide(false);
      setup();
      const open = await screen.findByRole("button", { name: "Show recent jobs" });
      expect(screen.queryByRole("button", { name: "Collapse sidebar" })).not.toBeInTheDocument();
      await userEvent.click(open);
      expect(await screen.findByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
    });
  });

  describe("search (Ctrl+K or Ctrl+P)", () => {
    it("opens on the shortcut with grouped suggestions", async () => {
      setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("k");
      const box = await screen.findByRole("combobox");
      expect(box).toHaveFocus();
      await screen.findByRole("group", { name: "Recent jobs" });
      await screen.findByRole("group", { name: "Apps" });
      expect(screen.getByRole("group", { name: "Spaces" })).toBeInTheDocument();
      expect(screen.getByRole("group", { name: "Actions" })).toBeInTheDocument();
    });

    it.each(["k", "p"])("finds a job by message through Ctrl+%s", async (letter) => {
      const { router } = setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl(letter);
      await userEvent.type(await screen.findByRole("combobox"), "deadline");
      const hit = await screen.findByRole("option", { name: /Transcribe the interviews/ });
      expect(hit).toHaveTextContent("the deadline moved to Friday");
      expect(screen.getAllByRole("option", { name: /Transcribe the interviews/ })).toHaveLength(1);
      await userEvent.keyboard("{Enter}");
      await waitFor(() => expect(router.state.location.pathname).toMatch(/jobs\/job_field$/));
    });

    it("filters as you type and opens a job in another space with Enter", async () => {
      const { router } = setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("k");
      await screen.findByRole("option", { name: /Transcribe the interviews/ });
      await userEvent.type(screen.getByRole("combobox"), "interviews{Enter}");
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs/job_field`),
      );
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    });

    it("runs a navigation action from Ctrl+P", async () => {
      setup();
      await screen.findByRole("tabpanel", { name: "Recent jobs" });
      await ctrl("p");
      await userEvent.type(await screen.findByRole("combobox"), "toggle recent{Enter}");
      await waitFor(() =>
        expect(screen.queryByRole("complementary", { name: "Recent jobs" })).not.toBeInTheDocument(),
      );
    });
  });

  describe("the quick terminal", () => {
    it("is an action in the palette, with Alt+T beside it, and Ctrl+` still toggles it", async () => {
      setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("p");
      await userEvent.type(await screen.findByRole("combobox"), "open terminal");
      expect(await screen.findByRole("option", { name: /Open terminal/ })).toHaveTextContent("Alt+T");
      await userEvent.keyboard("{Enter}");
      expect(drawerState().open).toBe(true);
      await userEvent.keyboard("{Control>}`{/Control}");
      expect(drawerState().open).toBe(false);
    });
  });

  describe("go to (Alt+P)", () => {
    it("groups jobs, apps and destinations before typing", async () => {
      setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.keyboard("{Alt>}p{/Alt}");
      const box = await screen.findByRole("combobox", { name: /Go to an item or action/ });
      expect((await screen.findAllByRole("option", { name: /Budget tracker/ }))[0]).toHaveTextContent(
        "Marketing",
      );
      expect(screen.getByRole("group", { name: "Recent jobs" })).toBeInTheDocument();
      await userEvent.type(box, "field{Enter}");
    });

    it("finds jobs by title without searching messages", async () => {
      setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.keyboard("{Alt>}p{/Alt}");
      await userEvent.type(await screen.findByRole("combobox"), "interviews");
      expect(screen.getByRole("option", { name: /Transcribe the interviews/ })).toBeInTheDocument();
      expect(screen.queryByRole("group", { name: "Jobs" })).not.toBeInTheDocument();
    });

    it("records opened files from search and allows clearing the private history", async () => {
      const { client, router } = setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.keyboard("{Alt>}p{/Alt}");
      await userEvent.type(await screen.findByRole("combobox"), "launch-notes.md");
      const file = await screen.findByRole("option", { name: /launch-notes.md/ });
      expect(file).toHaveTextContent("Marketing");
      await userEvent.click(file);
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/files`);
      await waitFor(() =>
        expect(client.callTool).toHaveBeenCalledWith(
          "search.history.record",
          { items: [{ type: "file", id: "/work/launch-notes.md", spaceId: marketing.id }] },
          expect.anything(),
        ),
      );
      await router.navigate("/settings/profile");
      await userEvent.click(await screen.findByRole("button", { name: "Clear search history" }));
      await waitFor(() =>
        expect(client.callTool).toHaveBeenCalledWith("search.history.clear", {}, expect.anything()),
      );
    });

    it("goes to a space by name", async () => {
      const { router } = setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.keyboard("{Alt>}p{/Alt}");
      await userEvent.type(await screen.findByRole("combobox"), "field notes{Enter}");
      await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
    });
  });

  describe("other shortcuts", () => {
    it("numbers Computer first, then regular spaces in rail order for an admin", async () => {
      vi.stubGlobal("__TAURI__", {
        core: { invoke: vi.fn(() => Promise.resolve()) },
        event: { listen: vi.fn(() => Promise.resolve(() => {})) },
      });
      const { router } = setup(`/spaces/${marketing.id}/jobs`, [marketing, fieldNotes, superSpace]);
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("1");
      await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${superSpace.id}/jobs`));
      await ctrl("2");
      await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`));
      await ctrl("3");
      await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`));
    });

    it("opens Computer straight away on a fresh profile, with no warning dialog to answer first", async () => {
      window.localStorage.clear();
      const { router } = setup(`/spaces/${superSpace.id}`, [marketing, superSpace]);
      await screen.findByRole("navigation", { name: "Computer panel" });
      await waitFor(() => expect(router.state.location.pathname).toBe(`/spaces/${superSpace.id}/jobs`));
      expect(screen.queryByRole("dialog", { name: /Open Computer/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Not now" })).not.toBeInTheDocument();
    });

    it("switches to a space by number", async () => {
      vi.stubGlobal("__TAURI__", {
        core: { invoke: vi.fn(() => Promise.resolve()) },
        event: { listen: vi.fn(() => Promise.resolve(() => {})) },
      });
      const { router } = setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("2");
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`);
    });

    it("starts a new job in the open space", async () => {
      vi.stubGlobal("__TAURI__", {
        core: { invoke: vi.fn(() => Promise.resolve()) },
        event: { listen: vi.fn(() => Promise.resolve(() => {})) },
      });
      const { router } = setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("n");
      expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs/new`);
    });

    it("opens fuzzy search scoped to spaces with Alt+S", async () => {
      const { router } = setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.keyboard("{Alt>}s{/Alt}");
      const dialog = await screen.findByRole("dialog", { name: "Search spaces" });
      const input = within(dialog).getByRole("combobox", { name: "Search spaces" });
      await userEvent.type(input, "fld");
      const options = within(dialog).getAllByRole("option");
      expect(options).toHaveLength(1);
      expect(options[0]).toHaveTextContent(fieldNotes.name);
      await userEvent.keyboard("{Enter}");
      expect(router.state.location.pathname).toBe(`/spaces/${fieldNotes.id}/jobs`);
    });

    it("opens the shortcuts sheet with ? and closes it with Escape", async () => {
      setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await userEvent.keyboard("?");
      const sheet = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
      expect(within(sheet).getByText("Search conversations across spaces")).toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("does not treat ? as a shortcut while typing in a field", async () => {
      setup();
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await ctrl("k");
      await userEvent.type(await screen.findByRole("combobox"), "?");
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).not.toBeInTheDocument();
    });
  });

  describe("on Server", () => {
    const server = { turnpanel: false, personal: false, here: false, password: true };

    beforeEach(() => {
      document.title = "TurnPanel";
    });

    it("toggles the sidebar from the title bar after the organization name", async () => {
      setup(undefined, undefined, { ...server, organization: "Acme Studio" });
      const org = await screen.findByTitle("Acme Studio");
      const hide = await screen.findByRole("button", { name: "Hide sidebar", expanded: true });
      expect(org.nextElementSibling).toBe(hide);
      await userEvent.click(hide);
      await userEvent.click(await screen.findByRole("button", { name: "Show sidebar", expanded: false }));
      expect(await screen.findByRole("navigation", { name: "Marketing panel" })).toBeInTheDocument();
    });

    it("starts the window title with the organization, not the computer", async () => {
      setup(undefined, undefined, { ...server, organization: "Acme Studio" });
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await waitFor(() => expect(document.title).toBe("Acme Studio - Marketing - TurnPanel"));
    });

    it("leaves an unnamed organization out of the window title", async () => {
      setup(undefined, undefined, { ...server, organization: null });
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await waitFor(() => expect(document.title).toBe("Marketing - TurnPanel"));
    });

    it("waits for the organization's name before titling the window", async () => {
      let answer: (methods: Record<string, unknown>) => void = () => {};
      const methods = new Promise<Record<string, unknown>>((resolve) => {
        answer = resolve;
      });
      setup(undefined, undefined, methods as unknown as Record<string, unknown>);
      await screen.findByRole("navigation", { name: "Marketing panel" });
      expect(document.title).toBe("TurnPanel");
      answer({ ...server, organization: "Acme Studio" });
      await waitFor(() => expect(document.title).toBe("Acme Studio - Marketing - TurnPanel"));
    });

    it("keeps the organization in the window title when switching space", async () => {
      vi.stubGlobal("__TAURI__", {
        core: { invoke: vi.fn(() => Promise.resolve()) },
        event: { listen: vi.fn(() => Promise.resolve(() => {})) },
      });
      setup(undefined, undefined, { ...server, organization: "Acme Studio" });
      await screen.findByRole("navigation", { name: "Marketing panel" });
      await waitFor(() => expect(document.title).toBe("Acme Studio - Marketing - TurnPanel"));
      await ctrl("2");
      await waitFor(() => expect(document.title).toBe("Acme Studio - Field notes - TurnPanel"));
    });
  });
});

describe("signing out (ticket #213)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    wide(true);
    drawerControl.reset();
    clearToasts();
  });

  async function signOut() {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Organization menu/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
  }

  it("ends the session, forgets the person's data and replaces the page with the signed-out sign-in page", async () => {
    window.localStorage.setItem("turnpanel.drafts.composer", JSON.stringify({ v: 1, drafts: {} }));
    window.localStorage.setItem("turnpanel.alwaysAllowConfirmed", JSON.stringify(["job:job_run"]));
    window.localStorage.setItem("turnpanel.ui.theme", "dark");
    const { client, router } = setup();
    const before = router.state.historyAction;
    await signOut();
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(client.postJson).toHaveBeenCalledWith("/api/auth/sign-out", {});
    expect(router.state.location.search).toBe("?signedOut=1");
    // Replaced, so Back doesn't return to the signed-in page.
    expect(router.state.historyAction).toBe("REPLACE");
    expect(before).not.toBe("REPLACE");
    expect(window.localStorage.getItem("turnpanel.drafts.composer")).toBeNull();
    expect(window.localStorage.getItem("turnpanel.alwaysAllowConfirmed")).toBeNull();
    expect(window.localStorage.getItem("turnpanel.ui.theme")).toBe("dark");
  });

  it("tells the other tabs", async () => {
    const heard = vi.fn();
    const other = new BroadcastChannel("turnpanel.session");
    other.onmessage = (event) => heard(event.data);
    setup();
    await signOut();
    await waitFor(() => expect(heard).toHaveBeenCalledWith({ type: "signed-out" }));
    other.close();
  });

  it("stays signed in and says so when the server didn't end the session", async () => {
    const { client, router } = setup();
    vi.mocked(client.postJson).mockRejectedValueOnce(
      new ApiError("unavailable", "Can't reach TurnPanel. Check that it's running, then try again."),
    );
    render(<Toaster />);
    await signOut();
    expect(await screen.findByText("Couldn't sign you out")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/spaces/${marketing.id}/jobs`);
  });
});
