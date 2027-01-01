import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acceleratorFor,
  applyShortcutOverrides,
  bindingFromEvent,
  findClashes,
  formatBinding,
  keyLabels,
  matches,
  optionTypes,
  relayedChords,
  releasesBinding,
  SHORTCUTS,
  type ShortcutDef,
  shortcut,
  shortcutFor,
} from "./shortcuts";

const key = (init: Partial<KeyboardEvent> & { key: string }) =>
  ({
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...init,
  }) as KeyboardEvent;

afterEach(() => {
  vi.unstubAllGlobals();
  applyShortcutOverrides({});
});

describe("the shortcut registry", () => {
  it("has no two entries on the same binding", () => {
    expect(findClashes()).toEqual([]);
  });

  it("notices a clash when there is one", () => {
    const twin: ShortcutDef = { ...shortcut("palette"), id: "help" };
    expect(findClashes([shortcut("palette"), twin])).toEqual([
      "palette and help share Mod+K",
      "palette and help share Mod+P",
    ]);
  });

  it("gives every entry a label and at least one binding", () => {
    for (const def of SHORTCUTS) {
      expect(def.label).not.toBe("");
      expect(def.keys.length).toBeGreaterThan(0);
    }
  });

  it("never binds a bare letter or digit, which would steal typing", () => {
    for (const def of SHORTCUTS) for (const k of def.keys) expect(k).not.toMatch(/^[A-Za-z0-9]$/);
  });
});

describe("matching", () => {
  it("treats Mod as Command on a Mac and Control elsewhere", () => {
    expect(matches(key({ key: "k", metaKey: true }), "Mod+K", true)).toBe(true);
    expect(matches(key({ key: "k", ctrlKey: true }), "Mod+K", true)).toBe(false);
    expect(matches(key({ key: "k", ctrlKey: true }), "Mod+K", false)).toBe(true);
    expect(matches(key({ key: "k", metaKey: true }), "Mod+K", false)).toBe(false);
  });

  it("is exact about the other modifiers", () => {
    expect(matches(key({ key: "k", metaKey: true, shiftKey: true }), "Mod+K", true)).toBe(false);
    expect(matches(key({ key: "L", metaKey: true, shiftKey: true }), "Mod+Shift+L", true)).toBe(true);
  });

  it("reads the physical key for digits, so Option+1 on a Mac still means 1", () => {
    expect(matches(key({ key: "¡", code: "Digit1", altKey: true }), "Alt+1", true)).toBe(true);
  });

  it("uses Alt+comma for the space panel and keeps Mod+comma for settings", () => {
    const optionComma = key({ key: "≤", code: "Comma", altKey: true });
    expect(shortcutFor(optionComma, false, true)).toBe("toggleLeft");
    expect(bindingFromEvent(optionComma, true)).toEqual({ kind: "shortcut", binding: "Alt+," });
    expect(shortcutFor(key({ key: ",", code: "Comma", ctrlKey: true }), false, false)).toBe("settings");
    expect(shortcutFor(key({ key: "b", code: "KeyB", altKey: true }), false, false)).toBeNull();
  });

  it("also opens space settings with Alt+M", () => {
    expect(shortcutFor(key({ key: "m", code: "KeyM", altKey: true }), false, false)).toBe("settings");
    expect(shortcutFor(key({ key: "µ", code: "KeyM", altKey: true }), false, true)).toBe("settings");
  });

  it("finds the entry an event triggers", () => {
    expect(shortcutFor(key({ key: "p", ctrlKey: true }), false, false)).toBe("palette");
    for (const letter of ["p", "k"])
      expect(shortcutFor(key({ key: letter, metaKey: true }), true, true)).toBe("palette");
    expect(shortcutFor(key({ key: "3", ctrlKey: true, code: "Digit3" }), false, false)).toBeNull();
    expect(shortcutFor(key({ key: "b", ctrlKey: true }), false, false)).toBe("toggleLeft");
  });

  it("leaves bare keys alone while typing, but not chords that say they work there", () => {
    expect(shortcutFor(key({ key: "?", shiftKey: true }), false, false)).toBe("help");
    expect(shortcutFor(key({ key: "?", shiftKey: true }), true, false)).toBeNull();
    expect(shortcutFor(key({ key: "k", ctrlKey: true }), true, false)).toBe("palette");
    // Ctrl+E archives the open job only outside a text control.
    expect(shortcutFor(key({ key: "e", code: "KeyE", ctrlKey: true }), true, false)).toBeNull();
    expect(shortcutFor(key({ key: "e", code: "KeyE", ctrlKey: true }), false, false)).toBe("archiveJob");
  });

  it("has no keys to step between jobs, with or without Shift", () => {
    for (const k of ["[", "]", "{", "}"]) {
      expect(shortcutFor(key({ key: k, metaKey: true }), false, true)).toBeNull();
      expect(shortcutFor(key({ key: k, metaKey: true, shiftKey: true }), false, true)).toBeNull();
      expect(shortcutFor(key({ key: k, ctrlKey: true }), false, false)).toBeNull();
    }
  });
});

describe("labels", () => {
  it("draws symbols on a Mac and words elsewhere", () => {
    expect(formatBinding("Mod+Shift+L", true)).toBe("⌘⇧L");
    expect(formatBinding("Mod+Shift+L", false)).toBe("Ctrl+Shift+L");
    expect(keyLabels("Mod+K", true)).toEqual(["⌘", "K"]);
  });
});

describe("the chords an app's page relays", () => {
  it("are every binding held with Command, Control or Alt, and no bare key", () => {
    const chords = relayedChords();
    expect(chords).toContainEqual({ binding: "Mod+.", inInput: true });
    expect(chords).toContainEqual({ binding: "Mod+B", inInput: true });
    expect(chords).toContainEqual({ binding: "Ctrl+E", inInput: false });
    expect(chords).toContainEqual({ binding: "Alt+1", inInput: true });
    expect(chords.map((c) => c.binding)).not.toContain("?");
    expect(chords.every((c) => /^(Mod|Ctrl|Alt)\+/.test(c.binding))).toBe(true);
  });

  it("follow a rebinding", () => {
    const defs: ShortcutDef[] = [
      { id: "toggleRight", label: "Right", group: "Layout", keys: ["Mod+J"], inInput: true },
      { id: "help", label: "Help", group: "Help", keys: [], inInput: false },
    ];
    expect(relayedChords(defs)).toEqual([{ binding: "Mod+J", inInput: true }]);
  });
});

describe("the dictation shortcut's keys", () => {
  const space = { key: " ", code: "Space", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true };

  it("reads the space bar as Space, so it can be bound and matched", () => {
    expect(bindingFromEvent(space, false)).toEqual({ kind: "shortcut", binding: "Mod+Shift+Space" });
    expect(matches(space, "Mod+Shift+Space", false)).toBe(true);
    expect(formatBinding("Mod+Shift+Space", true)).toBe("⌘⇧Space");
  });

  it("is released by letting go of any of its keys, modifiers included", () => {
    const up = (key: string, code = "") => ({
      key,
      code,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    });
    expect(releasesBinding(up(" ", "Space"), "Mod+Shift+Space", false)).toBe(true);
    expect(releasesBinding(up("Shift"), "Mod+Shift+Space", false)).toBe(true);
    expect(releasesBinding(up("Control"), "Mod+Shift+Space", false)).toBe(true);
    expect(releasesBinding(up("Meta"), "Mod+Shift+Space", true)).toBe(true);
    expect(releasesBinding(up("Control"), "Mod+Shift+Space", true)).toBe(false);
    expect(releasesBinding(up("a", "KeyA"), "Mod+Shift+Space", false)).toBe(false);
    expect(releasesBinding(up("Shift"), "", false)).toBe(false);
  });

  it("turns into the desktop shell's system shortcut grammar", () => {
    expect(acceleratorFor("Mod+Shift+Space")).toBe("CommandOrControl+Shift+Space");
    expect(acceleratorFor("Ctrl+Alt+D")).toBe("Control+Alt+D");
    expect(acceleratorFor("Mod+.")).toBe("CommandOrControl+.");
    expect(acceleratorFor("")).toBeNull();
    expect(acceleratorFor("D")).toBeNull();
  });
});

describe("desktop navigation", () => {
  it("requires the injected bridge, even in a standalone PWA", () => {
    Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    for (const keyName of ["1", "9", "[", "]"]) {
      expect(shortcutFor(key({ key: keyName, metaKey: true }), false, true)).toBeNull();
      expect(relayedChords().map((c) => c.binding)).not.toContain(`Mod+${keyName}`);
    }
    Reflect.deleteProperty(navigator, "standalone");
    vi.stubGlobal("__TAURI__", { core: { invoke: vi.fn() }, event: { listen: vi.fn() } });
    expect(shortcutFor(key({ key: "9", metaKey: true }), false, true)).toBe("space9");
    expect(shortcutFor(key({ key: "1", ctrlKey: true }), false, false)).toBe("space1");
    expect(shortcutFor(key({ key: "[", metaKey: true }), false, true)).toBe("previousJob");
    expect(shortcutFor(key({ key: "]", ctrlKey: true }), false, false)).toBe("nextJob");
    expect(shortcutFor(key({ key: "]", ctrlKey: true }), true, false)).toBeNull();
    expect(shortcutFor(key({ key: "]", ctrlKey: true }), true, false, true)).toBe("nextJob");
    expect(relayedChords()).toContainEqual({ binding: "Mod+]", inInput: false, emptyInput: true });
  });
});

it("keeps custom navigation bindings available in browsers while protecting reserved chords", () => {
  applyShortcutOverrides({ nextJob: ["Mod+Shift+J"], space1: ["Mod+1"] });
  expect(shortcutFor(key({ key: "J", ctrlKey: true, shiftKey: true }), false, false)).toBe("nextJob");
  expect(relayedChords()).toContainEqual({ binding: "Mod+Shift+J", inInput: false, emptyInput: true });
  expect(shortcutFor(key({ key: "1", ctrlKey: true }), false, false)).toBeNull();
  expect(relayedChords().map((c) => c.binding)).not.toContain("Mod+1");
});

it("toggles recent jobs with Option+period, by its physical key, even in the message box", () => {
  const optionPeriod = key({ key: "≥", code: "Period", altKey: true });
  expect(shortcutFor(optionPeriod, false, true)).toBe("toggleRight");
  expect(shortcutFor(optionPeriod, true, true)).toBe("toggleRight");
  expect(shortcutFor(key({ key: ".", code: "Period", altKey: true }), true, false)).toBe("toggleRight");
  expect(bindingFromEvent(optionPeriod, true)).toEqual({ kind: "shortcut", binding: "Alt+." });
  expect(shortcut("toggleRight").keys[0]).toBe("Alt+.");
});

it("starts a new job with Option+apostrophe, by its physical key, even in the message box", () => {
  const optionQuote = key({ key: "æ", code: "Quote", altKey: true });
  expect(shortcutFor(optionQuote, true, true)).toBe("newJob");
  expect(shortcutFor(key({ key: "'", code: "Quote", altKey: true }), true, false)).toBe("newJob");
  expect(relayedChords(undefined, true)).toContainEqual({ binding: "Alt+'", inInput: true });
});

it("lets Option with a digit or punctuation fire in a text field on a Mac", () => {
  expect(shortcutFor(key({ key: "≤", code: "Comma", altKey: true }), true, true)).toBe("toggleLeft");
  expect(shortcutFor(key({ key: "™", code: "Digit2", altKey: true }), true, true)).toBe("space2");
  expect(relayedChords(undefined, true)).toContainEqual({ binding: "Alt+,", inInput: true });
  expect(relayedChords(undefined, true)).toContainEqual({ binding: "Alt+1", inInput: true });
  expect(optionTypes("Alt+N", true)).toBe(true);
  expect(optionTypes("Alt+Shift+X", true)).toBe(true);
  expect(optionTypes("Alt+Space", true)).toBe(true);
  expect(optionTypes("Alt+ArrowLeft", true)).toBe(true);
  expect(optionTypes("Alt+,", true)).toBe(false);
  expect(optionTypes("Alt+N", false)).toBe(false);
});

it("leaves Option bindings to the editor on a Mac", () => {
  const event = key({ key: "Dead", code: "KeyN", altKey: true });
  expect(shortcutFor(event, false, true)).toBe("newJob");
  expect(shortcutFor(event, true, true)).toBeNull();
  expect(relayedChords(undefined, true)).toContainEqual({ binding: "Alt+N", inInput: false });
});
