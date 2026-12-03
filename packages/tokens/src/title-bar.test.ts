import { describe, expect, it } from "vitest";
import { TITLE_BAR_CONTENT, TITLE_BAR_PRESETS, titleBarVariables } from "./title-bar.js";

type RGB = number[];
const rgb = (hex: string): RGB => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const mix = (a: RGB, b: RGB, t: number) => a.map((v, i) => v * (1 - t) + (b[i] ?? 0) * t);
const over = (hex: string, bg: RGB) =>
  mix(bg, rgb(hex), hex.length === 9 ? Number.parseInt(hex.slice(7), 16) / 255 : 1);
const luminance = (c: RGB) =>
  c.reduce((sum, v, i) => {
    const s = v / 255;
    return (
      sum + (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4) * ([0.2126, 0.7152, 0.0722][i] ?? 0)
    );
  }, 0);
const contrast = (a: RGB, b: RGB) =>
  (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

describe("title bar contrast across the whole sRGB gradient", () => {
  for (const [name, preset] of Object.entries(TITLE_BAR_PRESETS)) {
    for (const theme of ["light", "dark"] as const) {
      it(`${name}, ${theme}: text, controls, status, focus and hover`, () => {
        const c = TITLE_BAR_CONTENT[theme];
        for (let point = 0; point <= 100; point++) {
          const bg = mix(rgb(preset[theme][0]), rgb(preset[theme][1]), point / 100);
          // Logo lettering, organization/job name, muted history/bell/window glyphs, search text,
          // keyboard hint and update indicator. All use these scoped semantic ink tokens.
          for (const surface of [bg, over(c.well, bg), over(c.hover, bg)]) {
            for (const ink of [c.ink, c.muted])
              expect(contrast(rgb(ink), surface)).toBeGreaterThanOrEqual(4.5);
            expect(contrast(rgb(c.focus), surface)).toBeGreaterThanOrEqual(3);
          }
          for (const signal of [c.warning, c.online, c.error])
            expect(contrast(rgb(signal), bg)).toBeGreaterThanOrEqual(3);
          expect(contrast(rgb(c.warning), rgb(c.warningSurface))).toBeGreaterThanOrEqual(4.5);
          expect(contrast(rgb(c.error), rgb(c.errorSurface))).toBeGreaterThanOrEqual(4.5);
          expect(contrast(rgb(c.closeInk), rgb(c.close))).toBeGreaterThanOrEqual(4.5);
        }
      });
    }
  }
  it("Default leaves the existing theme intact and unknown values cannot inject CSS", () => {
    expect(Object.keys(TITLE_BAR_PRESETS)).toHaveLength(12);
    expect(titleBarVariables("default")).toEqual({});
    expect(titleBarVariables("url(example)")).toEqual({});
  });
});
