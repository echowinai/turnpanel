import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolOutput } from "../api/tools";
import { WARM_APP_LIMIT, warmApps } from "../apps/warm";
import { personKey } from "../shell/persist";
import { fieldNotes, marketing, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import {
  addAppId,
  mergePages,
  moveAppId,
  parseAppIds,
  placeAppId,
  removeAppId,
  useSidebarApps,
} from "./app-pages";
import { sidebarPages } from "./pages";
import { RecentsSidebar } from "./RecentsSidebar";

vi.mock("../apps/AppFrame", async () => {
  const { useAppVisible } = await import("../apps/warm");
  return {
    AppFrame: ({ appId, mount, spaceId }: { appId: string; mount: string; spaceId: string }) => (
      <iframe
        title={`frame ${appId}`}
        data-app={appId}
        data-mount={mount}
        data-space={spaceId}
        data-visible={String(useAppVisible())}
      />
    ),
  };
});

type AppRow = ToolOutput<"apps.list">["items"][number];
const app = (id: string, name: string, extra: Partial<AppRow> = {}): AppRow => ({
  id,
  name,
  description: "",
  version: "1.0.0",
  status: "installed",
  enabled: true,
  capabilities: [],
  views: [],
  problem: null,
  ...extra,
});
const budget = app("app_budget", "Budget", { iconUrl: "/icons/budget.svg" });
const notes = app("app_notes", "Meeting notes");
const draft = app("app_draft", "Draft app", { status: "draft" });
const off = app("app_off", "Switched off", { enabled: false });

const pinKey = (spaceId: string) => personKey(sam.id, `sidebarApps.${spaceId}`);

beforeEach(() => localStorage.clear());

describe("merging builtin and app pages", () => {
  it("puts the pinned apps after Recent jobs and Widgets, in the order added", () => {
    const pages = mergePages(marketing.id, ["app_notes", "app_budget"], [budget, notes]);
    expect(pages.map((p) => p.title)).toEqual(["Recent jobs", "Widgets", "Meeting notes", "Budget"]);
    expect(pages.map((p) => p.id)).toEqual(["recents", "widgets", "app:app_notes", "app:app_budget"]);
  });

  it("drops an app that is uninstalled, a draft, switched off or unknown, silently", () => {
    const pages = mergePages(
      marketing.id,
      ["app_gone", "app_draft", "app_off", "app_budget"],
      [budget, draft, off],
    );
    expect(pages.map((p) => p.title)).toEqual(["Recent jobs", "Widgets", "Budget"]);
  });

  it("is only the builtin pages outside a space or before the app list arrives", () => {
    expect(mergePages(undefined, ["app_budget"], [budget])).toBe(sidebarPages);
    expect(mergePages(marketing.id, ["app_budget"], undefined)).toBe(sidebarPages);
  });

  it("draws an app's tab from AppIcon, with a letter when it has no picture", () => {
    const [, , withIcon, withLetter] = mergePages(marketing.id, ["app_budget", "app_notes"], [budget, notes]);
    const icon = (page: typeof withIcon) => {
      const { container } = render(<div>{page?.icon}</div>);
      return container.querySelector("[data-app-icon]");
    };
    expect(icon(withIcon)).toHaveAttribute("data-app-icon", "image");
    expect(icon(withLetter)).toHaveAttribute("data-app-icon", "letter");
  });
});

describe("the pinned list", () => {
  it("adds once, removes and moves", () => {
    expect(addAppId(["a"], "b")).toEqual(["a", "b"]);
    expect(addAppId(["a"], "a")).toEqual(["a"]);
    expect(removeAppId(["a", "b"], "a")).toEqual(["b"]);
    expect(moveAppId(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(moveAppId(["a", "b"], "a", -1)).toEqual(["a", "b"]);
    expect(moveAppId(["a", "b"], "b", 1)).toEqual(["a", "b"]);
    expect(placeAppId(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
    expect(placeAppId(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
    expect(placeAppId(["a", "b"], "x", "a")).toEqual(["a", "b"]);
  });

  it("reads a damaged store as empty", () => {
    expect(parseAppIds("not json")).toEqual([]);
    expect(parseAppIds('{"a":1}')).toEqual([]);
    expect(parseAppIds('["a",3,"a",""]')).toEqual(["a"]);
  });

  it("is kept per space and shared by every reader of it", () => {
    const first = renderHook(() => useSidebarApps(sam.id, marketing.id));
    const second = renderHook(() => useSidebarApps(sam.id, marketing.id));
    const other = renderHook(() => useSidebarApps(sam.id, fieldNotes.id));
    act(() => first.result.current.add("app_budget"));
    expect(second.result.current.ids).toEqual(["app_budget"]);
    expect(other.result.current.ids).toEqual([]);
    expect(JSON.parse(localStorage.getItem(pinKey(marketing.id)) ?? "[]")).toEqual(["app_budget"]);
    act(() => second.result.current.remove("app_budget"));
    expect(first.result.current.has("app_budget")).toBe(false);
  });
});

describe("an app as a page of the column", () => {
  function show(spaceId = marketing.id) {
    return renderPage(<RecentsSidebar spaces={[marketing, fieldNotes]} spaceId={spaceId} />, {
      me: { id: sam.id, role: "member" },
      route: "/spaces/:spaceId/jobs/:jobId",
      path: `/spaces/${spaceId}/jobs/new`,
      tools: {
        "apps.list": () => ({ items: [budget, notes, off] }),
        "jobs.recent": () => ({ items: [], next: null }),
        "harnesses.list": () => ({ items: [] }),
        "machine.vitals": () => new Error("none"),
        "models.list": () => ({ items: [], hostedModels: { available: false } }),
      },
    });
  }
  const tab = (name: string) => screen.getByRole("tab", { name });

  it("adds an app from the + after the last tab, and opens its page", async () => {
    localStorage.setItem(pinKey(marketing.id), JSON.stringify(["app_notes"]));
    show();
    await screen.findByRole("tab", { name: "Meeting notes" });
    await userEvent.click(screen.getByRole("button", { name: "Add an app to the sidebar" }));
    const menu = await screen.findByRole("menu", { name: "Add an app to the sidebar" });
    // Only what isn't there yet, and nothing switched off.
    expect(within(menu).queryByRole("menuitem", { name: /Meeting notes/ })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: /Switched off/ })).not.toBeInTheDocument();
    await userEvent.click(within(menu).getByRole("menuitem", { name: /Budget/ }));
    await waitFor(() => expect(tab("Budget")).toHaveAttribute("aria-selected", "true"));
    expect(JSON.parse(localStorage.getItem(pinKey(marketing.id)) ?? "[]")).toEqual([
      "app_notes",
      "app_budget",
    ]);
  });

  it("arranges and removes the apps' tabs in place from the edit button", async () => {
    localStorage.setItem(pinKey(marketing.id), JSON.stringify(["app_budget", "app_notes"]));
    show();
    await screen.findByRole("tab", { name: "Meeting notes" });
    await userEvent.click(screen.getByRole("button", { name: "Arrange the sidebar's apps" }));
    tab("Meeting notes").focus();
    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(JSON.parse(localStorage.getItem(pinKey(marketing.id)) ?? "[]")).toEqual([
      "app_notes",
      "app_budget",
    ]);
    // Recent jobs and Widgets stay first.
    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(JSON.parse(localStorage.getItem(pinKey(marketing.id)) ?? "[]")).toEqual([
      "app_notes",
      "app_budget",
    ]);
    await userEvent.click(screen.getByRole("button", { name: "Remove Budget from the sidebar" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Budget" })).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Done arranging" }));
    expect(screen.queryByRole("button", { name: /^Remove / })).not.toBeInTheDocument();
  });

  it("adds a tab per pinned app, titled with the app's name, and renders the app in the sidebar mount", async () => {
    localStorage.setItem(pinKey(marketing.id), JSON.stringify(["app_budget", "app_off", "app_notes"]));
    show();
    await screen.findByRole("tab", { name: "Meeting notes" });
    const tabs = within(screen.getByRole("tablist", { name: "Sidebar pages" })).getAllByRole("tab");
    expect(tabs.map((t) => t.getAttribute("aria-label"))).toEqual([
      "Recent jobs",
      "Widgets",
      "Budget",
      "Meeting notes",
    ]);
    expect(tab("Budget").querySelector("[data-app-icon]")).toHaveAttribute("data-app-icon", "image");
    expect(tab("Meeting notes").querySelector("[data-app-icon]")).toHaveAttribute("data-app-icon", "letter");

    await userEvent.click(tab("Widgets"));
    const frame = await screen.findByTitle("frame app_budget");
    expect(frame).toHaveAttribute("data-mount", "sidebar");
    expect(frame).toHaveAttribute("data-space", marketing.id);
  });

  it("mounts an app next to the current page, and keeps one that has been open warm, hidden, when turned away", async () => {
    localStorage.setItem(pinKey(marketing.id), JSON.stringify(["app_budget", "app_notes"]));
    show();
    await screen.findByRole("tab", { name: "Meeting notes" });
    expect(screen.queryByTitle("frame app_budget")).toBeNull();
    expect(screen.queryByTitle("frame app_notes")).toBeNull();

    // Next to the current page it is mounted, ready to slide in, but never shown so far.
    await userEvent.click(tab("Widgets"));
    expect(await screen.findByTitle("frame app_budget")).toBeInTheDocument();
    expect(screen.getByTitle("frame app_budget")).toHaveAttribute("data-visible", "false");
    expect(screen.queryByTitle("frame app_notes")).toBeNull();

    await userEvent.click(tab("Budget"));
    const budgetFrame = screen.getByTitle("frame app_budget");
    expect(budgetFrame).toHaveAttribute("data-visible", "true");
    expect(screen.getByTitle("frame app_notes")).toBeInTheDocument();
    await userEvent.click(tab("Meeting notes"));
    await userEvent.click(tab("Recent jobs"));
    // Both have been open: they stay, the very same frames, out of sight and out of reach.
    expect(screen.getByTitle("frame app_budget")).toBe(budgetFrame);
    expect(budgetFrame).toHaveAttribute("data-visible", "false");
    expect(screen.getByTitle("frame app_notes")).toHaveAttribute("data-visible", "false");
    expect(budgetFrame.closest("[data-sidebar-page]")).toHaveAttribute("inert");
    expect(warmApps.keys()).toEqual(
      expect.arrayContaining(["sidebar:app:app_budget", "sidebar:app:app_notes"]),
    );

    await userEvent.click(tab("Budget"));
    expect(screen.getByTitle("frame app_budget")).toBe(budgetFrame);
    expect(budgetFrame).toHaveAttribute("data-visible", "true");
  });

  it("lets a warm app go when the window has too many, and mounts it again when it is turned to", async () => {
    localStorage.setItem(pinKey(marketing.id), JSON.stringify(["app_budget", "app_notes"]));
    show();
    await userEvent.click(await screen.findByRole("tab", { name: "Budget" }));
    await userEvent.click(tab("Recent jobs"));
    expect(screen.getByTitle("frame app_budget")).toBeInTheDocument();
    // Other places open apps until this one is the least recently used past the limit.
    const others = Array.from({ length: WARM_APP_LIMIT }, (_, i) =>
      warmApps.hold(`page:spc_other/app_${i}`, true),
    );
    await waitFor(() => expect(screen.queryByTitle("frame app_budget")).toBeNull());
    for (const release of others) release();
    await userEvent.click(tab("Budget"));
    expect(screen.getByTitle("frame app_budget")).toHaveAttribute("data-visible", "true");
  });

  it("shows another space's own apps, and its own current page", async () => {
    localStorage.setItem(pinKey(marketing.id), JSON.stringify(["app_budget"]));
    localStorage.setItem(personKey(sam.id, `sidebarPage.${marketing.id}`), JSON.stringify("app:app_budget"));
    show(fieldNotes.id);
    await screen.findByRole("tablist", { name: "Sidebar pages" });
    expect(screen.queryByRole("tab", { name: "Budget" })).toBeNull();
    expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
  });

  it("falls back to the first page when the remembered app is no longer there", async () => {
    localStorage.setItem(pinKey(marketing.id), JSON.stringify(["app_off"]));
    localStorage.setItem(personKey(sam.id, `sidebarPage.${marketing.id}`), JSON.stringify("app:app_off"));
    show();
    await screen.findByRole("tablist", { name: "Sidebar pages" });
    expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: "Switched off" })).toBeNull();
  });
});
