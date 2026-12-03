import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { KEY_RELAY_JS } from "./key-relay.js";

interface Key {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  /** The app handled it before the event reached the window. */
  appPrevented?: boolean;
  target?: { nodeType: 1; tagName: string; value?: string; isContentEditable?: boolean };
}

const CHORDS = [
  { binding: "Mod+.", inInput: true },
  { binding: "Mod+B", inInput: true },
  { binding: "Mod+Shift+L", inInput: true },
  { binding: "Ctrl+E", inInput: false },
  { binding: "Mod+/", inInput: false },
  { binding: "Alt+1", inInput: true },
  // A bare key is never relayed, even when listed.
  { binding: "?", inInput: false },
];

/** The app's page with the relay running in it; its parent records what it is sent. */
function page(mac: boolean, chords: unknown = CHORDS) {
  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const posted: Record<string, unknown>[] = [];
  // The typing signal is kept apart from the relayed keys.
  const typed: Record<string, unknown>[] = [];
  const parent = {
    postMessage: (m: Record<string, unknown>) => (m.type === "tp:typing" ? typed : posted).push(m),
  };
  const clock = { now: 1_000_000 };
  runInNewContext(KEY_RELAY_JS, {
    parent,
    Date: { now: () => clock.now },
    addEventListener: (type: string, fn: (e: unknown) => void) =>
      listeners.set(type, [...(listeners.get(type) ?? []), fn]),
  });
  const fire = (type: string, event: Record<string, unknown>) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  const tell = (source: unknown = parent) =>
    fire("message", { source, data: { type: "tp:shortcut-keys", mac, chords } });
  /** Presses a key; returns whether the page stopped the browser's own meaning of it. */
  const press = (k: Key): boolean => {
    let stopped = false;
    fire("keydown", {
      code: "",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      target: { nodeType: 1, tagName: "DIV" },
      ...k,
      defaultPrevented: k.appPrevented === true,
      preventDefault: () => {
        stopped = true;
      },
    });
    return stopped;
  };
  return { posted, typed, clock, tell, press, fire };
}

const input = { nodeType: 1 as const, tagName: "INPUT" };

describe("the key relay", () => {
  it("relays nothing until the host lists its chords", () => {
    const p = page(true);
    expect(p.press({ key: ".", code: "Period", metaKey: true })).toBe(false);
    expect(p.posted).toEqual([]);
  });

  it("ignores a list that doesn't come from the parent", () => {
    const p = page(true);
    p.tell({});
    p.press({ key: ".", code: "Period", metaKey: true });
    expect(p.posted).toEqual([]);
  });

  it("relays Command+. on a Mac and stops the page's own handling of it", () => {
    const p = page(true);
    p.tell();
    expect(p.press({ key: ".", code: "Period", metaKey: true })).toBe(true);
    expect(p.posted).toEqual([
      {
        type: "tp:shortcut",
        key: ".",
        code: "Period",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      },
    ]);
  });

  it("relays Control+. elsewhere, and not Command+.", () => {
    const p = page(false);
    p.tell();
    expect(p.press({ key: ".", code: "Period", ctrlKey: true })).toBe(true);
    expect(p.press({ key: ".", code: "Period", metaKey: true })).toBe(false);
    expect(p.posted).toHaveLength(1);
  });

  it("reads letters off the physical key and compares Shift for them", () => {
    const p = page(true);
    p.tell();
    expect(p.press({ key: "∫", code: "KeyB", metaKey: true })).toBe(true);
    expect(p.press({ key: "B", code: "KeyB", metaKey: true, shiftKey: true })).toBe(false);
    expect(p.press({ key: "L", code: "KeyL", metaKey: true, shiftKey: true })).toBe(true);
    expect(p.press({ key: "l", code: "KeyL", metaKey: true })).toBe(false);
  });

  it("treats Ctrl as Mod off a Mac, and as its own key on one", () => {
    const pc = page(false);
    pc.tell();
    expect(pc.press({ key: "e", code: "KeyE", ctrlKey: true })).toBe(true);
    const mac = page(true);
    mac.tell();
    expect(mac.press({ key: "e", code: "KeyE", ctrlKey: true })).toBe(true);
    expect(mac.press({ key: "e", code: "KeyE", metaKey: true })).toBe(false);
  });

  it("relays Alt chords such as the space digits", () => {
    const p = page(false);
    p.tell();
    expect(p.press({ key: "¡", code: "Digit1", altKey: true })).toBe(true);
  });

  it("relays Option+comma by its physical key on a Mac", () => {
    const p = page(true, [{ binding: "Alt+,", inInput: false }]);
    p.tell();
    expect(p.press({ key: "≤", code: "Comma", altKey: true })).toBe(true);
  });

  it("relays Option with other punctuation by its physical key, in a text field too", () => {
    const input = { nodeType: 1 as const, tagName: "TEXTAREA", value: "a draft" };
    const p = page(true, [
      { binding: "Alt+.", inInput: true },
      { binding: "Alt+/", inInput: true },
      { binding: "Alt+`", inInput: true },
      { binding: "Alt+\\", inInput: true },
    ]);
    p.tell();
    expect(p.press({ key: "≥", code: "Period", altKey: true, target: input })).toBe(true);
    expect(p.press({ key: "÷", code: "Slash", altKey: true })).toBe(true);
    expect(p.press({ key: "Dead", code: "Backquote", altKey: true })).toBe(true);
    expect(p.press({ key: "«", code: "Backslash", altKey: true })).toBe(true);
    // With Shift it is another character, read as the key says.
    expect(p.press({ key: "˘", code: "Period", altKey: true, shiftKey: true })).toBe(false);
  });

  it("leaves plain typing, other chords and the app's own shortcuts alone", () => {
    const p = page(true);
    p.tell();
    expect(p.press({ key: "?", code: "Slash", shiftKey: true })).toBe(false);
    expect(p.press({ key: ".", code: "Period", target: input })).toBe(false);
    expect(p.press({ key: "s", code: "KeyS", metaKey: true })).toBe(false);
    expect(p.press({ key: "z", code: "KeyZ", metaKey: true, target: input })).toBe(false);
    expect(p.press({ key: ".", code: "Period", metaKey: true, appPrevented: true })).toBe(false);
    expect(p.press({ key: ".", code: "Period", metaKey: true, isComposing: true })).toBe(false);
    expect(p.posted).toEqual([]);
  });

  it("keeps chords that only work outside text fields away from a focused field", () => {
    const p = page(true);
    p.tell();
    expect(p.press({ key: "/", code: "Slash", metaKey: true, target: input })).toBe(false);
    expect(p.press({ key: "e", code: "KeyE", ctrlKey: true, target: input })).toBe(false);
    expect(
      p.press({
        key: "e",
        code: "KeyE",
        ctrlKey: true,
        target: { nodeType: 1, tagName: "DIV", isContentEditable: true },
      }),
    ).toBe(false);
    expect(p.press({ key: ".", code: "Period", metaKey: true, target: input })).toBe(true);
    expect(p.press({ key: "/", code: "Slash", metaKey: true })).toBe(true);
  });

  it("follows a new list, so a rebound chord is relayed and the old one isn't", () => {
    const p = page(true, [{ binding: "Mod+J", inInput: true }]);
    p.tell();
    expect(p.press({ key: ".", code: "Period", metaKey: true })).toBe(false);
    expect(p.press({ key: "j", code: "KeyJ", metaKey: true })).toBe(true);
  });

  it("relays bracket navigation only outside fields or in an empty field", () => {
    const p = page(true, [{ binding: "Mod+]", inInput: false, emptyInput: true }]);
    p.tell();
    expect(
      p.press({ key: "]", metaKey: true, target: { nodeType: 1, tagName: "TEXTAREA", value: "draft" } }),
    ).toBe(false);
    expect(
      p.press({ key: "]", metaKey: true, target: { nodeType: 1, tagName: "TEXTAREA", value: "" } }),
    ).toBe(true);
  });

  it("says the person is typing in a field, at most once a second, without the key", () => {
    const p = page(true);
    p.press({ key: "a", code: "KeyA", target: input });
    p.press({ key: "b", code: "KeyB", target: input });
    p.fire("input", {});
    expect(p.typed).toEqual([{ type: "tp:typing" }]);
    p.clock.now += 1_000;
    p.fire("input", {});
    expect(p.typed).toHaveLength(2);
    // A key outside a field (a game, a list's arrows) isn't typing.
    p.clock.now += 1_000;
    p.press({ key: "ArrowDown", code: "ArrowDown" });
    expect(p.typed).toHaveLength(2);
    expect(p.posted).toEqual([]);
  });
});
