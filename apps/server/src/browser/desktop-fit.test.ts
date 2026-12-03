import { describe, expect, it } from "vitest";
import { desktopFit } from "./service.js";

describe("the desktop view's size for a person's panel", () => {
  const display = { width: 1280, height: 800 };

  it("fits the panel when it is between the desktop minimum and the display", () => {
    expect(desktopFit({ width: 1100, height: 700 }, display)).toEqual({ width: 1100, height: 700 });
  });

  it("never goes below 1024 by 600, so a narrow panel can't get a site's phone layout", () => {
    expect(desktopFit({ width: 390, height: 700 }, display)).toEqual({ width: 1024, height: 700 });
    expect(desktopFit({ width: 300, height: 250 }, display)).toEqual({ width: 1024, height: 600 });
  });

  it("is capped at the display, which wins over the minimum on a smaller one", () => {
    expect(desktopFit({ width: 2560, height: 1440 }, display)).toEqual(display);
    expect(desktopFit({ width: 400, height: 400 }, { width: 900, height: 500 })).toEqual({
      width: 900,
      height: 500,
    });
  });

  it("rounds a fractional panel to whole pixels", () => {
    expect(desktopFit({ width: 1100.6, height: 700.2 })).toEqual({ width: 1101, height: 700 });
  });
});
