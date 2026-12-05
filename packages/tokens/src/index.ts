export * from "./title-bar.js";

/**
 * TurnPanel's Prism Substrate tokens (docs/design.md) as data, and the CSS that publishes them to an app.
 * Every theme-dependent token is one `light-dark(pearl, obsidian)` pair (Luminous Pearl in light,
 * OLED-tuned black-and-gray Obsidian in dark by default), mirroring `apps/ui/src/index.css`.
 */

/** A theme-dependent token: one Luminous Pearl (light) value and one Obsidian (dark) value. */
export type ThemedValue = readonly [light: string, dark: string];

export const COLORS = {
  sheet: ["#ffffff", "#181818"],
  frame: ["#f2f5fc", "#101010"],
  rail: ["#e9eef8", "#000000"],
  well: ["#f5f7fd", "#242424"],
  wash: ["rgba(18, 30, 74, 0.045)", "rgba(255, 255, 255, 0.07)"],
  line: ["rgba(20, 34, 80, 0.095)", "rgba(255, 255, 255, 0.12)"],
  scrim: ["rgba(15, 21, 43, 0.3)", "rgba(0, 0, 0, 0.78)"],
  ink: ["#0f152b", "#f0f0f0"],
  "ink-muted": ["#46506e", "#b4b4b4"],
  "ink-subtle": ["#5c6687", "#969696"],
  primary: ["#10162e", "#58c4ff"],
  "primary-content": ["#f7f9ff", "#000000"],
  "primary-ink": ["#165db3", "#8cd6ff"],
  indigo: ["#6246ea", "#8b7cff"],
  sky: ["#1e74d9", "#58c4ff"],
  accent: ["#0b9e8a", "#4be8d2"],
  "accent-deep": ["#087a6b", "#72f7e4"],
  nova: ["#c94c78", "#ff7b9c"],
  highlight: ["#b88214", "#ffd27a"],
  warning: ["#d96b27", "#ffc48c"],
  "warning-ink": ["#a84a10", "#ffd5ad"],
  error: ["#d93e52", "#ff7b89"],
  "error-ink": ["#b3263a", "#ffa4ae"],
} as const satisfies Record<string, ThemedValue>;

/** Optical Prism accents: primary CTA gradient, 1px specular sheen, and subtle elevation per theme. */
export const PRISM = {
  btn: [
    "linear-gradient(120deg, #10162e 0%, #1f2a56 54%, #312566 100%)",
    "linear-gradient(118deg, #6af4df 0%, #6ccbff 52%, #c4b4ff 100%)",
  ],
  "btn-warm": [
    "linear-gradient(120deg, #10162e 0%, #1f2a56 54%, #312566 100%)",
    "linear-gradient(118deg, #6af4df 0%, #75d2ff 52%, #ffd2a6 100%)",
  ],
  line: [
    "linear-gradient(90deg, transparent 0%, rgba(11, 158, 138, 0.42) 25%, rgba(30, 116, 217, 0.45) 55%, rgba(98, 70, 234, 0.35) 82%, transparent 100%)",
    "linear-gradient(90deg, transparent 0%, rgba(255, 255, 255, 0.12) 26%, rgba(255, 255, 255, 0.22) 50%, rgba(255, 255, 255, 0.12) 74%, transparent 100%)",
  ],
  text: [
    "linear-gradient(105deg, #0b9e8a 5%, #1e74d9 44%, #6246ea 76%, #d96b27 100%)",
    "linear-gradient(105deg, #6ff5e0 6%, #66c7ff 44%, #b5a8ff 76%, #ffd2a6 100%)",
  ],
} as const satisfies Record<string, ThemedValue>;

export const RADII = { xs: "6px", sm: "10px", md: "14px", lg: "20px", xl: "28px" } as const;

/** Spacing steps (design.md, Spacing): the five that do the work, plus the rare 4, 32 and 64. */
export const SPACING = {
  "1": "4px",
  "2": "8px",
  "3": "12px",
  "4": "16px",
  "6": "24px",
  "8": "32px",
  "12": "48px",
  "16": "64px",
} as const;

export const FONTS = {
  display: '"Bricolage Grotesque", "Instrument Sans", "Segoe UI", sans-serif',
  sans: '"Instrument Sans", "Segoe UI", system-ui, sans-serif',
  serif: '"Instrument Serif", Georgia, serif',
  mono: '"IBM Plex Mono", ui-monospace, monospace',
} as const;

export const TEXT = {
  display: ["2.44rem", "1.25"],
  h1: ["1.95rem", "1.25"],
  h2: ["1.56rem", "1.25"],
  h3: ["1.25rem", "1.25"],
  body: ["0.9375rem", "1.6"],
  ui: ["0.8125rem", "1.4"],
  micro: ["0.75rem", "1.4"],
} as const satisfies Record<string, readonly [size: string, lineHeight: string]>;

export const MOTION = {
  fast: "140ms",
  base: "240ms",
  slow: "420ms",
  easeOut: "cubic-bezier(0.22, 1, 0.36, 1)",
} as const;

/** Every token as a CSS custom property, `--tp-<group>-<name>`. Apps and surfaces read these and nothing else. */
export function tokensCss(): string {
  const lines: string[] = [];
  for (const [name, [light, dark]] of Object.entries(COLORS)) {
    lines.push(`  --tp-color-${name}: light-dark(${light}, ${dark});`);
  }
  const darkPrism: string[] = [];
  for (const [name, [light, dark]] of Object.entries(PRISM)) {
    lines.push(`  --tp-prism-${name}: ${light};`);
    darkPrism.push(`  --tp-prism-${name}: ${dark};`);
  }
  for (const [name, value] of Object.entries(RADII)) lines.push(`  --tp-radius-${name}: ${value};`);
  for (const [name, value] of Object.entries(SPACING)) lines.push(`  --tp-space-${name}: ${value};`);
  for (const [name, value] of Object.entries(FONTS)) lines.push(`  --tp-font-${name}: ${value};`);
  for (const [name, [size, lineHeight]] of Object.entries(TEXT)) {
    lines.push(`  --tp-text-${name}: ${size};`, `  --tp-text-${name}-leading: ${lineHeight};`);
  }
  for (const [name, value] of Object.entries(MOTION)) lines.push(`  --tp-motion-${name}: ${value};`);
  return [
    ":root {",
    "  color-scheme: light dark;",
    ...lines,
    "}",
    '@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {',
    ...darkPrism,
    "} }",
    ':root[data-theme="light"] { color-scheme: light; }',
    ':root[data-theme="dark"] {',
    "  color-scheme: dark;",
    ...darkPrism,
    "}",
    "",
  ].join("\n");
}
