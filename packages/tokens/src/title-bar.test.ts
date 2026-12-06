import { describe, expect, it } from "vitest";
import { COLORS } from "./index.js";
import { TITLE_BAR_PRESETS, titleBarVariables } from "./title-bar.js";

type RGB = number[];
const rgb = (hex: string): RGB => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const luminance = (c: RGB) =>
  c.reduce((sum, v, i) => {
    const s = v / 255;
    return (
      sum + (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4) * ([0.2126, 0.7152, 0.0722][i] ?? 0)
    );
  }, 0);
const contrast = (a: RGB, b: RGB) =>
  (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

describe("title bar top-strip solid shade presets", () => {
  const rail = { light: rgb(COLORS.rail[0]), dark: rgb(COLORS.rail[1]) };

  for (const [name, preset] of Object.entries(TITLE_BAR_PRESETS)) {
    for (const theme of ["light", "dark"] as const) {
      it(`${name}, ${theme}: solid sRGB hex that reads clearly against the theme rail`, () => {
        expect(preset[theme]).toMatch(/^#[0-9a-f]{6}$/i);
        expect(contrast(rgb(preset[theme]), rail[theme])).toBeGreaterThanOrEqual(theme === "light" ? 3 : 2);
      });
    }
  }

  it("offers 24 solid shades, leaves Default intact and rejects unknown values", () => {
    expect(Object.keys(TITLE_BAR_PRESETS)).toHaveLength(24);
    expect(titleBarVariables("ocean")["--title-bar-background"]).not.toContain("gradient");
    expect(titleBarVariables("default")).toEqual({});
    expect(titleBarVariables("url(example)")).toEqual({});
  });
});
