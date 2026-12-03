import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppVisibility,
  evictions,
  useAppVisible,
  useWarm,
  WARM_APP_LIMIT,
  WARM_IDLE_MS,
  WarmApps,
} from "./warm";

const entry = (lastUsed: number, shown = 0) => ({ lastUsed, shown, holders: 1 });

describe("which warm apps go", () => {
  it("keeps up to the limit, letting the least recently used hidden ones go first", () => {
    const entries = new Map([
      ["a", entry(10)],
      ["b", entry(30)],
      ["c", entry(20)],
      ["d", entry(40, 1)],
    ]);
    expect(evictions(entries, 50, 2)).toEqual(["a", "c"]);
    expect(evictions(entries, 50, 4)).toEqual([]);
  });

  it("never lets a shown one go, even past the limit", () => {
    const entries = new Map([
      ["a", entry(10, 1)],
      ["b", entry(20, 1)],
      ["c", entry(30)],
    ]);
    expect(evictions(entries, 50, 1)).toEqual(["c"]);
  });

  it("lets one go that has been hidden for the idle time, however few there are", () => {
    const entries = new Map([
      ["a", entry(0)],
      ["b", entry(0, 1)],
    ]);
    expect(evictions(entries, WARM_IDLE_MS - 1)).toEqual([]);
    expect(evictions(entries, WARM_IDLE_MS)).toEqual(["a"]);
  });

  it("keeps five by default and lets a hidden one go after half an hour", () => {
    expect(WARM_APP_LIMIT).toBe(5);
    expect(WARM_IDLE_MS).toBe(30 * 60_000);
  });
});

describe("the warm record", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("shares one entry between holders of a key and lets it go when the last one does", () => {
    const store = new WarmApps(3, 1_000, () => Date.now());
    const one = store.hold("page:a", true);
    const two = store.hold("page:a", false);
    expect(store.keys()).toEqual(["page:a"]);
    one();
    one();
    expect(store.has("page:a")).toBe(true);
    two();
    expect(store.has("page:a")).toBe(false);
  });

  it("lets the least recently used hidden one go when another comes past the limit", () => {
    const store = new WarmApps(2, 60_000, () => Date.now());
    const a = store.hold("a", true);
    vi.advanceTimersByTime(10);
    a();
    store.hold("a", false);
    vi.advanceTimersByTime(10);
    store.hold("b", false);
    vi.advanceTimersByTime(10);
    store.hold("c", true);
    expect(store.keys()).toEqual(["b", "c"]);
  });

  it("lets a hidden one go once it has been idle long enough, telling its holders", () => {
    const store = new WarmApps(5, 60_000, () => Date.now());
    const heard = vi.fn();
    store.subscribe(heard);
    store.hold("shown", true);
    store.hold("hidden", false);
    heard.mockClear();
    vi.advanceTimersByTime(59_000);
    expect(store.has("hidden")).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(store.has("hidden")).toBe(false);
    expect(store.has("shown")).toBe(true);
    expect(heard).toHaveBeenCalled();
  });

  it("is held by a component while it is mounted, and says when it has been let go", () => {
    const store = new WarmApps(1, 60_000, () => Date.now());
    function Holder({ id, shown }: { id: string; shown: boolean }) {
      return <span>{`${id} ${useWarm(id, shown, store) ? "warm" : "cold"}`}</span>;
    }
    const { rerender, unmount } = render(<Holder id="a" shown />);
    expect(screen.getByText("a warm")).toBeInTheDocument();
    rerender(<Holder id="a" shown={false} />);
    expect(screen.getByText("a warm")).toBeInTheDocument();
    act(() => {
      store.hold("b", true);
    });
    expect(screen.getByText("a cold")).toBeInTheDocument();
    unmount();
    expect(store.keys()).toEqual(["b"]);
  });
});

describe("AppVisibility", () => {
  function Probe() {
    return <span>{useAppVisible() ? "seen" : "hidden"}</span>;
  }

  it("is seen by default, and hidden when any place around it hides it", () => {
    const { rerender } = render(<Probe />);
    expect(screen.getByText("seen")).toBeInTheDocument();
    rerender(
      <AppVisibility visible={false}>
        <AppVisibility visible>
          <Probe />
        </AppVisibility>
      </AppVisibility>,
    );
    expect(screen.getByText("hidden")).toBeInTheDocument();
    rerender(
      <AppVisibility visible>
        <AppVisibility visible>
          <Probe />
        </AppVisibility>
      </AppVisibility>,
    );
    expect(screen.getByText("seen")).toBeInTheDocument();
  });
});
