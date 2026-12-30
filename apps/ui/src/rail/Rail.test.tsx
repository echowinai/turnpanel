import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Space } from "@turnpanel/api";
import { chromium } from "playwright";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { TipProvider } from "../design/tip";
import type { ToastOptions } from "../design/toast";
import { MotionProvider } from "../motion";
import { findChrome, uiStylesheet } from "../testing/chrome";
import { fieldNotes, labSpace, makeSpace, marketing, owner, sam, superSpace } from "../testing/fixtures";
import { Rail, type RailProps } from "./Rail";

const copied: string[] = [];
vi.mock("../design/clipboard", () => ({
  writeClipboard: async (text: string) => void copied.push(text),
}));
const toasts: ToastOptions[] = [];
const toastState = () => toasts;
vi.mock("../design/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../design/toast")>();
  return {
    ...actual,
    toast: (input: string | ToastOptions) => {
      toasts.push(typeof input === "string" ? { title: input } : input);
      return actual.toast(input);
    },
  };
});

const quietClient = {
  callTool: async () => {
    throw new Error("offline");
  },
  getJson: async () => {
    throw new Error("offline");
  },
} as unknown as ApiClient;

function renderRail(props: Partial<RailProps> = {}, client: ApiClient = quietClient) {
  const spaces: Space[] = props.spaces ?? [marketing, fieldNotes, superSpace];
  const view = (overrides: Partial<RailProps>) => (
    <ApiProvider client={client}>
      <QueryClientProvider client={createQueryClient(() => {})}>
        <MemoryRouter initialEntries={[`/spaces/${marketing.id}/jobs`]}>
          <MotionProvider>
            <TipProvider>
              <Rail
                spaces={spaces}
                markers={{}}
                selectedId={marketing.id}
                me={sam}
                onSearch={() => {}}
                onSignOut={() => {}}
                {...props}
                {...overrides}
              />
            </TipProvider>
          </MotionProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </ApiProvider>
  );
  const result = render(view({}));
  return { ...result, updateRail: (overrides: Partial<RailProps>) => result.rerender(view(overrides)) };
}

describe("Rail", () => {
  it("shows a tile per space, with the open one marked as the current page", () => {
    renderRail();
    expect(screen.getByRole("link", { name: "Marketing" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Field notes" })).not.toHaveAttribute("aria-current");
  });

  it("marks a space that needs the person with a solid dot and a count, in words as well", () => {
    const { container } = renderRail({
      markers: { [fieldNotes.id]: { attention: 2, running: true, offline: false } },
    });
    expect(screen.getByRole("link", { name: "Field notes, 2 waiting for you" })).toBeInTheDocument();
    const dot = container.querySelector('[data-marker="attention"]');
    expect(dot).toHaveTextContent("2");
    // Waiting outranks running: the quieter ring isn't shown beside it.
    expect(container.querySelector('[data-marker="running"]')).toBeNull();
  });

  it("marks running work with a hollow ring and says so in words", () => {
    const { container } = renderRail({
      markers: { [marketing.id]: { attention: 0, running: true, offline: false } },
    });
    expect(screen.getByRole("link", { name: "Marketing, work running" })).toBeInTheDocument();
    expect(container.querySelector('[data-marker="running"]')).not.toBeNull();
    expect(container.querySelector('[data-marker="attention"]')).toBeNull();
  });

  it("shows no marker for an idle space", () => {
    const { container } = renderRail();
    expect(container.querySelector("[data-marker]")).toBeNull();
  });

  it("dims a space whose node is offline and says it", () => {
    const offline = makeSpace({ id: "spc_finance", name: "Finance", status: "unavailable" });
    renderRail({ spaces: [marketing, offline] });
    const link = screen.getByRole("link", { name: "Finance, offline" });
    expect(link).toHaveClass("opacity-50");
  });

  it("marks a space a migration is making with a Migrating chip, its progress in words", () => {
    const beta = makeSpace({
      id: "spc_beta",
      name: "Beta",
      migration: { migrationId: "mig_1", state: "copying", step: "Copying files, 2.1 of 5.3 GB" },
    });
    const done = makeSpace({
      id: "spc_gamma",
      name: "Gamma",
      migration: { migrationId: "mig_2", state: "done", step: null },
    });
    const { container } = renderRail({ spaces: [marketing, beta, done] });
    expect(
      screen.getByRole("link", { name: "Beta, migrating, Copying files, 2.1 of 5.3 GB" }),
    ).toBeInTheDocument();
    const chips = container.querySelectorAll("[data-migrating]");
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent("Migrating");
    expect(screen.getByRole("link", { name: "Gamma" })).toBeInTheDocument();
  });

  it("shows the Super Space for admins as the first tile of the spaces list", () => {
    renderRail({ me: owner });
    expect(screen.getByRole("link", { name: /^Computer/ })).toBeInTheDocument();
  });

  it("spaces Computer like every other tile, with no separator or wrapper of its own", () => {
    for (const expanded of [false, true]) {
      const { container, unmount } = renderRail({ me: owner, expanded });
      const computer = screen.getByRole("link", { name: /^Computer/ }).closest("li");
      const marketingItem = screen.getByRole("link", { name: "Marketing" }).closest("li");
      // Same list, same item box, so the list's own gap is the only space between them.
      expect(computer?.parentElement).toBe(marketingItem?.parentElement);
      expect(computer?.className).toBe(marketingItem?.className);
      expect(computer?.nextElementSibling).toBe(marketingItem);
      expect(container.querySelectorAll(".rail-scroll hr")).toHaveLength(0);
      unmount();
    }
  });

  it("opens the inbox from a tile above Computer, badged with the unread count", async () => {
    const client = {
      callTool: async (name: string) => {
        if (name === "notifications.counts") return { unread: 3, urgent: 0, spaces: {} };
        throw new Error("offline");
      },
      getJson: async () => {
        throw new Error("offline");
      },
    } as unknown as ApiClient;
    const { container } = renderRail({ me: owner }, client);
    const inbox = await screen.findByRole("link", { name: "Inbox, 3 unread" });
    const links = screen.getAllByRole("link").map((l) => l.getAttribute("aria-label") ?? "");
    expect(links.indexOf("Inbox, 3 unread")).toBeLessThan(links.findIndex((n) => /^Computer/.test(n)));
    const badge = container.querySelector("[data-inbox-badge]");
    expect(badge).toHaveTextContent("3");
    expect(badge).toHaveAttribute("data-inbox-badge", "unread");
    expect(inbox).not.toHaveAttribute("aria-current");
    await userEvent.click(inbox);
    expect(await screen.findByRole("link", { name: "Inbox, 3 unread" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  describe("the Director tile", () => {
    const director = (over: Record<string, unknown> = {}) =>
      ({
        callTool: async (name: string) => {
          if (name === "director.get")
            return {
              available: true,
              enabled: true,
              state: "idle",
              spaceId: "spc_director",
              attention: 0,
              ...over,
            };
          throw new Error("offline");
        },
        getJson: async () => {
          throw new Error("offline");
        },
      }) as unknown as ApiClient;

    it("sits under Inbox and above Computer, and opens /director", async () => {
      renderRail({ me: owner }, director());
      const tile = await screen.findByRole("link", { name: "Director, idle" });
      expect(tile).toHaveAttribute("href", "/director");
      expect(tile.querySelector('svg[aria-hidden="true"] > circle')).toBeInTheDocument();
      const links = screen.getAllByRole("link").map((l) => l.getAttribute("aria-label") ?? "");
      const at = links.indexOf("Director, idle");
      expect(at).toBeGreaterThan(links.indexOf("Inbox"));
      expect(at).toBeLessThan(links.findIndex((n) => /^Computer/.test(n)));
    });

    it("is left out where Director isn't available", async () => {
      renderRail({ me: sam }, director({ available: false, enabled: false }));
      await screen.findByRole("link", { name: "Inbox" });
      expect(screen.queryByRole("link", { name: /^Director/ })).toBeNull();
    });

    it("is left out when director.get fails", async () => {
      renderRail({ me: owner });
      await screen.findByRole("link", { name: "Inbox" });
      expect(screen.queryByRole("link", { name: /^Director/ })).toBeNull();
    });

    it("carries a solid dot with a count for what waits on the person", async () => {
      const { container } = renderRail({ me: owner }, director({ attention: 2 }));
      const tile = await screen.findByRole("link", { name: "Director, 2 waiting for you" });
      const marker = tile.querySelector("[data-marker]");
      expect(marker).toHaveAttribute("data-marker", "attention");
      expect(marker).toHaveTextContent("2");
      expect(container.querySelectorAll("[data-rail-director]")).toHaveLength(1);
    });

    it("breathes while Director's turn runs", async () => {
      renderRail({ me: owner, expanded: true }, director({ state: "running" }));
      const tile = await screen.findByRole("link", { name: "Director, working" });
      expect(tile.querySelector("[data-marker]")).toHaveAttribute("data-marker", "running");
    });

    it("shows no marker while Director is idle", async () => {
      renderRail({ me: owner }, director());
      const tile = await screen.findByRole("link", { name: "Director, idle" });
      expect(tile.querySelector("[data-marker]")).toBeNull();
    });
  });

  it("caps the inbox badge at 99+ and turns it the attention colour for anything urgent", async () => {
    const client = {
      callTool: async (name: string) => {
        if (name === "notifications.counts") return { unread: 140, urgent: 2, spaces: {} };
        throw new Error("offline");
      },
      getJson: async () => {
        throw new Error("offline");
      },
    } as unknown as ApiClient;
    const { container } = renderRail({ expanded: true }, client);
    expect(await screen.findByRole("link", { name: "Inbox, 140 unread, 2 urgent" })).toHaveAttribute(
      "href",
      "/inbox",
    );
    const badge = container.querySelector("[data-inbox-badge]");
    expect(badge).toHaveTextContent("99+");
    expect(badge).toHaveAttribute("data-inbox-badge", "urgent");
  });

  it("shows directional glows as the rail scrolls and loses its overflow", () => {
    const { container } = renderRail({ me: owner });
    const viewport = container.querySelector<HTMLElement>(".rail-scroll");
    if (!viewport) throw new Error("Missing rail scroll area");
    const frame = viewport.parentElement;
    let height = 240;
    Object.defineProperties(viewport, {
      clientHeight: { value: 120 },
      scrollHeight: { get: () => height },
    });
    const scrollTo = (top: number) => {
      viewport.scrollTop = top;
      fireEvent.scroll(viewport);
    };

    scrollTo(0);
    expect(frame).not.toHaveAttribute("data-scroll-above");
    expect(frame).toHaveAttribute("data-scroll-below");
    scrollTo(60);
    expect(frame).toHaveAttribute("data-scroll-above");
    expect(frame).toHaveAttribute("data-scroll-below");
    scrollTo(120);
    expect(frame).toHaveAttribute("data-scroll-above");
    expect(frame).not.toHaveAttribute("data-scroll-below");
    height = 120;
    scrollTo(0);
    expect(frame).not.toHaveAttribute("data-scroll-above");
    expect(frame).not.toHaveAttribute("data-scroll-below");
  });

  it("reveals the active space on load and on selection changes without moving focus", () => {
    const rect = (top: number, bottom: number) => new DOMRect(0, top, 60, bottom - top);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const box = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const viewport = this.closest(".rail-scroll");
      if (this === viewport) return rect(50, 150);
      const offset = viewport?.scrollTop ?? 0;
      return this.getAttribute("aria-label") === "Field notes"
        ? rect(200 - offset, 250 - offset)
        : rect(50 - offset, 100 - offset);
    });
    try {
      const { container, updateRail } = renderRail({ selectedId: fieldNotes.id });
      const viewport = container.querySelector(".rail-scroll");
      expect(viewport?.scrollTop).toBe(108);
      updateRail({ selectedId: marketing.id });
      expect(viewport?.scrollTop).toBe(0);
      expect(document.body).toHaveFocus();
    } finally {
      height.mockRestore();
      box.mockRestore();
    }
  });

  const chrome = findChrome();
  it.skipIf(!chrome)(
    "keeps pinned controls and scrolls in a short light or dark window",
    async () => {
      const spaces = Array.from({ length: 12 }, (_, i) => makeSpace({ id: `spc_${i}`, name: `Space ${i}` }));
      const { container } = renderRail({
        me: owner,
        spaces,
        onNewSpace: () => {},
        onTogglePanel: () => {},
        onLayoutChange: () => {},
      });
      const html = `<div style="height: calc(100vh - 40px)">${container.innerHTML}</div>`;
      const css = await uiStylesheet(html, ["sidebar/sidebar.css"]);
      const browser = await chromium.launch({ executablePath: chrome ?? undefined });
      try {
        for (const [width, theme] of [
          [1024, "light"],
          [390, "dark"],
        ] as const) {
          const page = await browser.newPage({ viewport: { width, height: 360 }, reducedMotion: "reduce" });
          await page.setContent(
            `<!doctype html><html data-theme="${theme}"><style>${css}</style><body style="height: 100vh">${html}</body></html>`,
          );
          const list = page.getByRole("region", { name: "Space list" });
          const pinned = page.getByRole("button", { name: "New space" });
          const caret = page.getByRole("button", { name: /sidebar$/ }).locator("svg");
          const offset = await caret.evaluate((svg) => {
            const icon = svg.getBoundingClientRect();
            const rail = svg.closest("nav")?.getBoundingClientRect();
            const button = svg.closest("button")?.getBoundingClientRect();
            if (!rail || !button) return null;
            return [
              icon.x + icon.width / 2 - (rail.x + rail.width / 2),
              icon.y + icon.height / 2 - (button.y + button.height / 2),
            ];
          });
          expect(offset).toEqual([0, 0]);
          const pinnedTop = (await pinned.boundingBox())?.y;
          const dimensions = await list.evaluate((el) => ({
            visible: el.clientHeight,
            total: el.scrollHeight,
            scrollbar: getComputedStyle(el).scrollbarWidth,
          }));
          expect(dimensions.visible).toBeGreaterThan(56);
          expect(dimensions.total).toBeGreaterThan(dimensions.visible);
          expect(dimensions.scrollbar).toBe("none");

          await list.hover();
          await page.mouse.wheel(0, 1000);
          await page.waitForFunction(() => {
            const el = document.querySelector(".rail-scroll");
            return el && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
          });
          expect((await pinned.boundingBox())?.y).toBe(pinnedTop);
          await page.getByRole("link", { name: "Space 11" }).focus();
          await page.keyboard.press("Home");
          await page.waitForFunction(() => document.querySelector(".rail-scroll")?.scrollTop === 0);
          await page.close();
        }
      } finally {
        await browser.close();
      }
    },
    15_000,
  );

  it("puts a local space among the spaces, after Computer, and says it runs with no sandbox", () => {
    renderRail({ spaces: [marketing, labSpace, superSpace], me: owner });
    const links = screen.getAllByRole("link").map((l) => l.getAttribute("aria-label") ?? l.textContent);
    const at = (re: RegExp) => links.findIndex((n) => n !== null && re.test(n));
    expect(at(/^Computer/)).toBeLessThan(at(/^Marketing/));
    expect(at(/^Marketing/)).toBeLessThan(at(/^Lab/));
    expect(
      screen.getByRole("link", { name: "Lab, runs directly on this computer, not in a sandbox" }),
    ).toBeInTheDocument();
  });

  it("hides the Super Space from people who aren't admins", () => {
    renderRail({ me: sam });
    expect(screen.queryByRole("link", { name: /^Computer/ })).not.toBeInTheDocument();
  });

  it("offers search and the organization menu, and the menu holds Sign out", async () => {
    const onSearch = vi.fn();
    const onSignOut = vi.fn();
    renderRail({ onSearch, onSignOut });
    await userEvent.click(screen.getByRole("button", { name: "Search spaces" }));
    expect(onSearch).toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: /Organization menu, Sam Rivera/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Settings" })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: /TurnPanel account/ })).not.toBeInTheDocument();
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
    expect(onSignOut).toHaveBeenCalled();
  });

  it("lists the account and tunnel status lines in the organization menu for admins", async () => {
    renderRail({ me: owner });
    await userEvent.click(screen.getByRole("button", { name: /Organization menu/ }));
    expect(await screen.findByRole("menuitem", { name: /TurnPanel account/ })).toBeInTheDocument();
  });

  it("puts the names beside the tiles in the drawer form", () => {
    renderRail({ expanded: true });
    expect(screen.getByText("Field notes")).toBeVisible();
  });

  it("shows the space's name in a tooltip on hover", async () => {
    renderRail();
    await userEvent.hover(screen.getByRole("link", { name: "Field notes" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Field notes");
  });

  it("shows the same tooltip on keyboard focus, not only on hover", async () => {
    renderRail();
    await userEvent.tab();
    expect(screen.getByRole("link", { name: "Inbox" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("link", { name: "Marketing" })).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Marketing");
  });

  it("draws a space as a bare icon with the full hit area", () => {
    const icons = [
      makeSpace({ id: "spc_emoji", name: "Emoji", icon: "\u{1F4E3}" }),
      makeSpace({ id: "spc_letter", name: "Letter", icon: null }),
      makeSpace({ id: "spc_image", name: "Image", icon: "https://example.org/icon.png" }),
    ];
    const { container } = renderRail({ spaces: [...icons, superSpace], me: owner });
    const tiles = [...container.querySelectorAll("[data-rail-tile]")];
    // The inbox, three spaces, the Super Space, search and the avatar.
    expect(tiles.length).toBe(7);
    for (const tile of tiles.slice(0, 6)) expect(tile).toHaveClass("sidebar-nav-rail", "w-12", "sm:w-15");
    const glyphs = [...container.querySelectorAll("[data-glyph]")];
    // Computer comes first, above the spaces it hosts, and draws a computer when it has no icon of its own.
    expect(glyphs.map((g) => g.getAttribute("data-glyph")).slice(0, 4)).toEqual([
      "computer",
      "emoji",
      "letter",
      "image",
    ]);
    for (const glyph of glyphs) {
      expect(glyph).toHaveClass("size-11", "sm:size-12");
      expect(glyph).not.toHaveClass("rounded-full");
      expect(glyph).not.toHaveClass("border");
    }
  });

  it("shows no name under a space's icon and keeps the whole name in the accessible name", () => {
    const long = makeSpace({ id: "spc_long", name: "Field research", icon: null });
    renderRail({ spaces: [marketing, long] });
    expect(screen.queryByText(/^Field r/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Field research" })).toBeInTheDocument();
  });

  it("marks only the open space for the travelling bar", () => {
    renderRail();
    const open = screen.getByRole("link", { name: "Marketing" });
    expect(open).toHaveAttribute("data-rail-selected");
    expect(open).toHaveClass("is-active");
    expect(screen.getByRole("link", { name: "Field notes" })).not.toHaveAttribute("data-rail-selected");
  });

  it("centres the panel caret in a circle and announces the next action", async () => {
    const onTogglePanel = vi.fn();
    const { rerender } = renderRail({ onTogglePanel, panelVisible: true });
    const toggle = screen.getByRole("button", { name: "Hide sidebar", expanded: true });
    expect(toggle.querySelector("svg")?.parentElement).toHaveClass("rounded-full", "place-items-center");
    await userEvent.click(toggle);
    expect(onTogglePanel).toHaveBeenCalledTimes(1);
    rerender(
      <ApiProvider client={quietClient}>
        <QueryClientProvider client={createQueryClient(() => {})}>
          <MemoryRouter>
            <MotionProvider>
              <TipProvider>
                <Rail
                  spaces={[marketing]}
                  markers={{}}
                  selectedId={marketing.id}
                  me={sam}
                  onSearch={() => {}}
                  onSignOut={() => {}}
                  onTogglePanel={onTogglePanel}
                  panelVisible={false}
                />
              </TipProvider>
            </MotionProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </ApiProvider>,
    );
    expect(screen.getByRole("button", { name: "Show sidebar", expanded: false })).toBeInTheDocument();
  });

  it("has no toggle row without a handler", () => {
    renderRail();
    expect(screen.queryByRole("button", { name: /sidebar$/ })).not.toBeInTheDocument();
  });

  describe("New space (ticket #161)", () => {
    it("ends the spaces with a + that a tap opens, with no hover", async () => {
      const onNewSpace = vi.fn();
      const onNavigate = vi.fn();
      renderRail({ onNewSpace, onNavigate });
      const plus = screen.getByRole("button", { name: "New space" });
      expect(plus).toHaveAttribute("title", "New space");
      expect(plus.closest(".rail-scroll")).toBeNull();
      await userEvent.pointer({ keys: "[TouchA]", target: plus });
      expect(onNewSpace).toHaveBeenCalledTimes(1);
      // In the phone drawer, onNavigate closes it so the dialog has the screen.
      expect(onNavigate).toHaveBeenCalledTimes(1);
    });

    it("is a labelled row in the drawer form", () => {
      renderRail({ onNewSpace: () => {}, expanded: true });
      expect(screen.getByRole("button", { name: "New space" })).toHaveTextContent("New space");
    });

    it("isn't there without a handler, for someone who can't create spaces", () => {
      renderRail();
      expect(screen.queryByRole("button", { name: "New space" })).not.toBeInTheDocument();
    });
  });

  describe("arranging", () => {
    const priya = makeSpace({ id: "spc_support", name: "Support", icon: "S" });

    it("lists every space in saved order, including spaces previously placed in More", () => {
      const { container } = renderRail({
        spaces: [marketing, fieldNotes, priya, superSpace],
        me: owner,
        layout: { order: [priya.id, fieldNotes.id, marketing.id], more: [fieldNotes.id] },
        onLayoutChange: () => {},
        onNewSpace: () => {},
        onTogglePanel: () => {},
      });
      const viewport = container.querySelector<HTMLElement>(".rail-scroll");
      if (!viewport) throw new Error("Missing rail scroll area");
      expect(
        within(viewport)
          .getAllByRole("link")
          .map((l) => l.getAttribute("aria-label")),
      ).toEqual([expect.stringMatching(/^Computer/), "Support", "Marketing", "Field notes"]);
      expect(screen.queryByRole("button", { name: /More spaces/ })).not.toBeInTheDocument();
      for (const name of [
        "Hide sidebar",
        "New space",
        "Search spaces",
        "Arrange spaces",
        /Organization menu/,
      ]) {
        expect(viewport).not.toContainElement(screen.getByRole("button", { name }));
      }
      expect(viewport).not.toContainElement(screen.getByRole("link", { name: "Inbox" }));
    });

    it("offers no arranging without a way to save it", () => {
      renderRail();
      expect(screen.queryByRole("button", { name: "Arrange spaces" })).not.toBeInTheDocument();
    });

    it("resets the saved order in arrange mode, with an undo", async () => {
      const onLayoutChange = vi.fn();
      const saved = { order: [fieldNotes.id, marketing.id], more: [] };
      renderRail({ onLayoutChange, layout: saved });
      await userEvent.click(screen.getByRole("button", { name: "Arrange spaces" }));
      await userEvent.click(screen.getByRole("button", { name: "Reset order" }));
      expect(onLayoutChange).toHaveBeenCalledWith({ order: [], more: [] });
      const undo = toastState().at(-1)?.action;
      expect(undo?.label).toBe("Undo");
      undo?.run();
      expect(onLayoutChange).toHaveBeenLastCalledWith(saved);
    });

    it("offers no reset while the spaces are in their default order", async () => {
      renderRail({ onLayoutChange: () => {} });
      await userEvent.click(screen.getByRole("button", { name: "Arrange spaces" }));
      expect(screen.getByRole("button", { name: "Reset order" })).toBeDisabled();
    });

    it("fades and disables everything but the spaces while arranging, and Esc leaves", async () => {
      renderRail({ onLayoutChange: () => {}, onNewSpace: () => {}, onTogglePanel: () => {} });
      await userEvent.click(screen.getByRole("button", { name: "Arrange spaces" }));
      for (const name of ["Hide sidebar", "New space", "Search spaces", /Organization menu/]) {
        expect(screen.getByRole("button", { name }).closest("[inert]")).not.toBeNull();
      }
      expect(screen.getByRole("link", { name: "Inbox" }).closest("[inert]")).not.toBeNull();
      expect(screen.getByLabelText("Marketing, drag to reorder").closest("[inert]")).toBeNull();
      expect(screen.getByRole("button", { name: "Done arranging" })).toHaveFocus();
      await userEvent.keyboard("{Escape}");
      expect(screen.getByRole("link", { name: "Marketing" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Arrange spaces" })).toHaveFocus();
      expect(screen.getByRole("button", { name: "New space" }).closest("[inert]")).toBeNull();
    });

    it("lists Space settings and Copy MCP address in the menu", async () => {
      renderRail({ spaces: [marketing], onLayoutChange: () => {} });
      await userEvent.pointer({
        keys: "[MouseRight]",
        target: screen.getByRole("link", { name: "Marketing" }),
      });
      expect(await screen.findByRole("menuitem", { name: "Space settings" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Copy MCP address" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Open in new window" })).not.toBeInTheDocument();
    });

    it("copies the organization's public address for a space, not the one in the browser's bar", async () => {
      const client = {
        callTool: async () => ({ url: "https://sam-studio.tunnel.example.org", source: "tunnel" }),
      } as unknown as ApiClient;
      renderRail({ spaces: [marketing], onLayoutChange: () => {} }, client);
      await act(async () => {});
      await userEvent.pointer({
        keys: "[MouseRight]",
        target: screen.getByRole("link", { name: "Marketing" }),
      });
      await userEvent.click(await screen.findByRole("menuitem", { name: "Copy MCP address" }));
      expect(copied.at(-1)).toBe(`https://sam-studio.tunnel.example.org/mcp/spaces/${marketing.id}`);
    });

    it("auto-scrolls in both directions near a drag edge and stops when the drag ends", async () => {
      const { container } = renderRail({ onLayoutChange: () => {} });
      await userEvent.click(screen.getByRole("button", { name: "Arrange spaces" }));
      const handle = screen.getByLabelText("Field notes, drag to reorder");
      const viewport = container.querySelector<HTMLElement>(".rail-scroll");
      if (!viewport) throw new Error("Missing rail scroll area");
      Object.defineProperty(viewport, "clientHeight", { value: 100 });
      vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 50, 60, 100));
      const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
      const drag = (clientY: number) => {
        const event = new MouseEvent("dragover", { bubbles: true, cancelable: true, clientY });
        Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
        fireEvent(viewport, event);
      };
      const raf = vi.spyOn(window, "requestAnimationFrame");
      try {
        fireEvent.dragStart(handle, { dataTransfer });
        drag(145);
        await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
        const bottom = viewport.scrollTop;
        drag(55);
        await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(bottom));
        fireEvent.dragEnd(handle);
        const frames = raf.mock.calls.length;
        await new Promise(requestAnimationFrame);
        expect(raf.mock.calls).toHaveLength(frames + 1);
      } finally {
        raf.mockRestore();
      }
    });

    it("turns tiles into drag handles in edit mode and drops one in front of another", async () => {
      const onLayoutChange = vi.fn();
      renderRail({
        spaces: [marketing, fieldNotes],
        layout: { order: [], more: [fieldNotes.id] },
        onLayoutChange,
      });
      await userEvent.click(screen.getByRole("button", { name: "Arrange spaces" }));
      expect(screen.queryByRole("link", { name: "Marketing" })).not.toBeInTheDocument();
      const field = screen.getByLabelText("Field notes, drag to reorder");
      const market = screen.getByLabelText("Marketing, drag to reorder");
      const data = new Map<string, string>();
      const dataTransfer = {
        setData: (k: string, v: string) => data.set(k, v),
        getData: (k: string) => data.get(k) ?? "",
        effectAllowed: "",
        dropEffect: "",
      };
      fireEvent.dragStart(field, { dataTransfer });
      fireEvent.dragOver(market, { dataTransfer });
      fireEvent.drop(market, { dataTransfer });
      expect(onLayoutChange).toHaveBeenCalledWith({ order: [fieldNotes.id, marketing.id], more: [] });
      await userEvent.click(screen.getByRole("button", { name: "Done arranging", pressed: true }));
      expect(screen.getByRole("link", { name: "Marketing" })).toBeInTheDocument();
    });
  });
});
