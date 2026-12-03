import { describe, expect, it } from "vitest";
import {
  DEFAULT_RIGHT_SIDEBAR_WIDTH_PX,
  DEFAULT_SIDEBAR_WIDTH_PX,
  MAX_RIGHT_SIDEBAR_WIDTH_PX,
  MAX_SIDEBAR_WIDTH_PX,
  MIN_RIGHT_SIDEBAR_WIDTH_PX,
  MIN_SIDEBAR_WIDTH_PX,
  normalizeRightSidebarWidth,
  normalizeSidebarWidth,
} from "./sidebar-width";

describe("column widths", () => {
  it("has v1's defaults and limits", () => {
    expect([DEFAULT_SIDEBAR_WIDTH_PX, MIN_SIDEBAR_WIDTH_PX, MAX_SIDEBAR_WIDTH_PX]).toEqual([240, 220, 480]);
    expect([DEFAULT_RIGHT_SIDEBAR_WIDTH_PX, MIN_RIGHT_SIDEBAR_WIDTH_PX, MAX_RIGHT_SIDEBAR_WIDTH_PX]).toEqual([
      256, 220, 480,
    ]);
  });

  it("keeps stored and dragged values finite and inside the range", () => {
    expect(normalizeSidebarWidth(undefined)).toBe(240);
    expect(normalizeSidebarWidth(Number.NaN)).toBe(240);
    expect(normalizeSidebarWidth(120)).toBe(220);
    expect(normalizeSidebarWidth(800)).toBe(480);
    expect(normalizeSidebarWidth(333.6)).toBe(334);
    expect(normalizeRightSidebarWidth("wide")).toBe(256);
    expect(normalizeRightSidebarWidth(100)).toBe(220);
    expect(normalizeRightSidebarWidth(999)).toBe(480);
  });
});
