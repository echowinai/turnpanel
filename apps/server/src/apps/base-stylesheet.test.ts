import { describe, expect, it } from "vitest";
import { hostStylesheet } from "./base-stylesheet.js";

describe("the stylesheet every app gets", () => {
  it("carries TurnPanel's three typefaces inline, since an app's page can load no font from elsewhere", () => {
    const css = hostStylesheet();
    for (const family of ["Bricolage Grotesque", "Instrument Sans", "IBM Plex Mono"]) {
      expect(css).toContain(`@font-face{font-family:"${family}"`);
    }
    expect(css).toMatch(/src:url\(data:font\/woff2;base64,[A-Za-z0-9+/]{1000}/);
    expect(css).not.toMatch(/url\((?!data:)/);
    // Latin only and four weights: small enough to inline in every built page.
    expect(css.length).toBeLessThan(140_000);
  });
});

describe("the stylesheet every app gets, sideways", () => {
  const css = hostStylesheet();
  it("stops a sideways swipe from bouncing the page or leaving the frame", () => {
    expect(css).toMatch(/html \{[^}]*overscroll-behavior-x: none;/);
  });

  it("keeps fields at 16px on touch screens, outside the base layer so an app's own smaller size can't undo it", () => {
    const layerEnd = css.indexOf("\n}\n", css.indexOf("@layer tp-base {"));
    const rule = css.search(
      /@media \(pointer: coarse\) \{\s*input:not\([^)]*\), textarea, select \{\s*font-size: max\(16px, 1em\);/,
    );
    expect(layerEnd).toBeGreaterThan(0);
    expect(rule).toBeGreaterThan(layerEnd);
  });

  it("sizes nothing by the viewport's width", () => {
    expect(css).not.toMatch(/\d+vw\b/);
  });
});
