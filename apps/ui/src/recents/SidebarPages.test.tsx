import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { personKey } from "../shell/persist";
import { fieldNotes, makeJob, marketing, sam } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { RELAYED_WHEEL_EVENT } from "./page-nav";
import { sidebarPageIds, sidebarPages } from "./pages";
import { RecentsSidebar } from "./RecentsSidebar";
import { MAIN_TAB_ID } from "./SidebarPages";

const KEY = personKey(sam.id, "sidebarPage");

async function show(props: Partial<Parameters<typeof RecentsSidebar>[0]> = {}) {
  const page = renderPage(<RecentsSidebar spaces={[marketing, fieldNotes]} {...props} />, {
    me: { id: sam.id, role: "member" },
    route: "/spaces/:spaceId/jobs/:jobId",
    path: `/spaces/${marketing.id}/jobs/new`,
    tools: {
      "jobs.recent": () => ({
        items: [makeJob({ id: "j1", title: "Draft the launch note", status: "running" })],
        next: null,
      }),
      "harnesses.list": () => ({ items: [] }),
      "machine.vitals": () => new Error("none"),
      "models.list": () => ({ items: [], hostedModels: { available: false } }),
    },
  });
  await waitFor(() => expect(page.callTool).toHaveBeenCalledWith("people.me", {}, expect.anything()));
  await screen.findByRole("tablist", { name: "Sidebar pages" });
  return page;
}

const tab = (name: string) => screen.getByRole("tab", { name });
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? "null");

beforeEach(() => localStorage.clear());

describe("the page registry", () => {
  it("gives every page a unique stable id, a title, an icon and a render", () => {
    expect(sidebarPageIds).toEqual(["recents", "widgets"]);
    expect(new Set(sidebarPageIds).size).toBe(sidebarPages.length);
    for (const page of sidebarPages) {
      expect(page.title).not.toBe("");
      expect(page.icon).not.toBe("");
      expect(typeof page.render).toBe("function");
    }
    expect(sidebarPages.map((p) => p.title)).toEqual(["Recent jobs", "Widgets"]);
  });
});

describe("the right column's pages", () => {
  it("opens on Recent jobs, with the Widgets page held out of reach", async () => {
    await show();
    expect(await screen.findByRole("link", { name: /Draft the launch note/ })).toBeInTheDocument();
    expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
    expect(tab("Widgets")).toHaveAttribute("aria-selected", "false");
    expect(screen.queryByRole("button", { name: "Edit widgets" })).not.toBeInTheDocument();
  });

  it("shows one arrow only, toward the page that exists", async () => {
    await show();
    expect(screen.queryByRole("button", { name: /^Previous page/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next page: Widgets" }));
    expect(screen.getByRole("button", { name: "Previous page: Recent jobs" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Next page/ })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Edit widgets" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Draft the launch note/ })).not.toBeInTheDocument();
  });

  it("jumps to a page from its icon, highlights it and remembers it", async () => {
    await show();
    await userEvent.click(tab("Widgets"));
    expect(tab("Widgets")).toHaveAttribute("aria-selected", "true");
    expect(tab("Widgets")).toHaveAttribute("title", "Widgets");
    expect(tab("Widgets")).toHaveTextContent("🧩");
    expect(tab("Recent jobs")).toHaveTextContent("🕘");
    expect(stored()).toBe("widgets");
    expect(await screen.findByRole("button", { name: "Edit widgets" })).toBeInTheDocument();
  });

  it("comes back on the page it was left on", async () => {
    localStorage.setItem(KEY, JSON.stringify("widgets"));
    await show();
    expect(await screen.findByRole("button", { name: "Edit widgets" })).toBeInTheDocument();
    expect(tab("Widgets")).toHaveAttribute("aria-selected", "true");
  });

  it("ignores a remembered page that no longer exists", async () => {
    localStorage.setItem(KEY, JSON.stringify("retired"));
    await show();
    expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
  });

  it("moves between the icons with the arrow keys", async () => {
    await show();
    tab("Recent jobs").focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(tab("Widgets")).toHaveAttribute("aria-selected", "true");
    expect(tab("Widgets")).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    expect(tab("Widgets")).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Home}");
    expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
    expect(stored()).toBe("recents");
  });

  describe("on a trackpad", () => {
    let clock = 10_000;
    beforeEach(() => {
      clock = 10_000;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
    });
    afterEach(() => vi.restoreAllMocks());

    const viewport = () => document.querySelector("[data-sidebar-strip]")?.parentElement as HTMLElement;
    const strip = () => document.querySelector<HTMLElement>("[data-sidebar-strip]") as HTMLElement;
    /** One gesture's wheel events, 16ms apart, then a pause that ends it. Returns how many were taken. */
    const swipe = (deltas: [number, number][], init: WheelEventInit = {}, on: Element = viewport()) => {
      let taken = 0;
      for (const [deltaX, deltaY] of deltas) {
        if (!fireEvent.wheel(on, { deltaX, deltaY, cancelable: true, ...init })) taken++;
        clock += 16;
      }
      clock += 1000;
      return taken;
    };
    const across = (dx: number, n = 6): [number, number][] => Array.from({ length: n }, () => [dx, 1]);

    it("turns a page on a sideways swipe, and back on one the other way", async () => {
      await show();
      expect(swipe(across(25))).toBeGreaterThan(0);
      expect(tab("Widgets")).toHaveAttribute("aria-selected", "true");
      expect(strip().style.transform).toContain("-100%");
      swipe(across(-25));
      expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
    });

    it("leaves a vertical scroll to the page", async () => {
      await show();
      expect(
        swipe([
          [3, 90],
          [40, 5],
          [40, 5],
        ]),
      ).toBe(0);
      expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
    });

    it("turns one page per swipe, ignoring its inertia", async () => {
      localStorage.setItem(KEY, JSON.stringify("recents"));
      await show();
      const inertia = [30, 30, 30, 26, 22, 18, 14, 10, 8, 6, 4, 3, 2, 1].map((d): [number, number] => [
        -d,
        0,
      ]);
      // From the first page a swipe back stays put, the strip unmoved and nothing passed to the browser.
      expect(swipe(inertia)).toBe(inertia.length);
      expect(strip().style.transform).not.toMatch(/px/);
      expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
      swipe(inertia.map(([x, y]) => [-x, y]));
      expect(tab("Widgets")).toHaveAttribute("aria-selected", "true");
      expect(stored()).toBe("widgets");
    });

    it("drags the strip with the fingers and lets it settle back after a short swipe", async () => {
      await show();
      fireEvent.wheel(viewport(), { deltaX: 10, deltaY: 0, cancelable: true });
      clock += 16;
      fireEvent.wheel(viewport(), { deltaX: 10, deltaY: 0, cancelable: true });
      expect(strip().style.transform).toBe("translate3d(calc(0% + -20px), 0, 0)");
      expect(strip().style.transitionDuration).toBe("0ms");
      await waitFor(() => expect(strip().style.transitionDuration).toBe(""));
      expect(strip().style.transform).toBe("translate3d(calc(0% + 0px), 0, 0)");
      expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
    });

    it("lets sideways-scrolling content scroll first, and turns once it is at its edge", async () => {
      await show();
      const code = document.createElement("pre");
      code.style.overflowX = "auto";
      Object.defineProperty(code, "scrollWidth", { value: 800 });
      Object.defineProperty(code, "clientWidth", { value: 200 });
      document.querySelector('[data-sidebar-page="recents"]')?.append(code);
      expect(swipe(across(25), {}, code)).toBe(0);
      expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
      code.scrollLeft = 600;
      swipe(across(25), {}, code);
      expect(tab("Widgets")).toHaveAttribute("aria-selected", "true");
    });

    it("turns a page on a swipe relayed out of an app on the page", async () => {
      await show();
      const frame = document.createElement("iframe");
      document.querySelector('[data-sidebar-page="recents"]')?.append(frame);
      const relay = (deltaX: number, appScrolls = false) => {
        frame.dispatchEvent(
          new CustomEvent(RELAYED_WHEEL_EVENT, { bubbles: true, detail: { deltaX, deltaY: 0, appScrolls } }),
        );
        clock += 16;
      };
      for (let i = 0; i < 6; i++) relay(25, true);
      clock += 1000;
      expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
      for (let i = 0; i < 6; i++) relay(25);
      await waitFor(() => expect(tab("Widgets")).toHaveAttribute("aria-selected", "true"));
    });

    it("leaves a mouse wheel alone: line steps and Shift's sideways scroll", async () => {
      await show();
      expect(swipe(across(25), { shiftKey: true })).toBe(0);
      expect(swipe(across(3), { deltaMode: 1 })).toBe(0);
      expect(tab("Recent jobs")).toHaveAttribute("aria-selected", "true");
    });
  });

  it("keeps the fold control on every page", async () => {
    const onToggle = vi.fn();
    await show({ onToggle });
    await userEvent.click(tab("Widgets"));
    await userEvent.click(await screen.findByRole("button", { name: "Fold the recent jobs column" }));
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("uses the frame's page when it is given one, and adds the main window as the first tab in the pager", async () => {
    const setId = vi.fn();
    const onMain = vi.fn();
    await show({
      page: { id: "widgets", index: 1, setId, pages: sidebarPages },
      pager: { registerStrip: () => {}, onMain },
    });
    const tabs = within(screen.getByRole("tablist", { name: "Sidebar pages" })).getAllByRole("tab");
    expect(tabs.map((t) => t.getAttribute("aria-label"))).toEqual(["Main window", "Recent jobs", "Widgets"]);
    expect(tab("Main window")).toHaveTextContent("💬");
    expect(tab("Widgets")).toHaveAttribute("aria-selected", "true");
    await userEvent.click(tab("Recent jobs"));
    expect(setId).toHaveBeenCalledWith("recents");
    await userEvent.click(tab("Main window"));
    expect(onMain).toHaveBeenCalledOnce();
    expect(MAIN_TAB_ID).toBe("main-window");
  });
});

// The folded 40px strip is covered with the vitals in Widgets.test.tsx and RecentsSidebar.test.tsx.
