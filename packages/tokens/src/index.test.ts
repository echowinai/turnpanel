import { describe, expect, it } from "vitest";
import { COLORS, PRISM, RADII, tokensCss } from "./index.js";

describe("tokensCss", () => {
  const css = tokensCss();

  it("publishes every colour as one light-dark pair so Obsidian and Luminous Pearl can't drift", () => {
    for (const [name, [light, dark]] of Object.entries(COLORS)) {
      expect(css).toContain(`--tp-color-${name}: light-dark(${light}, ${dark});`);
    }
  });

  it("publishes the radius scale and lets data-theme pin a theme", () => {
    for (const [name, value] of Object.entries(RADII))
      expect(css).toContain(`--tp-radius-${name}: ${value};`);
    expect(css).toContain(':root[data-theme="dark"] {');
    expect(css).toContain("color-scheme: dark;");
  });

  it("publishes the Prism optical accent tokens for both themes", () => {
    for (const [name, [light, dark]] of Object.entries(PRISM)) {
      expect(css).toContain(`--tp-prism-${name}: ${light};`);
      expect(css).toContain(`--tp-prism-${name}: ${dark};`);
    }
  });
});
