// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Turnpanel } from "./client.js";
import { setTurnpanel } from "./current.js";
import { type Loadable, shareEqual, useAction, useDb, useQuery, useStorage } from "./react.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Row = { id: number; title: string };

/** A host with a table of rows, a storage key and the change events an app gets. */
function fakeHost() {
  const listeners = new Map<string, Set<() => void>>();
  let rows: Row[] = [{ id: 1, title: "Seed potatoes" }];
  const stored = new Map<string, unknown>();
  const gates: (() => void)[] = [];
  let gated = false;
  const later = <T>(value: () => T) =>
    new Promise<T>((resolve) => {
      if (gated) gates.push(() => resolve(value()));
      else resolve(value());
    });
  const host = {
    db: { query: vi.fn(() => later(() => rows.map((r) => ({ ...r })))) },
    storage: {
      get: vi.fn((key: string) => later(() => stored.get(key))),
      set: vi.fn(async (key: string, value: unknown) => {
        stored.set(key, value);
      }),
    },
    call: vi.fn(async () => ({ at: Date.now() })),
    subscribe: (topic: string, listener: () => void) => {
      if (!listeners.has(topic)) listeners.set(topic, new Set());
      listeners.get(topic)?.add(listener);
      return () => listeners.get(topic)?.delete(listener);
    },
  };
  setTurnpanel(host as unknown as Turnpanel);
  return {
    host,
    setRows(next: Row[]) {
      rows = next;
    },
    stored,
    emit: (topic: string) => {
      for (const l of listeners.get(topic) ?? []) l();
    },
    /** Hold loads until released, to put them in a chosen order. */
    gate(on: boolean) {
      gated = on;
    },
    release: () => {
      for (const g of gates.splice(0)) g();
    },
  };
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const settle = () => act(async () => {});

describe("useDb", () => {
  it("shows loading only before the first answer, and keeps the page in place on each change", async () => {
    const h = fakeHost();
    const seen: { loading: boolean; refreshing: boolean; titles: string[] }[] = [];
    let mounts = 0;
    function Field() {
      useState(() => {
        mounts += 1;
        return 0;
      });
      return createElement("input", { "aria-label": "Note" });
    }
    function App() {
      const { value: rows, loading, refreshing } = useDb<Row>("select id, title from items");
      seen.push({ loading, refreshing, titles: (rows ?? []).map((r) => r.title) });
      // The pattern the skill warns against: a whole-page skeleton whenever `loading`.
      if (loading) return createElement("p", { className: "tp-skeleton" });
      return createElement(
        "main",
        null,
        createElement(Field),
        createElement(
          "ul",
          null,
          (rows ?? []).map((r) => createElement("li", { key: r.id }, r.title)),
        ),
      );
    }
    act(() => root.render(createElement(App)));
    await settle();
    expect(container.querySelector(".tp-skeleton")).toBeNull();
    const input = container.querySelector("input") as HTMLInputElement;
    input.focus();
    input.value = "half typed";
    const first = container.querySelector("li");

    h.setRows([
      { id: 2, title: "Onion sets" },
      { id: 1, title: "Seed potatoes" },
    ]);
    act(() => h.emit("db.changed"));
    await settle();

    expect(seen.filter((s) => s.loading)).toHaveLength(1);
    expect(seen.some((s) => s.refreshing)).toBe(true);
    expect(container.querySelector(".tp-skeleton")).toBeNull();
    // The same input, still focused and holding what was typed; the unchanged row is the same element.
    expect(container.querySelector("input")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("half typed");
    expect(mounts).toBe(1);
    expect([...container.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "Onion sets",
      "Seed potatoes",
    ]);
    expect(container.querySelectorAll("li")[1]).toBe(first);
  });

  it("keeps the same rows when a refresh brings nothing new", async () => {
    const h = fakeHost();
    const values: (Row[] | undefined)[] = [];
    function App() {
      const { value } = useDb<Row>("select id, title from items");
      values.push(value);
      return null;
    }
    act(() => root.render(createElement(App)));
    await settle();
    act(() => h.emit("db.changed"));
    await settle();
    const loaded = values.filter(Boolean);
    expect(loaded.length).toBeGreaterThan(1);
    expect(new Set(loaded).size).toBe(1);
  });

  it("keeps the last rows while new arguments load, without going back to loading", async () => {
    const h = fakeHost();
    const states: Loadable<Row[]>[] = [];
    let setQuery: (q: string) => void = () => {};
    function App() {
      const [q, set] = useState("a");
      setQuery = set;
      const r = useDb<Row>("select id, title from items where title like ?", [q]);
      states.push(r);
      return null;
    }
    act(() => root.render(createElement(App)));
    await settle();
    h.gate(true);
    act(() => setQuery("ab"));
    const during = states.at(-1) as Loadable<Row[]>;
    expect(during.loading).toBe(false);
    expect(during.refreshing).toBe(true);
    expect(during.value?.[0]?.title).toBe("Seed potatoes");
    h.release();
    await settle();
    expect(states.at(-1)?.refreshing).toBe(false);
  });
});

describe("useQuery", () => {
  it("polls every few seconds while shown and pauses while hidden", async () => {
    vi.useFakeTimers();
    const h = fakeHost();
    function App() {
      useQuery("people.myProfile" as never, {} as never, { every: 1000 });
      return null;
    }
    act(() => root.render(createElement(App)));
    await settle();
    expect(h.host.call).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) await act(async () => vi.advanceTimersByTime(1000));
    expect(h.host.call).toHaveBeenCalledTimes(4);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    for (let i = 0; i < 3; i++) await act(async () => vi.advanceTimersByTime(1000));
    expect(h.host.call).toHaveBeenCalledTimes(4);
    hidden.mockReturnValue(false);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(h.host.call).toHaveBeenCalledTimes(5);
  });
});

describe("useStorage", () => {
  it("doesn't put an older value back under the person's typing", async () => {
    const h = fakeHost();
    let value = "";
    let set: (v: string) => Promise<void> = async () => {};
    function App() {
      const [v, s] = useStorage("note", "");
      value = v;
      set = s;
      return null;
    }
    act(() => root.render(createElement(App)));
    await settle();
    // The first write's change event starts a load that answers only after the second write.
    h.gate(true);
    await act(async () => {
      await set("1");
      h.emit("storage.changed");
    });
    h.gate(false);
    await act(async () => {
      await set("12");
    });
    h.stored.set("note", "1");
    await act(async () => h.release());
    expect(value).toBe("12");
    // A load that started after the last write is the truth again, such as someone else's change.
    h.stored.set("note", "from elsewhere");
    act(() => h.emit("storage.changed"));
    await settle();
    expect(value).toBe("from elsewhere");
  });
});

describe("shareEqual", () => {
  it("reuses equal parts of the previous answer and matches rows by id", () => {
    const a = { id: 1, title: "A" };
    const b = { id: 2, title: "B" };
    const previous = [a, b];
    expect(
      shareEqual(previous, [
        { id: 1, title: "A" },
        { id: 2, title: "B" },
      ]),
    ).toBe(previous);
    const next = shareEqual(previous, [
      { id: 3, title: "C" },
      { id: 1, title: "A" },
      { ...b, title: "B2" },
    ]);
    expect(next).not.toBe(previous);
    expect(next[1]).toBe(a);
    expect(next[2]).toEqual({ id: 2, title: "B2" });
    expect(shareEqual({ n: 1 }, { n: 1, m: 2 })).toEqual({ n: 1, m: 2 });
    expect(shareEqual(undefined, 5)).toBe(5);
  });
});

describe("widget actions and pushed usage", () => {
  it("reloads after its action and pushed events, keeping the value, focus and last good data on error", async () => {
    const h = fakeHost();
    let used = 10;
    let fail = false;
    h.host.call.mockImplementation(async () => {
      if (fail) throw new Error("Temporarily unavailable");
      return { at: used };
    });
    let action: ReturnType<typeof useAction<void, void>>;
    let query!: Loadable<{ at: number }>;
    function Widget() {
      const read = useQuery("harnesses.usage", {});
      // The fake host deliberately gives a small payload so this test can follow value changes.
      query = read as unknown as Loadable<{ at: number }>;
      action = useAction(async () => {
        used = 20;
      }, [read]);
      return createElement("input", { defaultValue: "Keep this note" });
    }
    await act(async () => root.render(createElement(Widget)));
    const input = container.querySelector("input");
    input?.focus();
    await act(async () => {
      await action.run();
    });
    expect(query.value).toEqual({ at: 20 });
    used = 35;
    await act(async () => h.emit("usage.changed"));
    expect(query.value).toEqual({ at: 35 });
    used = 50;
    await act(async () => h.emit("account.changed"));
    expect(query.value).toEqual({ at: 50 });
    fail = true;
    await act(async () => h.emit("usage.changed"));
    expect(query.value).toEqual({ at: 50 });
    expect(query.error?.message).toBe("Temporarily unavailable");
    expect(query.loading).toBe(false);
    expect(container.querySelector("input")).toBe(input);
    expect(document.activeElement).toBe(input);
  });
});
