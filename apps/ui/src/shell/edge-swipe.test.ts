import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  type EdgeSwipeOptions,
  type EdgeSwipeSides,
  forwardEdgeSwipe,
  panelProgress,
  snapTarget,
  stripPosition,
  useEdgeSwipe,
  watchEdgeSwipeSides,
} from "./edge-swipe";

describe("the right drawer as a pager", () => {
  it("slides the drawer over the main window during the first step, then holds it still", () => {
    expect(panelProgress(0, 2)).toBe(0);
    expect(panelProgress(0.5, 2)).toBe(0.5);
    expect(panelProgress(1, 2)).toBe(1);
    expect(panelProgress(1.6, 2)).toBe(1);
    expect(panelProgress(2, 2)).toBe(1);
  });

  it("shows the stretch of a spring that overshoots the last page, and only there", () => {
    expect(panelProgress(2.05, 2)).toBeCloseTo(1.05);
    expect(panelProgress(1.05, 1)).toBeCloseTo(1.05);
  });

  it("moves the pages inside the drawer only after the drawer is in", () => {
    expect(stripPosition(0.4, 2)).toBe(0);
    expect(stripPosition(1, 2)).toBe(0);
    expect(stripPosition(1.5, 2)).toBeCloseTo(0.5);
    expect(stripPosition(2, 2)).toBe(1);
    expect(stripPosition(2.3, 2)).toBe(1);
  });
});

describe("where a released swipe settles", () => {
  it("opens the first page from the main window past about a third of the way, or on a fling", () => {
    expect(snapTarget(0, 0.2, 0, 2)).toBe(0);
    expect(snapTarget(0, 0.4, 0, 2)).toBe(1);
    expect(snapTarget(0, 0.1, 0.8, 2)).toBe(1);
  });

  it("goes on to the next page the same way, one at a time", () => {
    expect(snapTarget(1, 1.2, 0, 2)).toBe(1);
    expect(snapTarget(1, 1.5, 0, 2)).toBe(2);
    expect(snapTarget(1, 1.1, 0.8, 2)).toBe(2);
    // A hard fling still moves one page, not two.
    expect(snapTarget(1, 1.9, 2, 3)).toBe(2);
  });

  it("goes back a page, to the main window from the first", () => {
    expect(snapTarget(2, 1.5, 0, 2)).toBe(1);
    expect(snapTarget(2, 1.9, 0, 2)).toBe(2);
    expect(snapTarget(1, 0.5, 0, 2)).toBe(0);
    expect(snapTarget(1, 0.95, -0.8, 2)).toBe(0);
  });

  it("never settles outside the pages", () => {
    expect(snapTarget(2, 2, 0.8, 2)).toBe(2);
    expect(snapTarget(0, 0, -0.8, 2)).toBe(0);
  });
});

describe("a swipe relayed from an app's frame", () => {
  const options = (over: Partial<EdgeSwipeOptions> = {}): EdgeSwipeOptions => ({
    openLeft: vi.fn(),
    openRight: vi.fn(),
    closeLeft: vi.fn(),
    closeRight: vi.fn(),
    leftOpen: false,
    rightOpen: false,
    rightPages: 2,
    rightPage: 0,
    setRightPage: vi.fn(),
    leftEnabled: true,
    rightEnabled: true,
    ...over,
  });
  const drag = (from: number, to: number) => {
    act(() => forwardEdgeSwipe("start", from, 300));
    for (let i = 1; i <= 8; i++) act(() => forwardEdgeSwipe("move", from + ((to - from) * i) / 8, 302));
    act(() => forwardEdgeSwipe("end", 0, 0));
  };

  it.each([
    [false, false, 24, 224, "openLeft"],
    [false, false, 1000, 800, "openRight"],
    [true, true, 24, 224, "openLeft"],
    [true, true, 1000, 800, "openRight"],
    [true, true, 224, 24, "closeLeft"],
    [true, true, 800, 1000, "closeRight"],
  ] as const)(
    "docked columns map swipes without painting drawers (%s %s %i %i %s)",
    (leftOpen, rightOpen, from, to, action) => {
      const o = options({ docked: true, leftOpen, rightOpen });
      const { result, unmount } = renderHook(() => useEdgeSwipe(o));
      drag(from, to);
      expect(o[action]).toHaveBeenCalledOnce();
      expect(result.current.leftVisible).toBe(false);
      expect(result.current.rightVisible).toBe(false);
      expect(o.setRightPage).not.toHaveBeenCalled();
      unmount();
    },
  );

  it("leaves horizontal content and the system edge alone with both docked columns open", () => {
    const o = options({ docked: true, leftOpen: true, rightOpen: true });
    const { unmount } = renderHook(() => useEdgeSwipe(o));
    const content = document.createElement("div");
    content.style.overflowX = "auto";
    Object.defineProperties(content, { scrollWidth: { value: 900 }, clientWidth: { value: 200 } });
    content.scrollLeft = 200;
    document.body.append(content);
    const send = (type: string, x: number) =>
      act(() =>
        content.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches: type === "touchend" ? [] : [{ clientX: x, clientY: 200 } as Touch],
          }),
        ),
      );
    send("touchstart", 200);
    send("touchmove", 100);
    send("touchend", 100);
    content.style.overflowX = "visible";
    send("touchstart", 2);
    send("touchmove", 202);
    send("touchend", 202);
    expect(o.openLeft).not.toHaveBeenCalled();
    expect(o.openRight).not.toHaveBeenCalled();
    expect(o.closeLeft).not.toHaveBeenCalled();
    expect(o.closeRight).not.toHaveBeenCalled();
    content.remove();
    unmount();
  });

  it.each(["separator", "slider"])("leaves %s drags to their owner", (role) => {
    const o = options({ docked: true, leftOpen: true, rightOpen: true });
    const { unmount } = renderHook(() => useEdgeSwipe(o));
    const handle = document.createElement("div");
    handle.setAttribute("role", role);
    if (role === "slider") handle.setAttribute("data-no-swipe", "");
    const child = document.createElement("span");
    handle.append(child);
    document.body.append(handle);
    for (const [from, to] of [
      [312, 212],
      [768, 868],
    ]) {
      for (const [type, x] of [
        ["touchstart", from],
        ["touchmove", to],
        ["touchend", to],
      ] as const) {
        act(() =>
          child.dispatchEvent(
            new TouchEvent(type, {
              bubbles: true,
              cancelable: true,
              touches: type === "touchend" ? [] : [{ clientX: x, clientY: 200 } as Touch],
            }),
          ),
        );
      }
    }
    expect(o.closeLeft).not.toHaveBeenCalled();
    expect(o.closeRight).not.toHaveBeenCalled();
    handle.remove();
    unmount();
  });

  it("leaves browser canvas and ancestor-owned pointer drags alone", () => {
    const o = options({ docked: true, leftOpen: true, rightOpen: true });
    const { unmount } = renderHook(() => useEdgeSwipe(o));
    const surface = document.createElement("div");
    const canvas = document.createElement("canvas");
    surface.append(canvas);
    document.body.append(surface);
    const computed = window.getComputedStyle;
    // jsdom has no stylesheet touch-action support; supply the browser's computed value.
    const styles = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((el) => Object.assign(computed(el), el === surface ? { touchAction: "none" } : {}));
    for (const [from, to] of [
      [200, 100],
      [800, 900],
    ]) {
      for (const [type, x] of [
        ["touchstart", from],
        ["touchmove", to],
        ["touchend", to],
      ] as const) {
        act(() =>
          canvas.dispatchEvent(
            new TouchEvent(type, {
              bubbles: true,
              cancelable: true,
              touches: type === "touchend" ? [] : [{ clientX: x, clientY: 200 } as Touch],
            }),
          ),
        );
      }
    }
    expect(o.closeLeft).not.toHaveBeenCalled();
    expect(o.closeRight).not.toHaveBeenCalled();
    styles.mockRestore();
    surface.remove();
    unmount();
  });

  it("allows true edge swipes in installed mode", () => {
    Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    const o = options({ docked: true });
    const { unmount } = renderHook(() => useEdgeSwipe(o));
    const send = (type: string, x: number) =>
      act(() =>
        document.body.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            touches: type === "touchend" ? [] : [{ clientX: x, clientY: 200 } as Touch],
          }),
        ),
      );
    send("touchstart", 2);
    send("touchmove", 202);
    send("touchend", 202);
    expect(o.openLeft).toHaveBeenCalledOnce();
    Reflect.deleteProperty(navigator, "standalone");
    unmount();
  });

  it("cancels a swipe when folding changes mode before release", () => {
    const o = options({ docked: true });
    const { rerender, unmount } = renderHook(({ docked }) => useEdgeSwipe({ ...o, docked }), {
      initialProps: { docked: true },
    });
    act(() => forwardEdgeSwipe("start", 24, 300));
    act(() => forwardEdgeSwipe("move", 224, 300));
    rerender({ docked: false });
    act(() => forwardEdgeSwipe("end", 0, 0));
    expect(o.openLeft).not.toHaveBeenCalled();
    unmount();
  });

  it("opens the left drawer from the left edge and the right one from the right edge, like a touch would", async () => {
    const o = options();
    const { unmount } = renderHook(() => useEdgeSwipe(o));
    drag(4, 300);
    await waitFor(() => expect(o.openLeft).toHaveBeenCalled(), { timeout: 3000 });
    expect(o.openRight).not.toHaveBeenCalled();
    drag(window.innerWidth - 4, window.innerWidth - 300);
    await waitFor(() => expect(o.openRight).toHaveBeenCalled(), { timeout: 3000 });
    unmount();
  });

  it("opens the drawers from a swipe forwarded from the middle of a frame, not only its edges", async () => {
    const o = options();
    const { unmount } = renderHook(() => useEdgeSwipe(o));
    const mid = Math.round(window.innerWidth / 2);
    drag(mid - 100, mid + 200);
    await waitFor(() => expect(o.openLeft).toHaveBeenCalled(), { timeout: 3000 });
    drag(mid + 100, mid - 200);
    await waitFor(() => expect(o.openRight).toHaveBeenCalled(), { timeout: 3000 });
    unmount();
  });

  it("closes an open drawer when swiped back", async () => {
    const o = options({ leftOpen: true });
    const { unmount } = renderHook(() => useEdgeSwipe(o));
    drag(300, 4);
    await waitFor(() => expect(o.closeLeft).toHaveBeenCalled(), { timeout: 3000 });
    unmount();
  });

  it("does nothing where the drawers are permanent columns", async () => {
    const o = options({ leftEnabled: false, rightEnabled: false });
    const { result, unmount } = renderHook(() => useEdgeSwipe(o));
    drag(4, 300);
    expect(result.current.dragging).toBe(false);
    expect(result.current.leftVisible).toBe(false);
    unmount();
  });

  it("tells frames which edges have a drawer, and that none do once the drawers are gone", () => {
    const seen: EdgeSwipeSides[] = [];
    const stop = watchEdgeSwipeSides((s) => seen.push(s));
    const { rerender, unmount } = renderHook((o: EdgeSwipeOptions) => useEdgeSwipe(o), {
      initialProps: options({ leftEnabled: false, rightEnabled: true }),
    });
    expect(seen.at(-1)).toEqual({ left: false, right: true });
    // With the pager open a swipe right from the left edge goes back toward the main window.
    rerender(options({ leftEnabled: false, rightEnabled: true, rightOpen: true }));
    expect(seen.at(-1)).toEqual({ left: true, right: true });
    unmount();
    expect(seen.at(-1)).toEqual({ left: false, right: false });
    stop();
  });
});
