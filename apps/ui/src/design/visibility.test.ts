import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePageVisibilityClass, useVisibleNow, useVisibleTick } from "./visibility";

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("visibility helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
    setVisibility("visible");
    document.documentElement.classList.remove("page-hidden");
  });

  it("toggles page-hidden on documentElement with visibilitychange", () => {
    const { unmount } = renderHook(() => usePageVisibilityClass());
    expect(document.documentElement.classList.contains("page-hidden")).toBe(false);
    act(() => setVisibility("hidden"));
    expect(document.documentElement.classList.contains("page-hidden")).toBe(true);
    act(() => setVisibility("visible"));
    expect(document.documentElement.classList.contains("page-hidden")).toBe(false);
    act(() => setVisibility("hidden"));
    unmount();
    expect(document.documentElement.classList.contains("page-hidden")).toBe(false);
  });

  it("pauses useVisibleNow updates while hidden and catches up on return", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(10_000);
    const { result } = renderHook(() => useVisibleNow(true, 1000));
    expect(result.current).toBe(10_000);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(11_000);

    act(() => setVisibility("hidden"));
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    // Still at last visible reading while hidden.
    expect(result.current).toBe(11_000);

    act(() => setVisibility("visible"));
    expect(result.current).toBe(16_000);
  });

  it("skips useVisibleTick while hidden or inactive", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { result, rerender } = renderHook(({ active }) => useVisibleTick(active, 1000), {
      initialProps: { active: true },
    });
    expect(result.current).toBe(0);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current).toBe(2);

    act(() => setVisibility("hidden"));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(result.current).toBe(2);

    act(() => setVisibility("visible"));
    rerender({ active: false });
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(result.current).toBe(2);
  });
});
