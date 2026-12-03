import { describe, expect, it } from "vitest";
import { EMOJI_GROUPS } from "./emoji-data";
import { graphemeCount, lastGrapheme, supportsSkinTone, withSkinTone } from "./emoji-text";

const ENGLAND = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";

describe("emoji text", () => {
  it("counts a whole emoji as one grapheme however many code units it has", () => {
    for (const e of [ENGLAND, FAMILY, "1️⃣", "\u{1F44B}\u{1F3FD}", "\u{1F1EF}\u{1F1F5}"])
      expect(graphemeCount(e)).toBe(1);
    expect(graphemeCount("ab")).toBe(2);
  });

  it("every emoji in the picker data is a single grapheme", () => {
    const bad = EMOJI_GROUPS.flatMap((g) => g.emojis).filter(([c]) => graphemeCount(c) !== 1);
    expect(bad).toEqual([]);
  });

  it("keeps the last grapheme typed so a new pick replaces the old one", () => {
    expect(lastGrapheme(`M${FAMILY}`)).toBe(FAMILY);
    expect(lastGrapheme("")).toBe("");
  });

  it("applies a skin tone to people, not to objects or families", () => {
    expect(withSkinTone("\u{1F44B}", "\u{1F3FD}")).toBe("\u{1F44B}\u{1F3FD}");
    expect(withSkinTone("\u{1F44B}\u{1F3FD}", "")).toBe("\u{1F44B}");
    expect(withSkinTone("☝️", "\u{1F3FF}")).toBe("☝\u{1F3FF}");
    expect(withSkinTone("\u{1F680}", "\u{1F3FD}")).toBe("\u{1F680}");
    expect(withSkinTone(FAMILY, "\u{1F3FD}", "family: man, woman, girl, boy")).toBe(FAMILY);
    expect(supportsSkinTone("\u{1F680}")).toBe(false);
  });
});
