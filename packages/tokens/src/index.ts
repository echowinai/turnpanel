export * from "./title-bar.js";

/**
 * The Daylight tokens (docs/design.md) as data, and the CSS that publishes them to an app. The values
 * mirror `apps/ui/src/index.css`, which is the workspace's own copy; both must change together until the
 * workspace reads this package too.
 */

/** A theme-dependent token: one light value and one dark value, written as a `light-dark()` pair. */
export type ThemedValue = readonly [light: string, dark: string];

export const COLORS = {
  sheet: ["oklch(100% 0 0)", "oklch(20.5% 0.016 270)"],
  frame: ["oklch(97% 0.009 270)", "oklch(16.5% 0.014 270)"],
  well: ["oklch(97.2% 0.007 270)", "oklch(24% 0.018 270)"],
  wash: ["oklch(23% 0.03 268 / 0.045)", "oklch(94% 0.008 268 / 0.06)"],
  line: ["oklch(92.5% 0.008 270)", "oklch(29% 0.02 270)"],
  scrim: ["oklch(23% 0.03 268 / 0.28)", "oklch(8% 0.01 270 / 0.55)"],
  ink: ["oklch(23% 0.03 268)", "oklch(94% 0.008 268)"],
  "ink-muted": ["oklch(45% 0.022 268)", "oklch(76% 0.014 268)"],
  "ink-subtle": ["oklch(53.5% 0.018 268)", "oklch(66% 0.014 268)"],
  primary: ["oklch(53% 0.21 268)", "oklch(67% 0.17 266)"],
  "primary-content": ["oklch(98% 0.01 255)", "oklch(16% 0.03 268)"],
  "primary-ink": ["oklch(44% 0.2 266)", "oklch(78% 0.13 262)"],
  indigo: ["oklch(48% 0.2 290)", "oklch(66% 0.15 290)"],
  sky: ["oklch(65% 0.12 215)", "oklch(72% 0.1 212)"],
  accent: ["oklch(72% 0.13 172)", "oklch(74% 0.12 172)"],
  "accent-deep": ["oklch(43% 0.1 172)", "oklch(76% 0.11 172)"],
  nova: ["oklch(58% 0.21 340)", "oklch(70% 0.17 340)"],
  highlight: ["oklch(77% 0.12 90)", "oklch(76% 0.1 90)"],
  warning: ["oklch(72% 0.14 65)", "oklch(76% 0.12 65)"],
  "warning-ink": ["oklch(45% 0.11 60)", "oklch(80% 0.1 65)"],
  error: ["oklch(60% 0.2 18)", "oklch(66% 0.16 18)"],
  "error-ink": ["oklch(48% 0.19 18)", "oklch(78% 0.12 18)"],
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
    ':root[data-theme="light"] { color-scheme: light; }',
    ':root[data-theme="dark"] { color-scheme: dark; }',
    "",
  ].join("\n");
}
