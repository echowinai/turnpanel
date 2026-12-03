import { describe, expect, it } from "vitest";
import { keyEvent, keySpec, parseChord } from "./keys.js";

describe("keys", () => {
  it("knows named keys, aliases and characters", () => {
    expect(keySpec("Enter")).toMatchObject({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(keySpec("Esc")?.key).toBe("Escape");
    expect(keySpec("F5")?.windowsVirtualKeyCode).toBe(116);
    expect(keySpec("a")).toMatchObject({ code: "KeyA", windowsVirtualKeyCode: 65, text: "a" });
    expect(keySpec("7")).toMatchObject({ code: "Digit7", text: "7" });
    expect(keySpec("Space")).toMatchObject({ key: " ", text: " " });
  });

  it("rejects names it does not know instead of typing them as text", () => {
    expect(keySpec("Enterr")).toBeNull();
    expect(parseChord("Control+Nope")).toBeNull();
    expect(parseChord("Banana+A")).toBeNull();
  });

  it("parses chords into modifier bits", () => {
    const c = parseChord("Control+Shift+A");
    expect(c?.modifiers).toBe(2 | 8);
    expect(c?.key.key).toBe("A");
    expect(parseChord("Cmd+c")?.modifiers).toBe(4);
    expect(parseChord("+")?.key.key).toBe("+");
  });
  it("keeps printable symbols distinct from editing and navigation keys", () => {
    expect(keySpec(".")).toMatchObject({ code: "Period", windowsVirtualKeyCode: 190, text: "." });
    expect(keySpec("Delete")?.windowsVirtualKeyCode).toBe(46);
    expect(keySpec("$")).toMatchObject({ code: "Digit4", windowsVirtualKeyCode: 52, text: "$" });
    expect(keySpec("[")).toMatchObject({ code: "BracketLeft", windowsVirtualKeyCode: 219 });
    expect(keySpec("é")).toMatchObject({ windowsVirtualKeyCode: 0, text: "é" });
  });

  it("sends text and editing commands only on key down", () => {
    const dot = { key: ".", code: "Period", modifiers: 0 };
    expect(keyEvent({ ...dot, action: "down" })).toMatchObject({
      type: "keyDown",
      text: ".",
      windowsVirtualKeyCode: 190,
    });
    expect(keyEvent({ ...dot, action: "up" })).not.toHaveProperty("text");
    const arrow = { key: "ArrowRight", code: "ArrowRight", modifiers: 4 | 8 };
    expect(keyEvent({ ...arrow, action: "down" })).toMatchObject({
      commands: ["moveWordRightAndModifySelection"],
    });
    expect(keyEvent({ ...arrow, action: "up" })).not.toHaveProperty("commands");
    expect(keyEvent({ key: "a", modifiers: 4, action: "down", text: "a" })).not.toHaveProperty("text");
  });
});
