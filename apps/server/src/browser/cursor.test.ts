import { describe, expect, it } from "vitest";
import { cursorKeyword } from "./cursor.js";

describe("the pointer the live view draws", () => {
  it("passes plain cursor keywords, takes an image cursor's fallback, and turns anything else into the arrow", () => {
    expect(cursorKeyword("pointer")).toBe("pointer");
    expect(cursorKeyword("TEXT")).toBe("text");
    expect(cursorKeyword('url("https://shop.example.org/hand.png") 4 4, pointer')).toBe("pointer");
    expect(cursorKeyword('url("https://shop.example.org/hand.png")')).toBe("default");
    expect(cursorKeyword("expression(alert(1))")).toBe("default");
    expect(cursorKeyword(undefined)).toBe("default");
  });
});
