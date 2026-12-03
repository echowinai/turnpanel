import { describe, expect, it } from "vitest";
import { COLORS, RADII, tokensCss } from "./index.js";

describe("tokensCss", () => {
  const css = tokensCss();

  it("publishes every colour as one light-dark pair so the themes can't drift", () => {
    for (const [name, [light, dark]] of Object.entries(COLORS)) {
      expect(css).toContain(`--tp-color-${name}: light-dark(${light}, ${dark});`);
    }
  });

  it("publishes the radius scale and lets data-theme pin a theme", () => {
    for (const [name, value] of Object.entries(RADII))
      expect(css).toContain(`--tp-radius-${name}: ${value};`);
    expect(css).toContain(':root[data-theme="dark"] { color-scheme: dark; }');
  });

  it("has no gradients or shadows, which Daylight doesn't use", () => {
    expect(css).not.toMatch(/gradient|shadow/);
  });
});
