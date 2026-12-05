import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SWATCHES, splashStyle } from "./splash";

const css = readFileSync(join(process.cwd(), "apps/ui/src/index.css"), "utf8");

/** A token's light and dark values, following `var(--other)` to the token it names. */
function pair(name: string): [string, string] {
  const m = css.match(new RegExp(`--${name}:\\s*([^;]+);`));
  if (!m?.[1]) throw new Error(`no --${name} in index.css`);
  const value = m[1].trim();
  const ref = value.match(/^var\(--([\w-]+)\)$/);
  if (ref?.[1]) return pair(ref[1]);
  const ld = value.match(/^light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)$/i);
  if (!ld?.[1] || !ld[2]) throw new Error(`--${name} is not a light-dark() pair: ${value}`);
  return [ld[1], ld[2]];
}

function oklab(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5]
    .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

const distance = (a: string, b: string): number => {
  const [x, y] = [oklab(a), oklab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
};

describe("splashStyle", () => {
  it("gives a space its link ink with its splash", () => {
    for (const swatch of SWATCHES) {
      expect(splashStyle(swatch)).toMatchObject({ "--color-link": `var(--color-swatch-${swatch}-link)` });
    }
  });
});

describe("link ink", () => {
  // design.md, "Links": a link's colour stays clear of body ink in every space colour and both themes.
  it.each(SWATCHES)("for %s stands at least 0.15 from ink in OKLab", (swatch) => {
    const [ink, inkDark] = pair("color-ink");
    const [link, linkDark] = pair(`color-swatch-${swatch}-link`);
    expect(distance(link, ink)).toBeGreaterThanOrEqual(0.15);
    expect(distance(linkDark, inkDark)).toBeGreaterThanOrEqual(0.15);
  });

  it("is the default when no space colours it", () => {
    expect(pair("color-link")).toEqual(pair("color-swatch-azure-link"));
  });
});
