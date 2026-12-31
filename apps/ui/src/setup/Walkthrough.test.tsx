import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render as renderDom, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider } from "../api/hooks";
import { MotionProvider } from "../motion";
import { useFrameLayout } from "../shell/frame-layout";
import {
  arrowBetween,
  placeCard,
  placeMobileCard,
  requestWalkthrough,
  scrimBands,
  shouldShowWalkthrough,
  WALKTHROUGH_VERSION,
  walkthroughKey,
} from "./tour";
import { Walkthrough } from "./Walkthrough";

let version = 0;
const save = vi.fn((input: { walkthroughVersion: number }) => {
  version = input.walkthroughVersion;
  return { expandEdits: false, prefillSuggestions: true, walkthroughVersion: version };
});
function render(ui: ReactElement) {
  const client = {
    callTool: async (name: string, input: { walkthroughVersion: number }) =>
      name === "preferences.set" ? save(input) : { walkthroughVersion: version },
  } as unknown as ApiClient;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderDom(
    <ApiProvider client={client}>
      <QueryClientProvider client={cache}>{ui}</QueryClientProvider>
    </ApiProvider>,
  );
}
beforeEach(() => {
  version = 999;
  save.mockClear();
});

/** The first automatic open waits a moment for the page around it to settle. */
const LATE = { timeout: 3000 };

const show = () =>
  render(
    <MotionProvider>
      <nav aria-label="Spaces">
        <a href="/spaces/example">Space</a>
      </nav>
      <a href="/director" data-rail-director="">
        Director
      </a>
      <nav aria-label="Space pages">Apps</nav>
      <form aria-label="Message" />
      <fieldset aria-label="Job settings">
        <button type="button" data-launch-picker="" aria-label="Model: Example">
          Model
        </button>
      </fieldset>
      <section data-recent-jobs="">
        <h2>Recent jobs</h2>
      </section>
      <Walkthrough />
    </MotionProvider>,
  );

describe("the setup tour", () => {
  beforeEach(() => {
    version = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.matches("nav, form, section, button, a, h2") ? new DOMRect(20, 50, 100, 40) : new DOMRect();
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, "elementFromPoint");
  });

  it("does not complete an empty tour and can replay when a target appears", async () => {
    render(
      <MotionProvider>
        <Walkthrough />
      </MotionProvider>,
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 1400)));
    expect(document.querySelector("[data-walkthrough-layer]")).toBeNull();
    expect(save).not.toHaveBeenCalled();
    const target = document.createElement("form");
    target.setAttribute("aria-label", "Message");
    document.body.append(target);
    try {
      act(() => requestWalkthrough());
      expect(await screen.findByRole("dialog", { name: /step 1 of 1/ }, LATE)).toBeVisible();
      target.remove();
      await waitFor(() => expect(document.querySelector("[data-walkthrough-layer]")).toBeNull(), LATE);
      expect(save).not.toHaveBeenCalled();
    } finally {
      target.remove();
    }
  }, 8000);

  it("opens by itself the first time and walks the six steps", async () => {
    show();
    const user = userEvent.setup();
    expect(await screen.findByRole("dialog", { name: /Spaces, step 1 of 6/ }, LATE)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByRole("dialog", { name: /Director, step 2 of 6/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("dialog", { name: /step 1 of 6/ })).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByRole("dialog", { name: /Start a job, step 4 of 6/ })).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByRole("dialog", { name: /Choose a model, step 5 of 6/ })).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByRole("dialog", { name: /Recent jobs, step 6 of 6/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Finish" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(version).toBe(WALKTHROUGH_VERSION);
  });

  it("is dismissed by Skip and by Escape, and is then remembered", async () => {
    const first = show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Skip" }, LATE));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    first.unmount();
    show();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    version = 0;
    first.unmount();
    show();
    await screen.findByRole("dialog", undefined, LATE);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does not open for someone who finished it, but replays on request", async () => {
    version = WALKTHROUGH_VERSION;
    show();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    act(() => requestWalkthrough());
    expect(await screen.findByRole("dialog", { name: /step 1 of 6/ })).toBeInTheDocument();
  });

  it("does not auto-reopen a dismissed tour when saving completion fails", async () => {
    save.mockImplementationOnce(() => {
      throw new Error("Could not save");
    });
    show();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Skip" }, LATE));
    await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));
    expect(document.querySelector("[data-walkthrough-layer]")).toBeNull();
    expect(version).toBe(0);
  });

  it("keeps the spotlight visible when the parent renders again", async () => {
    function Parent() {
      const [count, setCount] = useState(0);
      return (
        <MotionProvider>
          <button type="button" onClick={() => setCount(count + 1)}>
            Refresh {count}
          </button>
          <nav aria-label="Spaces">
            <a href="/spaces/example">Space</a>
          </nav>
          <Walkthrough />
        </MotionProvider>
      );
    }
    render(<Parent />);
    await screen.findByRole("dialog", { name: /Spaces/ }, LATE);
    for (let i = 0; i < 5; i++) {
      await userEvent.setup().click(screen.getByRole("button", { name: `Refresh ${i}` }));
      expect(document.querySelector('[data-walkthrough-target="rail"]')).not.toBeNull();
      expect(screen.getByRole("dialog", { name: /Spaces/ })).toBeVisible();
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("ignores a covered twin and lets a click on the visible control through", async () => {
    render(
      <MotionProvider>
        <nav aria-label="Spaces">
          <button type="button">Covered space</button>
        </nav>
        <nav aria-label="Spaces">
          <a href="/spaces/visible">A space</a>
        </nav>
        <Walkthrough />
      </MotionProvider>,
    );
    // jsdom has no layout, so give the rail a box the tour can measure.
    const rail = screen.getByRole("link", { name: "A space" });
    if (!rail) throw new Error("Missing visible rail");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => rail });
    rail.getBoundingClientRect = () => new DOMRect(0, 0, 70, 600);
    window.dispatchEvent(new Event("resize"));
    await screen.findByRole("dialog", undefined, LATE);
    expect(document.querySelectorAll("[data-walkthrough-band]")).toHaveLength(4);
    await userEvent.setup().click(screen.getByRole("link", { name: "A space" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("tour rules", () => {
  it("shows only to people who haven't seen this version", () => {
    expect(shouldShowWalkthrough(0)).toBe(true);
    expect(shouldShowWalkthrough(WALKTHROUGH_VERSION)).toBe(false);
  });

  it("leaves the highlighted box uncovered by the dimming", () => {
    const ring = { top: 100, left: 50, width: 200, height: 40 };
    const bands = scrimBands(ring, { width: 800, height: 600 });
    const inside = { x: 120, y: 120 };
    for (const b of Object.values(bands)) {
      const covers =
        inside.x >= b.left &&
        inside.x <= b.left + b.width &&
        inside.y >= b.top &&
        inside.y <= b.top + b.height;
      // The side bands touch the ring's edge but never enter it.
      expect(b.height === 0 || b.width === 0 || !covers).toBe(true);
    }
    expect(bands.top.height).toBe(100);
    expect(bands.bottom.top).toBe(140);
  });

  it("keeps Enter for a focused button", () => {
    expect(walkthroughKey("Enter", true)).toBeNull();
    expect(walkthroughKey("Enter", false)).toBe("next");
    expect(walkthroughKey("Escape", true)).toBe("skip");
    expect(walkthroughKey("ArrowLeft", false)).toBe("back");
  });

  it("places the card below, above or in the middle, and draws an arrow only when there is room", () => {
    const viewport = { width: 1000, height: 700 };
    const card = { width: 320, height: 180 };
    expect(placeCard({ top: 50, left: 20, width: 100, height: 40 }, card, viewport).top).toBe(130);
    expect(placeCard({ top: 600, left: 20, width: 100, height: 40 }, card, viewport).top).toBe(380);
    expect(placeCard({ top: 100, left: 900, width: 100, height: 40 }, card, viewport).left).toBe(668);
    expect(
      arrowBetween(
        { top: 300, left: 100, width: 320, height: 180 },
        { top: 0, left: 100, width: 320, height: 40 },
      ),
    ).not.toBeNull();
    expect(
      arrowBetween(
        { top: 0, left: 0, width: 100, height: 100 },
        { top: 0, left: 0, width: 100, height: 100 },
      ),
    ).toBeNull();
  });
});

describe("tour layout eligibility", () => {
  let width: number;
  const listeners = new Set<() => void>();
  const resize = (next: number) =>
    act(() => {
      width = next;
      for (const listener of listeners) listener();
    });
  beforeEach(() => {
    version = 0;
    width = 390;
    listeners.clear();
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return query.includes("max-width") && width <= Number(query.match(/([\d.]+)px/)?.[1]);
      },
      media: query,
      addEventListener(_event: string, listener: () => void) {
        listeners.add(listener);
      },
      removeEventListener(_event: string, listener: () => void) {
        listeners.delete(listener);
      },
    }));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.matches("nav, form, section, button, a, h2") ? new DOMRect(20, 50, 100, 40) : new DOMRect();
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("skips automatic and requested tours on mobile without saving, then auto-starts at desktop width", async () => {
    show();
    act(() => requestWalkthrough());
    await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));
    expect(document.querySelector("[data-walkthrough-layer]")).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(version).toBe(0);
    resize(768);
    await screen.findByRole("dialog", { name: /Spaces, step 1 of 6/ }, LATE);
    expect(save).not.toHaveBeenCalled();
  });

  it("cancels a pending automatic open on folding", async () => {
    width = 1024;
    show();
    resize(390);
    await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));
    expect(document.querySelector("[data-walkthrough-layer]")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it("removes a running spotlight on folding, restores drawer intent and leaves the tour for desktop", async () => {
    width = 900;
    render(
      <MotionProvider>
        <LayoutTour />
      </MotionProvider>,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Prepare" }));
    await screen.findByRole("dialog", { name: /Spaces/ }, LATE);
    expect(document.querySelectorAll("[data-walkthrough-band]")).toHaveLength(4);
    expect(screen.getByTestId("drawer-state")).toHaveTextContent("false:false:widgets");
    resize(390);
    expect(document.querySelector("[data-walkthrough-layer]")).toBeNull();
    expect(screen.getByTestId("drawer-state")).toHaveTextContent("false:true:widgets");
    expect(save).not.toHaveBeenCalled();
    resize(900);
    await screen.findByRole("dialog", { name: /Spaces/ }, LATE);
    await userEvent.setup().click(screen.getByRole("button", { name: "Skip" }));
    expect(save).toHaveBeenCalledWith({ walkthroughVersion: WALKTHROUGH_VERSION });
  });
});

function LayoutTour() {
  const layout = useFrameLayout("usr_tour_test");
  return (
    <>
      <button
        type="button"
        onClick={() => {
          layout.setStatsOpen(true);
          layout.page.setId("widgets");
        }}
      >
        Prepare
      </button>
      <span data-testid="drawer-state">
        {String(layout.navOpen)}:{String(layout.statsOpen)}:{layout.page.id}
      </span>
      <nav aria-label="Spaces">
        <a href="/spaces/example">Space</a>
      </nav>
      <Walkthrough layout={layout} />
    </>
  );
}

describe("mobile tour safe viewport placement", () => {
  it("keeps the card clear of the target, notch, home indicator and landscape insets", () => {
    for (const bounds of [
      { top: 47, left: 12, right: 308, bottom: 534 },
      { top: 12, left: 47, right: 797, bottom: 356 },
    ]) {
      for (const target of [
        { top: bounds.top + 12, left: bounds.left, width: 44, height: 44 },
        { top: bounds.bottom - 56, left: bounds.right - 44, width: 44, height: 44 },
      ]) {
        const position = placeMobileCard(target, { width: 296, height: 220 }, bounds);
        expect(position).not.toBeNull();
        if (!position) continue;
        const height = Math.min(220, position.maxHeight);
        expect(position.left).toBeGreaterThanOrEqual(bounds.left);
        expect(position.left + 296).toBeLessThanOrEqual(bounds.right);
        expect(position.top).toBeGreaterThanOrEqual(bounds.top);
        expect(position.top + height).toBeLessThanOrEqual(bounds.bottom);
        expect(position.top >= target.top + target.height || position.top + height <= target.top).toBe(true);
      }
    }
  });
  it("declines an impossible layout instead of covering the target", () => {
    expect(
      placeMobileCard(
        { top: 30, left: 0, width: 320, height: 250 },
        { width: 296, height: 200 },
        { top: 12, left: 12, right: 308, bottom: 300 },
      ),
    ).toBeNull();
  });
});
