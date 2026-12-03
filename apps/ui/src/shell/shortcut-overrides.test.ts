import { afterEach, describe, expect, it } from "vitest";
import {
  applyShortcutOverrides,
  bindingFromEvent,
  bindingTakenBy,
  defaultKeys,
  loadShortcutOverrides,
  saveShortcutOverrides,
  shortcut,
  shortcutFor,
} from "./shortcuts";

afterEach(() => {
  saveShortcutOverrides({});
  window.localStorage.clear();
});

const press = (init: Partial<KeyboardEvent> & { key: string; code?: string }) =>
  ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init }) as KeyboardEvent;

describe("shortcut overrides", () => {
  it("rebinds an entry, so the key handler follows", () => {
    saveShortcutOverrides({ newJob: ["Mod+Shift+J"] });
    expect(shortcut("newJob").keys).toEqual(["Mod+Shift+J"]);
    const e = press({ key: "J", code: "KeyJ", ctrlKey: true, shiftKey: true });
    expect(shortcutFor(e, false, false)).toBe("newJob");
    // The old chord no longer does it.
    expect(shortcutFor(press({ key: "n", code: "KeyN", ctrlKey: true }), false, false)).toBeNull();
  });

  it("leaves an entry unbound with an empty list", () => {
    saveShortcutOverrides({ archiveJob: [] });
    expect(shortcut("archiveJob").keys).toEqual([]);
  });

  it("remembers overrides in this browser and ignores junk", () => {
    saveShortcutOverrides({ help: ["Mod+H"] });
    expect(loadShortcutOverrides()).toEqual({ help: ["Mod+H"] });
    window.localStorage.setItem("turnpanel.ui.shortcuts", JSON.stringify({ nope: "Mod+X", help: 3 }));
    expect(loadShortcutOverrides()).toEqual({});
    window.localStorage.setItem("turnpanel.ui.shortcuts", "not json");
    expect(loadShortcutOverrides()).toEqual({});
  });

  it("loads legacy bindings and lets a saved binding take precedence over a new default", () => {
    window.localStorage.setItem("turnpanel.ui.shortcuts", JSON.stringify({ newJob: "Alt+S", help: "" }));
    const overrides = loadShortcutOverrides();
    expect(overrides).toEqual({ newJob: ["Alt+S"], help: [] });
    applyShortcutOverrides(overrides);
    expect(shortcut("spaceSearch").keys).toEqual([]);
    expect(shortcutFor(press({ key: "s", code: "KeyS", altKey: true }), false, false)).toBe("newJob");
  });

  it("goes back to the defaults when the overrides are cleared", () => {
    saveShortcutOverrides({ help: ["Mod+H"] });
    applyShortcutOverrides({});
    expect(shortcut("help").keys).toEqual(defaultKeys("help"));
  });

  it("finds which entry already has a binding", () => {
    expect(bindingTakenBy("Mod+K", "newJob")?.id).toBe("palette");
    expect(bindingTakenBy("Mod+K", "palette")).toBeUndefined();
  });

  it("records a key press as a binding and wants Command, Control or Alt", () => {
    expect(bindingFromEvent(press({ key: "j", code: "KeyJ", metaKey: true, shiftKey: true }), true)).toEqual({
      kind: "shortcut",
      binding: "Mod+Shift+J",
    });
    expect(bindingFromEvent(press({ key: "j", code: "KeyJ" }), true)).toEqual({ kind: "needModifier" });
    expect(bindingFromEvent(press({ key: "k", code: "KeyK", ctrlKey: true }), false)).toEqual({
      kind: "shortcut",
      binding: "Mod+K",
    });
  });
});
