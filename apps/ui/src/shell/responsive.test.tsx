import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionProvider } from "../motion";
import { Frame } from "./Frame";
import { useFrameLayout } from "./frame-layout";
import { useMedia } from "./persist";

let width = 390;
let queries: Map<string, EventTarget>;
let viewport: EventTarget;
let orientation: EventTarget;

beforeEach(() => {
  localStorage.clear();
  width = 390;
  queries = new Map();
  viewport = new EventTarget();
  orientation = new EventTarget();
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("screen", { orientation });
  vi.stubGlobal("matchMedia", (query: string) => {
    let target = queries.get(query);
    if (!target) {
      target = new EventTarget();
      queries.set(query, target);
    }
    return {
      get matches() {
        const max = /max-width: ([\d.]+)px/.exec(query)?.[1];
        return max ? width <= Number(max) : query === "(pointer: coarse)";
      },
      media: query,
      addEventListener: (...args: Parameters<EventTarget["addEventListener"]>) =>
        target.addEventListener(...args),
      removeEventListener: (...args: Parameters<EventTarget["removeEventListener"]>) =>
        target.removeEventListener(...args),
    };
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const resize = (next: number, target: EventTarget = window, event = "resize") => {
  act(() => {
    width = next;
    target.dispatchEvent(new Event(event));
    if (event === "change" && [...queries.values()].includes(target)) {
      for (const [query, media] of queries) {
        if (query.includes("max-width")) media.dispatchEvent(new Event("change"));
      }
    }
  });
};

describe("viewport layout on touch screens", () => {
  it.each([390, 767, 768, 960, 961, 1023, 1024, 1180, 1440])(
    "chooses columns at %ipx independently of coarse input",
    (size) => {
      width = size;
      const { result } = renderHook(() => useFrameLayout("person_test"));
      expect(result.current.belowMd).toBe(size < 768);
      expect(result.current.recentsCollapsed).toBe(false);
    },
  );

  it.each(["resize", "orientationchange", "visualViewport", "screen", "media", "segments", "spanning"])(
    "switches live on %s without changing sidebar choices or page",
    (source) => {
      const { result } = renderHook(() => useFrameLayout("person_test"));
      act(() => {
        result.current.page.setId("widgets");
        result.current.toggleRight();
      });
      expect(result.current.statsOpen).toBe(true);
      const target =
        source === "visualViewport"
          ? viewport
          : source === "screen"
            ? orientation
            : source === "media"
              ? queries.get("(max-width: 767.98px)")
              : source === "segments"
                ? queries.get("(horizontal-viewport-segments: 2)")
                : source === "spanning"
                  ? queries.get("(spanning: single-fold-vertical)")
                  : window;
      if (!target) throw new Error("Missing viewport listener");
      const event = ["screen", "media", "segments", "spanning"].includes(source)
        ? "change"
        : source === "orientationchange"
          ? "orientationchange"
          : "resize";
      resize(1024, target, event);
      expect(result.current.belowMd).toBe(false);
      expect(result.current.recentsCollapsed).toBe(false);
      expect(result.current.statsOpen).toBe(true);
      expect(result.current.page.id).toBe("widgets");
      resize(390, target, event);
      expect(result.current.belowMd).toBe(true);
      expect(result.current.statsOpen).toBe(true);
      expect(result.current.page.id).toBe("widgets");
    },
  );

  it("preserves navigation drawer intent across the tablet overlay and docked forms", () => {
    const { result } = renderHook(() => useFrameLayout("person_test"));
    act(() => result.current.toggleLeft());
    for (const size of [820, 1024, 820, 390]) {
      resize(size);
      expect(result.current.navOpen).toBe(true);
      expect(result.current.leftOpen).toBe(true);
    }
  });

  it.each([390, 767, 768, 820, 960, 1024])("hamburger toggles the matching state at %ipx", (size) => {
    width = size;
    const { result } = renderHook(() => useFrameLayout("person_test"));
    expect(result.current.leftOpen).toBe(true);
    act(() => result.current.toggleLeft());
    expect(result.current.leftOpen).toBe(size < 768);
    expect(result.current.navOpen).toBe(size < 768);
    act(() => result.current.toggleLeft());
    expect(result.current.leftOpen).toBe(true);
    expect(result.current.navOpen).toBe(false);
  });

  it("folds from a docked start without flashing unused drawer overlays", () => {
    width = 820;
    const { result } = renderHook(() => useFrameLayout("person_test"));
    expect(result.current.leftOpen).toBe(true);
    expect(result.current.rightOpen).toBe(true);
    resize(390);
    expect(result.current.navOpen).toBe(false);
    expect(result.current.statsOpen).toBe(false);
    expect(result.current.swipe.leftVisible).toBe(false);
    expect(result.current.swipe.rightVisible).toBe(false);
  });

  it("restores saved collapsed columns when unfolding without inheriting drawer state", () => {
    localStorage.setItem("turnpanel.ui.person_test.panelOpen", "false");
    const { result } = renderHook(() => useFrameLayout("person_test"));
    act(() => result.current.toggleLeft());
    resize(820);
    expect(result.current.leftOpen).toBe(false);
    expect(result.current.swipe.leftVisible).toBe(false);
    act(() => result.current.toggleLeft());
    expect(result.current.leftOpen).toBe(true);
    resize(390);
    expect(result.current.navOpen).toBe(true);
  });

  it("does not change layout when the visual viewport shrinks for a keyboard or pinch zoom", () => {
    width = 1024;
    const { result } = renderHook(() => useFrameLayout("person_test"));
    Object.assign(viewport, { width: 390, height: 300, scale: 2 });
    act(() => viewport.dispatchEvent(new Event("resize")));
    expect(result.current.belowMd).toBe(false);
  });

  it("keeps the same sheet, draft and scroll node across folding and rotation", () => {
    function Harness() {
      const layout = useFrameLayout("person_test");
      return (
        <Frame layout={layout} renderRail={() => null} renderPanel={() => null} renderRecents={() => null}>
          <main aria-label="Current job">
            <textarea aria-label="Draft" defaultValue="" />
          </main>
        </Frame>
      );
    }
    render(
      <MemoryRouter>
        <MotionProvider>
          <Harness />
        </MotionProvider>
      </MemoryRouter>,
    );
    const sheet = screen.getByRole("main");
    const draft = screen.getByRole("textbox");
    fireEvent.change(draft, { target: { value: "Keep this draft" } });
    sheet.scrollTop = 280;
    for (const size of [1024, 1366, 768, 390]) {
      resize(size);
      expect(screen.getByRole("textbox")).toBe(draft);
      expect(draft).toHaveValue("Keep this draft");
      expect(screen.getByRole("main")).toBe(sheet);
      expect(sheet.scrollTop).toBe(280);
    }
  });

  it("removes viewport and fold listeners on unmount", () => {
    const removeWindow = vi.spyOn(window, "removeEventListener");
    const removeViewport = vi.spyOn(viewport, "removeEventListener");
    const { unmount } = renderHook(() => useMedia("(max-width: 767.98px)"));
    const segment = queries.get("(horizontal-viewport-segments: 2)");
    if (!segment) throw new Error("Missing segment query");
    const removeSegment = vi.spyOn(segment, "removeEventListener");
    unmount();
    expect(removeWindow).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeWindow).toHaveBeenCalledWith("orientationchange", expect.any(Function));
    expect(removeViewport).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeSegment).toHaveBeenCalledWith("change", expect.any(Function));
  });
});
