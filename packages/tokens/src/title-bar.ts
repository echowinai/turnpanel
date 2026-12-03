/** Organization title bar tokens. sRGB interpolation makes sampled contrast match the painted gradient. */
export const TITLE_BAR_PRESETS = {
  ocean: { name: "Ocean", light: ["#8fcdff", "#69e1ce"], dark: ["#174d78", "#126051"] },
  sunset: { name: "Sunset", light: ["#ffd070", "#ff9fc5"], dark: ["#78431b", "#792b55"] },
  forest: { name: "Forest", light: ["#b4df71", "#6cddb0"], dark: ["#405b20", "#146044"] },
  aurora: { name: "Aurora", light: ["#79e4d7", "#c4acff"], dark: ["#0c5b58", "#54377d"] },
  berry: { name: "Berry", light: ["#f6a1df", "#c0a3ff"], dark: ["#792d66", "#543087"] },
  ember: { name: "Ember", light: ["#ffac91", "#ffe078"], dark: ["#81392c", "#6d5018"] },
  lagoon: { name: "Lagoon", light: ["#83e8f1", "#96bfff"], dark: ["#09616d", "#244d88"] },
  lavender: { name: "Lavender", light: ["#dfb7ff", "#abb9ff"], dark: ["#65427c", "#3c4586"] },
  citrus: { name: "Citrus", light: ["#ffed7a", "#c9ef70"], dark: ["#645518", "#43601d"] },
  slate: { name: "Slate", light: ["#b6c4d5", "#d7e5ef"], dark: ["#394858", "#536175"] },
  rose: { name: "Rose", light: ["#ffb2cc", "#ffd1a6"], dark: ["#7d354c", "#78502e"] },
  midnight: { name: "Midnight", light: ["#a4baf5", "#c4a8fa"], dark: ["#253d73", "#49337d"] },
} as const;

/** Shared foreground and control tokens are deliberately neutral so status hues keep their meaning. */
export const TITLE_BAR_CONTENT = {
  light: {
    ink: "#172130",
    muted: "#394352",
    well: "#ffffffb3",
    hover: "#ffffffcc",
    focus: "#172130",
    warning: "#854000",
    warningSurface: "#fff1d6",
    online: "#176044",
    error: "#922d36",
    errorSurface: "#ffe9eb",
    close: "#a82030",
    closeInk: "#ffffff",
  },
  dark: {
    ink: "#ffffff",
    muted: "#e0e6ee",
    well: "#0a102980",
    hover: "#0a1029cc",
    focus: "#ffffff",
    warning: "#ffd095",
    warningSurface: "#452b10",
    online: "#82e0b4",
    error: "#ffc4cb",
    errorSurface: "#471d29",
    close: "#a82030",
    closeInk: "#ffffff",
  },
} as const;

export type TitleBarPreset = keyof typeof TITLE_BAR_PRESETS;
const pair = (light: string, dark: string) => `light-dark(${light}, ${dark})`;

/** CSS variables for the real bar, swatches and preview, all reading exactly the same tokens. */
export function titleBarVariables(preset: string): Record<string, string> {
  if (!Object.hasOwn(TITLE_BAR_PRESETS, preset)) return {};
  const p = TITLE_BAR_PRESETS[preset as TitleBarPreset];
  const light = TITLE_BAR_CONTENT.light;
  const dark = TITLE_BAR_CONTENT.dark;
  const vars: Record<string, string> = {
    "--title-bar-background": `linear-gradient(to right in srgb, ${pair(p.light[0], p.dark[0])}, ${pair(p.light[1], p.dark[1])})`,
  };
  for (const key of Object.keys(light) as (keyof typeof light)[])
    vars[`--title-bar-${key}`] = pair(light[key], dark[key]);
  return vars;
}
