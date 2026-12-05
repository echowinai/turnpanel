/** Organization title bar identity shades: flat 10px solid accent strip across the very top of the window. */
export const TITLE_BAR_PRESETS = {
  obsidian: { name: "Obsidian", light: "#525866", dark: "#424246" },
  graphite: { name: "Graphite", light: "#737a8c", dark: "#5c5e66" },
  slate: { name: "Slate", light: "#4b617d", dark: "#556b87" },
  stone: { name: "Stone", light: "#7a7267", dark: "#787168" },
  espresso: { name: "Espresso", light: "#6e4732", dark: "#7c533c" },
  bronze: { name: "Bronze", light: "#8f662e", dark: "#9c7238" },
  midnight: { name: "Midnight", light: "#2d468c", dark: "#3b559c" },
  cobalt: { name: "Cobalt", light: "#215bc7", dark: "#2b6be0" },
  ocean: { name: "Ocean", light: "#1871a3", dark: "#1e82b8" },
  lagoon: { name: "Lagoon", light: "#118294", dark: "#1496a8" },
  aurora: { name: "Aurora", light: "#148c7b", dark: "#1aa390" },
  forest: { name: "Forest", light: "#1e7348", dark: "#268555" },
  sage: { name: "Sage", light: "#41735a", dark: "#4e8268" },
  olive: { name: "Olive", light: "#61702c", dark: "#708036" },
  citrus: { name: "Citrus", light: "#8f7f14", dark: "#b5a224" },
  amber: { name: "Amber", light: "#b87316", dark: "#d18824" },
  sunset: { name: "Sunset", light: "#c25529", dark: "#d66538" },
  ember: { name: "Ember", light: "#b8372d", dark: "#cf453a" },
  crimson: { name: "Crimson", light: "#a62340", dark: "#bd2d4c" },
  rose: { name: "Rose", light: "#ad3c6b", dark: "#c44d7e" },
  berry: { name: "Berry", light: "#883694", dark: "#9c44a8" },
  plum: { name: "Plum", light: "#6a378a", dark: "#7c469e" },
  lavender: { name: "Lavender", light: "#5f50b0", dark: "#7364c4" },
  indigo: { name: "Indigo", light: "#3f43b5", dark: "#4e52c9" },
} as const;

export type TitleBarPreset = keyof typeof TITLE_BAR_PRESETS;
const pair = (light: string, dark: string) => `light-dark(${light}, ${dark})`;

/** CSS variable for the flat 10px identity strip, swatches and preview. */
export function titleBarVariables(preset: string): Record<string, string> {
  if (!Object.hasOwn(TITLE_BAR_PRESETS, preset)) return {};
  const p = TITLE_BAR_PRESETS[preset as TitleBarPreset];
  return {
    "--title-bar-background": pair(p.light, p.dark),
  };
}
