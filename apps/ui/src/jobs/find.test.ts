import { describe, expect, it } from "vitest";
import { findTextRanges, stepMatchIndex } from "./find";
import { shouldFollowAfterScroll, shouldShowJumpToLatest } from "./scroll";

describe("find in the transcript", () => {
  it("steps through matches and wraps in both directions", () => {
    expect(stepMatchIndex(-1, 1, 3)).toBe(0);
    expect(stepMatchIndex(-1, -1, 3)).toBe(2);
    expect(stepMatchIndex(2, 1, 3)).toBe(0);
    expect(stepMatchIndex(0, -1, 3)).toBe(2);
    expect(stepMatchIndex(0, 1, 0)).toBe(-1);
  });

  it("finds text case-insensitively and skips buttons and hidden copies", () => {
    document.body.innerHTML = `<div id="r"><p>Wave one and WAVE two</p><button>wave button</button><span aria-hidden="true">wave hidden</span></div>`;
    const root = document.getElementById("r") as HTMLElement;
    // jsdom has no layout, so every element reports no client rects; give them one for the visibility check.
    for (const el of root.querySelectorAll("*")) el.getClientRects = () => [{}] as unknown as DOMRectList;
    const found = findTextRanges(root, "wave");
    expect(found.map((r) => r.toString())).toEqual(["Wave", "WAVE"]);
  });
});

describe("following the end of the transcript", () => {
  it("follows near the bottom until the person scrolls away", () => {
    expect(shouldFollowAfterScroll(40, false)).toBe(true);
    expect(shouldFollowAfterScroll(40, true)).toBe(false);
    expect(shouldFollowAfterScroll(0, true)).toBe(true);
  });

  it("shows the jump control with hysteresis and never on a short page", () => {
    const base = { maxScrollTop: 2000 };
    expect(shouldShowJumpToLatest({ ...base, distanceFromBottom: 150, shown: false })).toBe(false);
    expect(shouldShowJumpToLatest({ ...base, distanceFromBottom: 300, shown: false })).toBe(true);
    expect(shouldShowJumpToLatest({ ...base, distanceFromBottom: 150, shown: true })).toBe(true);
    expect(shouldShowJumpToLatest({ ...base, distanceFromBottom: 40, shown: true })).toBe(false);
    expect(shouldShowJumpToLatest({ maxScrollTop: 50, distanceFromBottom: 300, shown: false })).toBe(false);
  });
});
