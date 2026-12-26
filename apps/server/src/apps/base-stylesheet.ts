import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tokensCss } from "@turnpanel/tokens";

const require = createRequire(import.meta.url);

/**
 * TurnPanel's three typefaces, inline: an app's page may load nothing (its policy allows fonts only from data:), so
 * without these its text falls back to the system's. Latin only and the weights the design uses (about 70 kB).
 */
const FONT_FILES = [
  ["Bricolage Grotesque", "bricolage-grotesque", 600],
  ["Instrument Sans", "instrument-sans", 400],
  ["Instrument Sans", "instrument-sans", 600],
  ["IBM Plex Mono", "ibm-plex-mono", 400],
] as const;

let fontFaces: string | undefined;
function fontFacesCss(): string {
  fontFaces ??= FONT_FILES.map(([family, pkg, weight]) => {
    try {
      const file = require.resolve(`@fontsource/${pkg}/files/${pkg}-latin-${weight}-normal.woff2`);
      const data = readFileSync(file).toString("base64");
      return `@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${data}) format("woff2");}`;
    } catch {
      // A missing font file leaves the system fallback in the token's stack.
      return "";
    }
  }).join("");
  return fontFaces;
}

/**
 * The base stylesheet every app gets (apps.md §2, design.md): plain semantic HTML in the TurnPanel look, so an
 * app is on-brand before it writes any CSS. It sits in a cascade layer, which loses to any unlayered CSS, so an
 * app's own styles always win. The optional `tp-*` classes are shortcuts for common patterns, never required; the `build-apps` skill documents them.
 */
const BASE = `
@layer tp-base {
  *, *::before, *::after { box-sizing: border-box; scrollbar-width: none; -ms-overflow-style: none; }
  *::-webkit-scrollbar { display: none; width: 0; height: 0; }
  html {
    -webkit-text-size-adjust: 100%;
    background: var(--tp-color-sheet);
    color: var(--tp-color-ink);
    font-family: var(--tp-font-sans);
    font-size: 16px;
    /* A sideways swipe the page can't take neither bounces it nor chains out of the frame, so a page that
       fits never moves sideways (iOS, and trackpads on macOS). Scrollers inside, such as wide tables, still scroll. */
    overscroll-behavior-x: none;
  }
  body {
    margin: 0;
    padding: var(--tp-space-6);
    font-size: var(--tp-text-body);
    line-height: var(--tp-text-body-leading);
    overflow-x: hidden;
  }
  html[data-mount="inline"] body { padding: var(--tp-space-4); }
  html[data-mount="sidebar"] body { padding: var(--tp-space-3); }
  main, section, article { display: block; }
  main { max-width: 64rem; margin-inline: auto; }
  h1, h2, h3, h4 {
    font-family: var(--tp-font-display);
    font-weight: 600;
    line-height: 1.25;
    margin: var(--tp-space-6) 0 var(--tp-space-2);
  }
  h1 { font-size: var(--tp-text-h2); margin-top: 0; }
  h2 { font-size: var(--tp-text-h3); }
  h3 { font-size: var(--tp-text-body); }
  h4 { font-size: var(--tp-text-ui); color: var(--tp-color-ink-muted); }
  p, ul, ol, dl, figure, blockquote, table, details, pre, form { margin: 0 0 var(--tp-space-4); }
  p, li, dd, blockquote { max-width: 72ch; }
  ul, ol { padding-left: var(--tp-space-6); }
  li + li { margin-top: var(--tp-space-1); }
  small, .tp-meta { font-size: var(--tp-text-micro); color: var(--tp-color-ink-subtle); }
  a { color: var(--tp-color-primary-ink); text-underline-offset: 2px; }
  hr { border: 0; border-top: 1px solid var(--tp-color-line); margin: var(--tp-space-6) 0; }
  code, kbd, samp, pre { font-family: var(--tp-font-mono); font-size: var(--tp-text-ui); }
  code, kbd { background: var(--tp-color-well); border-radius: var(--tp-radius-xs); padding: 1px 6px; }
  pre { background: var(--tp-color-well); border-radius: var(--tp-radius-sm); padding: var(--tp-space-3); overflow-x: auto; }
  pre code { background: none; padding: 0; }
  blockquote { border-left: 3px solid var(--tp-color-line); padding-left: var(--tp-space-4); color: var(--tp-color-ink-muted); }
  img, svg, video, canvas { max-width: 100%; height: auto; }
  figure img { display: block; }
  figcaption { font-size: var(--tp-text-micro); color: var(--tp-color-ink-subtle); margin-top: var(--tp-space-2); }

  table { border-collapse: collapse; width: 100%; font-size: var(--tp-text-ui); }
  td, th, code, kbd, .tp-mono { font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: var(--tp-space-3); vertical-align: top; }
  th { font-weight: 600; color: var(--tp-color-ink-muted); font-size: var(--tp-text-micro); }
  tbody tr:nth-child(odd) td { background: var(--tp-color-well); }
  td:first-child, th:first-child { border-radius: var(--tp-radius-xs) 0 0 var(--tp-radius-xs); }
  td:last-child, th:last-child { border-radius: 0 var(--tp-radius-xs) var(--tp-radius-xs) 0; }

  button, input, select, textarea { font: inherit; color: inherit; }
  button {
    min-height: 40px;
    padding: 8px var(--tp-space-4);
    border: 1px solid var(--tp-color-line);
    border-radius: var(--tp-radius-sm);
    background: var(--tp-color-well);
    line-height: 1.35;
    text-align: center;
    white-space: normal;
    max-width: 100%;
    cursor: pointer;
    transition: background var(--tp-motion-fast) var(--tp-motion-easeOut), filter var(--tp-motion-fast) var(--tp-motion-easeOut), transform var(--tp-motion-fast) var(--tp-motion-easeOut);
  }
  button:hover { background: color-mix(in oklab, var(--tp-color-well) 88%, var(--tp-color-ink)); }
  button:active { transform: scale(0.97); }
  button:disabled { opacity: 0.55; cursor: default; }
  button[data-primary], button.tp-primary, button[type="submit"] {
    border: 0;
    background: var(--tp-prism-btn);
    color: var(--tp-color-primary-content);
    font-weight: 600;
  }
  button[data-primary]:hover, button.tp-primary:hover, button[type="submit"]:hover {
    filter: brightness(1.06);
  }
  button.tp-ghost { border-color: transparent; background: transparent; }
  button.tp-ghost:hover { background: var(--tp-color-wash); }
  button.tp-danger { border-color: color-mix(in oklab, var(--tp-color-error) 28%, transparent); background: color-mix(in oklab, var(--tp-color-error) 12%, var(--tp-color-sheet)); color: var(--tp-color-error-ink); }
  input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea {
    width: 100%;
    min-height: 40px;
    padding: 0 var(--tp-space-3);
    border: 1px solid var(--tp-color-line);
    border-radius: var(--tp-radius-sm);
    background: var(--tp-color-well);
  }
  textarea { padding: var(--tp-space-3); min-height: 96px; resize: vertical; }
  input:hover, select:hover, textarea:hover { background: var(--tp-color-wash); }
  input:focus-visible, select:focus-visible, textarea:focus-visible { background: var(--tp-color-sheet); }
  ::placeholder { color: var(--tp-color-ink-subtle); }
  label { display: block; font-size: var(--tp-text-ui); font-weight: 500; margin-bottom: var(--tp-space-2); }
  input[type="checkbox"], input[type="radio"] { width: 20px; height: 20px; accent-color: var(--tp-color-primary); vertical-align: middle; }
  fieldset { border: 0; padding: 0; margin: 0 0 var(--tp-space-4); }
  legend { font-size: var(--tp-text-ui); font-weight: 600; padding: 0; margin-bottom: var(--tp-space-2); }
  :focus-visible { outline: 2px solid var(--tp-color-primary); outline-offset: 2px; }

  details { background: var(--tp-color-well); border-radius: var(--tp-radius-md); padding: var(--tp-space-3) var(--tp-space-4); }
  summary { cursor: pointer; font-weight: 500; min-height: 24px; }
  details[open] > summary { margin-bottom: var(--tp-space-2); }
  progress, meter { width: 100%; accent-color: var(--tp-color-primary); }
  ::selection { background: color-mix(in oklab, var(--tp-color-primary) 28%, transparent); }

  @media (pointer: coarse) {
    button, input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select { min-height: 44px; }
    summary { min-height: 44px; display: flex; align-items: center; }
  }

  /* The optional vocabulary. */
  .tp-stack { display: flex; flex-direction: column; gap: var(--tp-space-4); }
  .tp-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--tp-space-2); }
  .tp-row > :is(input, select) { flex: 1 1 12rem; width: auto; min-width: 0; }
  .tp-grow { flex: 1 1 0; min-width: 0; }
  .tp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: var(--tp-space-4); margin-bottom: var(--tp-space-4); }
  .tp-widget { background: var(--tp-color-sheet); border: 1px solid var(--tp-color-line); border-radius: var(--tp-radius-md); padding: var(--tp-space-3); }
  .tp-widget-header { min-height: 24px; display: flex; align-items: center; justify-content: space-between; gap: var(--tp-space-2); min-width: 0; }
  .tp-widget-header h3 { font: inherit; font-size: var(--tp-text-micro); font-weight: 600; color: var(--tp-color-ink-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: 0; min-width: 0; }
  .tp-widget-actions { display: flex; flex: none; align-items: center; gap: 2px; margin: -4px -4px -4px 0; }
  .tp-widget-toggle { width: 28px; height: 28px; min-height: 0; padding: 0; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: var(--tp-radius-sm); background: none; color: var(--tp-color-ink-subtle); }
  .tp-widget-toggle:hover { background: var(--tp-color-wash); color: var(--tp-color-ink); }
  .tp-widget-toggle svg { width: 14px; height: 14px; transition: transform 150ms ease-out; }
  .tp-widget-toggle[aria-expanded="true"] svg { transform: rotate(180deg); }
  @media (pointer: coarse) { .tp-widget-toggle { width: 44px; height: 44px; } }
  .tp-widget-body { margin-top: var(--tp-space-2); }
  .tp-widget-body:empty { display: none; }
  .tp-widget-body > * + * { margin-top: var(--tp-space-2); }
  .tp-widget-details { margin-top: var(--tp-space-2); padding-top: var(--tp-space-2); border-top: 1px solid var(--tp-color-line); font-size: var(--tp-text-micro); color: var(--tp-color-ink-muted); }
  .tp-widget-details > * + * { margin-top: var(--tp-space-2); }
  .tp-wrow { display: flex; align-items: center; gap: 6px; min-height: 24px; min-width: 0; font-size: var(--tp-text-micro); }
  .tp-wbar { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: var(--tp-text-micro); }
  .tp-wbar-head { display: flex; align-items: center; gap: 6px; min-height: 16px; min-width: 0; }
  .tp-wbar-icon, .tp-wicon, .tp-wicon-glyph { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 14px; height: 14px; color: var(--tp-color-ink-subtle); }
  .tp-wbar-icon svg, .tp-wicon svg, .tp-wicon-glyph svg { width: 14px; height: 14px; }
  .tp-wbar-caption { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: var(--tp-color-ink-muted); }
  .tp-wbar-aside { display: inline-flex; align-items: center; gap: 2px; flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--tp-font-mono); font-variant-numeric: tabular-nums; color: var(--tp-color-ink-subtle); }
  .tp-wbar-track { width: 100%; height: 6px; overflow: hidden; border-radius: 999px; background: var(--tp-color-line); }
  .tp-wbar-fill { height: 100%; border-radius: 999px; background: var(--tp-color-primary); transition: width 500ms ease-out, background-color 500ms ease-out; }
  .tp-wnum { min-width: 4ch; flex: none; text-align: right; font-family: var(--tp-font-mono); font-variant-numeric: tabular-nums; color: var(--tp-color-ink); }
  [data-tone="success"] > .tp-wbar-track > .tp-wbar-fill { background: var(--tp-color-accent); }
  [data-tone="warning"] > .tp-wbar-track > .tp-wbar-fill { background: var(--tp-color-warning); }
  [data-tone="error"] > .tp-wbar-track > .tp-wbar-fill { background: var(--tp-color-error); }
  [data-tone="neutral"] > .tp-wbar-track > .tp-wbar-fill { background: var(--tp-color-ink-subtle); }
  .tp-wrings { display: grid; grid-template-columns: repeat(auto-fit, minmax(36px, 1fr)); justify-items: center; gap: var(--tp-space-1); }
  .tp-wring { display: inline-flex; flex-direction: column; align-items: center; gap: 2px; }
  .tp-wring-dial { position: relative; display: inline-flex; align-items: center; justify-content: center; }
  .tp-wring-dial svg { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); }
  .tp-wring-track, .tp-wring-arc { fill: none; stroke-width: 3.5; }
  .tp-wring-track { stroke: var(--tp-color-line); }
  .tp-wring-arc { stroke: var(--tp-color-primary); stroke-linecap: round; transition: stroke-dashoffset 500ms ease-out, stroke 500ms ease-out; }
  .tp-wring[data-tone="success"] .tp-wring-arc { stroke: var(--tp-color-accent); }
  .tp-wring[data-tone="warning"] .tp-wring-arc { stroke: var(--tp-color-warning); }
  .tp-wring[data-tone="error"] .tp-wring-arc { stroke: var(--tp-color-error); }
  .tp-wring[data-tone="neutral"] .tp-wring-arc { stroke: var(--tp-color-ink-subtle); }
  .tp-wring-num { position: relative; font-family: var(--tp-font-mono); font-size: 11px; line-height: 1; font-weight: 500; font-variant-numeric: tabular-nums; color: var(--tp-color-ink); }
  .tp-wring-caption { font-family: var(--tp-font-mono); font-size: 11px; line-height: 1.25; color: var(--tp-color-ink-subtle); }
  .tp-wstat, .tp-wage { display: inline-flex; flex: none; align-items: center; gap: 4px; font-family: var(--tp-font-mono); font-size: var(--tp-text-micro); font-variant-numeric: tabular-nums; color: var(--tp-color-ink-subtle); }
  .tp-wstat[data-tone="warning"], .tp-wage[data-tone="warning"], .tp-wicon[data-tone="warning"], .tp-wstat[data-tone="warning"] .tp-wicon-glyph, .tp-wage[data-tone="warning"] .tp-wicon-glyph { color: var(--tp-color-warning-ink); }
  .tp-wstat[data-tone="error"], .tp-wicon[data-tone="error"] { color: var(--tp-color-error-ink); }
  .tp-wbadge { display: inline-flex; flex: none; align-items: center; gap: 4px; height: 18px; padding: 0 6px; border-radius: 999px; background: var(--tp-color-well); color: var(--tp-color-ink-muted); font-size: var(--tp-text-micro); line-height: 1; font-weight: 500; }
  .tp-wbadge .tp-wicon-glyph, .tp-wbadge .tp-wicon-glyph svg { width: 12px; height: 12px; color: currentColor; }
  .tp-wbadge[data-tone="success"] { background: color-mix(in oklab, var(--tp-color-accent) 14%, var(--tp-color-sheet)); color: var(--tp-color-accent-deep); }
  .tp-wbadge[data-tone="warning"] { background: color-mix(in oklab, var(--tp-color-warning) 14%, var(--tp-color-sheet)); color: var(--tp-color-warning-ink); }
  .tp-wbadge[data-tone="error"] { background: color-mix(in oklab, var(--tp-color-error) 11%, var(--tp-color-sheet)); color: var(--tp-color-error-ink); }
  .tp-wavatar { position: relative; display: inline-flex; flex: none; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 999px; background: var(--tp-color-well); color: var(--tp-color-ink-muted); font-family: var(--tp-font-mono); font-size: 9px; line-height: 1; font-weight: 600; }
  .tp-wavatar[data-active]::after { content: ""; position: absolute; right: -2px; bottom: -2px; width: 8px; height: 8px; box-sizing: border-box; border-radius: 999px; border: 2px solid var(--tp-color-sheet); background: var(--tp-color-accent); }
  .tp-wspark { display: block; width: 100%; height: 16px; }
  .tp-wspark polyline { fill: none; stroke: var(--tp-color-primary); stroke-width: 1.5; stroke-linejoin: round; }
  .tp-wspark[data-tone="warning"] polyline { stroke: var(--tp-color-warning); }
  .tp-wspark[data-tone="error"] polyline { stroke: var(--tp-color-error); }
  .tp-card { position: relative; overflow: hidden; background: var(--tp-color-well); border: 1px solid var(--tp-color-line); border-radius: var(--tp-radius-md); padding: var(--tp-space-4); }
  .tp-card::before { content: ""; position: absolute; top: 0; left: 0; right: 0; height: 1px; background: var(--tp-prism-line); opacity: 0.6; pointer-events: none; }
  @media (min-width: 640px) { .tp-card { padding: var(--tp-space-6); } }
  .tp-label { font-size: var(--tp-text-ui); font-weight: 600; color: var(--tp-color-ink-subtle); margin: 0 0 var(--tp-space-2); }
  .tp-list { list-style: none; padding: 0; display: flex; flex-direction: column; gap: var(--tp-space-1); }
  .tp-list > li { display: flex; align-items: center; gap: var(--tp-space-3); min-height: 44px; margin: 0; padding: var(--tp-space-2) var(--tp-space-3); max-width: none; border-radius: var(--tp-radius-sm); }
  .tp-list > li:hover { background: var(--tp-color-wash); }
  .tp-list > li > label { margin: 0; display: flex; align-items: center; gap: var(--tp-space-3); }
  .tp-stat { display: flex; flex-direction: column; gap: var(--tp-space-1); }
  .tp-stat > strong { font-family: var(--tp-font-mono); font-size: var(--tp-text-h2); line-height: 1.25; font-weight: 600; font-variant-numeric: tabular-nums; }
  .tp-stat > span { font-size: var(--tp-text-micro); color: var(--tp-color-ink-subtle); }
  .tp-chip { display: inline-flex; align-items: center; max-width: 100%; overflow-wrap: anywhere; gap: var(--tp-space-1); min-height: 24px; padding: 0 var(--tp-space-3); border-radius: 999px; background: var(--tp-color-well); color: var(--tp-color-ink-muted); font-size: var(--tp-text-micro); }
  .tp-chip[data-tone="success"] { background: color-mix(in oklab, var(--tp-color-accent) 14%, var(--tp-color-sheet)); color: var(--tp-color-accent-deep); }
  .tp-chip[data-tone="warning"] { background: color-mix(in oklab, var(--tp-color-warning) 14%, var(--tp-color-sheet)); color: var(--tp-color-warning-ink); }
  .tp-chip[data-tone="error"] { background: color-mix(in oklab, var(--tp-color-error) 11%, var(--tp-color-sheet)); color: var(--tp-color-error-ink); }
  .tp-chip[data-tone="primary"] { background: color-mix(in oklab, var(--tp-color-primary) 11%, var(--tp-color-sheet)); color: var(--tp-color-primary-ink); }
  .tp-dot { display: inline-block; width: 8px; height: 8px; border-radius: 999px; background: var(--tp-color-ink-subtle); flex: none; }
  .tp-dot[data-tone="success"] { background: var(--tp-color-accent); }
  .tp-dot[data-tone="warning"] { background: var(--tp-color-warning); }
  .tp-dot[data-tone="error"] { background: var(--tp-color-error); }
  .tp-dot[data-tone="primary"] { background: var(--tp-color-primary); }
  /* Visual anchors (the build-apps skill's "Visual anchors"): icons from the SDK's Icon set or your own SVG, tiles
     that hold an icon or an emoji, avatars with initials, and emoji in the system's emoji font. */
  svg.tp-icon { display: inline-block; flex: none; vertical-align: -0.25em; overflow: visible; }
  button:has(> svg.tp-icon), a:has(> svg.tp-icon), .tp-segmented > button { display: inline-flex; align-items: center; justify-content: center; gap: var(--tp-space-2); }
  button.tp-icon-button { width: 40px; min-width: 40px; padding: 0; color: var(--tp-color-ink-muted); }
  button.tp-icon-button:hover { color: var(--tp-color-ink); }
  @media (pointer: coarse) { button.tp-icon-button { width: 44px; min-width: 44px; } }
  .tp-icon-tile { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 40px; height: 40px; border-radius: var(--tp-radius-sm); background: var(--tp-color-well); color: var(--tp-color-ink-muted); font-size: 20px; line-height: 1; }
  .tp-icon-tile[data-size="sm"] { width: 32px; height: 32px; font-size: 16px; }
  .tp-icon-tile[data-size="lg"] { width: 56px; height: 56px; border-radius: var(--tp-radius-md); font-size: 28px; }
  .tp-icon-tile[data-tone="primary"] { background: color-mix(in oklab, var(--tp-color-primary) 10%, var(--tp-color-sheet)); color: var(--tp-color-primary-ink); }
  .tp-icon-tile[data-tone="success"] { background: color-mix(in oklab, var(--tp-color-accent) 12%, var(--tp-color-sheet)); color: var(--tp-color-accent-deep); }
  .tp-icon-tile[data-tone="warning"] { background: color-mix(in oklab, var(--tp-color-warning) 12%, var(--tp-color-sheet)); color: var(--tp-color-warning-ink); }
  .tp-icon-tile[data-tone="error"] { background: color-mix(in oklab, var(--tp-color-error) 9%, var(--tp-color-sheet)); color: var(--tp-color-error-ink); }
  .tp-icon-tile[data-tone="sky"] { background: color-mix(in oklab, var(--tp-color-sky) 12%, var(--tp-color-sheet)); color: color-mix(in oklab, var(--tp-color-sky) 70%, var(--tp-color-ink)); }
  .tp-icon-tile[data-tone="indigo"] { background: color-mix(in oklab, var(--tp-color-indigo) 9%, var(--tp-color-sheet)); color: color-mix(in oklab, var(--tp-color-indigo) 80%, var(--tp-color-ink)); }
  .tp-icon-tile[data-tone="nova"] { background: color-mix(in oklab, var(--tp-color-nova) 8%, var(--tp-color-sheet)); color: color-mix(in oklab, var(--tp-color-nova) 75%, var(--tp-color-ink)); }
  .tp-avatar { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 32px; height: 32px; overflow: hidden; border-radius: 999px; background: var(--tp-color-well); color: var(--tp-color-ink-muted); font-size: var(--tp-text-micro); font-weight: 600; line-height: 1; }
  .tp-avatar[data-size="sm"] { width: 24px; height: 24px; }
  .tp-avatar[data-size="lg"] { width: 40px; height: 40px; font-size: var(--tp-text-ui); }
  .tp-avatar > img { width: 100%; height: 100%; object-fit: cover; }
  .tp-emoji { font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", "Twemoji Mozilla", sans-serif; font-style: normal; font-weight: 400; line-height: 1; }
  .tp-empty > .tp-icon-tile { display: flex; margin: 0 auto var(--tp-space-3); }
  .tp-empty > p { margin-inline: auto; }
  button.tp-tonal { background: color-mix(in oklab, var(--tp-color-primary) 11%, var(--tp-color-sheet)); color: var(--tp-color-primary-ink); }
  button.tp-tonal:hover { background: color-mix(in oklab, var(--tp-color-primary) 18%, var(--tp-color-sheet)); }
  .tp-notice { border: 1px solid color-mix(in oklab, var(--tp-color-sky) 24%, var(--tp-color-line)); background: color-mix(in oklab, var(--tp-color-sky) 12%, var(--tp-color-sheet)); border-radius: var(--tp-radius-md); padding: var(--tp-space-3) var(--tp-space-4); }
  .tp-notice[data-tone="success"] { border-color: color-mix(in oklab, var(--tp-color-accent) 26%, var(--tp-color-line)); background: color-mix(in oklab, var(--tp-color-accent) 12%, var(--tp-color-sheet)); }
  .tp-notice[data-tone="warning"] { border-color: color-mix(in oklab, var(--tp-color-warning) 32%, var(--tp-color-line)); background: color-mix(in oklab, var(--tp-color-warning) 14%, var(--tp-color-sheet)); }
  .tp-notice[data-tone="error"] { border-color: color-mix(in oklab, var(--tp-color-error) 28%, var(--tp-color-line)); background: color-mix(in oklab, var(--tp-color-error) 11%, var(--tp-color-sheet)); color: var(--tp-color-error-ink); }
  .tp-empty { text-align: center; color: var(--tp-color-ink-muted); padding: var(--tp-space-12) var(--tp-space-4); }
  .tp-skeleton { background: var(--tp-color-wash); border-radius: var(--tp-radius-xs); min-height: 1em; animation: tp-skeleton 1.4s ease-in-out infinite alternate; }
  .tp-segmented { display: inline-flex; flex-wrap: wrap; min-width: 0; max-width: 100%; background: var(--tp-color-well); border: 1px solid var(--tp-color-line); border-radius: var(--tp-radius-sm); padding: var(--tp-space-1); gap: var(--tp-space-1); margin: 0; }
  .tp-segmented > button { border: 0; background: transparent; min-height: 32px; padding: 4px var(--tp-space-3); }
  .tp-segmented > button[aria-pressed="true"], .tp-segmented > button[aria-selected="true"] { background: var(--tp-color-sheet); box-shadow: inset 0 0 0 1px var(--tp-color-line); }
  .tp-mono { font-family: var(--tp-font-mono); }

  /* Unified Prism Substrate interactive components (shared with Generative UI & @turnpanel/app-sdk/react). */
  .tp-surface-pane { position: relative; width: 100%; overflow: hidden; background: var(--tp-color-frame); border: 1px solid var(--tp-color-line); border-radius: var(--tp-radius-lg); container-type: inline-size; container-name: tp-surface; }
  .tp-surface-pane::before { content: ""; position: absolute; top: 0; left: 0; right: 0; height: 1px; background: var(--tp-prism-line); pointer-events: none; z-index: 2; }
  .tp-surface-pane[data-layout="single"] { background: var(--tp-color-sheet); }
  .tp-surface-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--tp-space-2); padding: var(--tp-space-3) var(--tp-space-4); border-bottom: 1px solid var(--tp-color-line); background: color-mix(in oklab, var(--tp-color-sheet) 70%, var(--tp-color-frame)); }
  .tp-surface-title { display: inline-flex; align-items: center; gap: var(--tp-space-2); min-width: 0; font-family: var(--tp-font-display); font-size: var(--tp-text-body); font-weight: 600; color: var(--tp-color-ink); margin: 0; }
  .tp-surface-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--tp-space-2); }
  .tp-surface-body { padding: var(--tp-space-3); }
  .tp-surface-pane[data-layout="single"] .tp-surface-body { padding: 0; }
  .tp-surface-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: var(--tp-space-3); }
  .tp-surface-pane[data-layout="single"] .tp-surface-grid { display: flex; flex-direction: column; gap: 0; }
  .tp-pane { position: relative; min-width: 0; grid-column: span 12 / span 12; display: flex; flex-direction: column; gap: var(--tp-space-3); background: var(--tp-color-sheet); border: 1px solid var(--tp-color-line); border-radius: var(--tp-radius-md); padding: var(--tp-space-4); }
  .tp-surface-pane[data-layout="single"] .tp-pane { border: 0; border-bottom: 1px solid var(--tp-color-line); border-radius: 0; background: transparent; }
  .tp-surface-pane[data-layout="single"] .tp-pane:last-child { border-bottom: 0; }
  .tp-pane-head { display: flex; align-items: center; justify-content: space-between; gap: var(--tp-space-2); min-width: 0; }
  .tp-pane-head h3, .tp-pane-head h4 { margin: 0; font-size: var(--tp-text-ui); font-weight: 600; color: var(--tp-color-ink); display: inline-flex; align-items: center; gap: var(--tp-space-2); min-width: 0; }
  @container tp-surface (min-width: 36rem) {
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="3"],
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="4"],
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="5"],
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="6"],
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="7"],
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="8"] { grid-column: span 6 / span 6; }
  }
  @container tp-surface (min-width: 50rem) {
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="3"] { grid-column: span 3 / span 3; }
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="4"] { grid-column: span 4 / span 4; }
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="5"] { grid-column: span 5 / span 5; }
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="6"] { grid-column: span 6 / span 6; }
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="7"] { grid-column: span 7 / span 7; }
    .tp-surface-pane[data-layout="tiled"] .tp-pane[data-span="8"] { grid-column: span 8 / span 8; }
  }

  .tp-metric { display: flex; flex-direction: column; gap: var(--tp-space-2); min-width: 0; }
  .tp-metric-head { display: flex; align-items: center; justify-content: space-between; gap: var(--tp-space-2); font-size: var(--tp-text-micro); color: var(--tp-color-ink-muted); font-weight: 500; }
  .tp-metric-val { font-family: var(--tp-font-mono); font-size: var(--tp-text-h2); line-height: 1.15; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--tp-color-ink); }
  .tp-metric-delta { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-family: var(--tp-font-mono); font-size: var(--tp-text-micro); font-weight: 500; background: var(--tp-color-well); color: var(--tp-color-ink-muted); }
  .tp-metric-delta[data-tone="success"] { background: color-mix(in oklab, var(--tp-color-accent) 14%, var(--tp-color-sheet)); color: var(--tp-color-accent-deep); }
  .tp-metric-delta[data-tone="warning"] { background: color-mix(in oklab, var(--tp-color-warning) 14%, var(--tp-color-sheet)); color: var(--tp-color-warning-ink); }
  .tp-metric-delta[data-tone="error"] { background: color-mix(in oklab, var(--tp-color-error) 12%, var(--tp-color-sheet)); color: var(--tp-color-error-ink); }
  .tp-sparkline { display: block; width: 100%; height: 42px; overflow: visible; }

  .tp-chart { display: flex; flex-direction: column; gap: var(--tp-space-3); width: 100%; min-width: 0; container-type: inline-size; }
  .tp-chart-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--tp-space-2); }
  .tp-chart-head h4 { margin: 0; font-size: var(--tp-text-ui); font-weight: 600; color: var(--tp-color-ink); }
  .tp-chart-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .tp-chart-pill { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 2px 10px; border-radius: 999px; border: 1px solid var(--tp-color-line); background: var(--tp-color-well); color: var(--tp-color-ink-muted); font-size: var(--tp-text-micro); font-weight: 500; }
  .tp-chart-pill[data-off="true"] { opacity: 0.45; text-decoration: line-through; }
  .tp-chart-tip { font-family: var(--tp-font-mono); font-size: var(--tp-text-micro); color: var(--tp-color-ink-muted); background: var(--tp-color-well); border: 1px solid var(--tp-color-line); border-radius: var(--tp-radius-xs); padding: 4px 10px; align-self: flex-start; font-variant-numeric: tabular-nums; }
  .tp-chart-svg { display: block; width: 100%; height: auto; overflow: visible; }
  .tp-chart-pie-wrap { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--tp-space-4); align-items: center; }
  @container (min-width: 24rem) { .tp-chart-pie-wrap { grid-template-columns: 180px minmax(0, 1fr); } }
  .tp-chart-funnel { display: flex; flex-direction: column; gap: var(--tp-space-2); }
  .tp-chart-funnel-row { display: flex; flex-direction: column; gap: 4px; }
  .tp-chart-funnel-track { width: 100%; height: 24px; border-radius: var(--tp-radius-xs); background: var(--tp-color-well); overflow: hidden; }
  .tp-chart-funnel-bar { height: 100%; border-radius: var(--tp-radius-xs); transition: width var(--tp-motion-base) var(--tp-motion-easeOut); }
  .tp-chart-gauges { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr)); gap: var(--tp-space-3); }
  .tp-chart-gauge { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: var(--tp-space-3); border-radius: var(--tp-radius-md); background: var(--tp-color-well); border: 1px solid var(--tp-color-line); }
  .tp-chart-heat { display: grid; gap: 4px; overflow-x: auto; }
  .tp-chart-heat-cell { min-height: 28px; display: flex; align-items: center; justify-content: center; border-radius: var(--tp-radius-xs); font-family: var(--tp-font-mono); font-size: var(--tp-text-micro); font-variant-numeric: tabular-nums; }

  .tp-datatable { display: flex; flex-direction: column; gap: var(--tp-space-3); min-width: 0; }
  .tp-datatable-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--tp-space-2); }
  .tp-datatable-wrap { overflow-x: auto; border: 1px solid var(--tp-color-line); border-radius: var(--tp-radius-md); background: var(--tp-color-sheet); }
  .tp-datatable-wrap table { margin: 0; }
  .tp-datatable-sort { min-height: 28px; padding: 2px 6px; border: 0; background: transparent; font-weight: 600; font-size: var(--tp-text-micro); color: var(--tp-color-ink-muted); }
  .tp-datatable-sort:hover { background: var(--tp-color-wash); color: var(--tp-color-ink); }
  .tp-datatable-expand td { background: var(--tp-color-frame); color: var(--tp-color-ink-muted); font-size: var(--tp-text-micro); }

  .tp-compare { display: flex; flex-direction: column; gap: var(--tp-space-3); min-width: 0; }
  .tp-compare-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: var(--tp-space-3); }
  .tp-compare-card { position: relative; overflow: hidden; display: flex; flex-direction: column; gap: var(--tp-space-3); padding: var(--tp-space-4); border-radius: var(--tp-radius-md); border: 1px solid var(--tp-color-line); background: var(--tp-color-well); }
  .tp-compare-card[data-recommended="true"] { border-color: color-mix(in oklab, var(--tp-color-accent) 42%, var(--tp-color-line)); background: color-mix(in oklab, var(--tp-color-accent) 8%, var(--tp-color-well)); }
  .tp-compare-card[data-recommended="true"]::before { content: ""; position: absolute; top: 0; left: 0; right: 0; height: 1px; background: var(--tp-prism-line); }
  .tp-compare-spec { display: flex; justify-content: space-between; gap: var(--tp-space-2); padding: 6px 0; border-top: 1px solid var(--tp-color-line); font-size: var(--tp-text-micro); }

  .tp-board { display: flex; flex-direction: column; gap: var(--tp-space-3); min-width: 0; }
  .tp-board-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: var(--tp-space-3); }
  .tp-board-col { display: flex; flex-direction: column; gap: var(--tp-space-2); padding: var(--tp-space-3); border-radius: var(--tp-radius-md); background: var(--tp-color-frame); border: 1px solid var(--tp-color-line); }
  .tp-board-item { display: flex; flex-direction: column; gap: 6px; padding: var(--tp-space-3); border-radius: var(--tp-radius-sm); background: var(--tp-color-sheet); border: 1px solid var(--tp-color-line); }

  .tp-calendar { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--tp-space-4); container-type: inline-size; }
  @container (min-width: 32rem) { .tp-calendar { grid-template-columns: minmax(0, 1fr) 210px; } }
  .tp-calendar-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 4px; }
  .tp-calendar-day { min-height: 36px; padding: 4px; border-radius: var(--tp-radius-xs); border: 1px solid transparent; background: transparent; font-family: var(--tp-font-mono); font-size: var(--tp-text-micro); }
  .tp-calendar-day:hover { background: var(--tp-color-wash); }
  .tp-calendar-day[data-selected="true"] { background: var(--tp-prism-btn); color: var(--tp-color-primary-content); font-weight: 600; }
  .tp-calendar-slots { display: flex; flex-direction: column; gap: var(--tp-space-2); }

  .tp-simulator { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--tp-space-4); container-type: inline-size; }
  @container (min-width: 34rem) { .tp-simulator { grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr); } }
  .tp-simulator-kpi { padding: var(--tp-space-4); border-radius: var(--tp-radius-md); border: 1px solid var(--tp-color-line); background: var(--tp-color-well); display: flex; flex-direction: column; gap: 4px; }
  .tp-simulator-kpi[data-primary="true"] { border-color: color-mix(in oklab, var(--tp-color-sky) 36%, var(--tp-color-line)); background: color-mix(in oklab, var(--tp-color-sky) 9%, var(--tp-color-well)); }

  .tp-btn-sm { min-height: 32px; padding: 4px 10px; }
  .tp-forecast { display: flex; flex-direction: column; gap: var(--tp-space-3); min-width: 0; }
  .tp-forecast-days { display: grid; grid-template-columns: repeat(auto-fit, minmax(84px, 1fr)); gap: var(--tp-space-2); }
  .tp-forecast-day { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: var(--tp-space-3) var(--tp-space-2); border-radius: var(--tp-radius-md); border: 1px solid var(--tp-color-line); background: var(--tp-color-well); }
  .tp-forecast-day[data-active="true"] { border-color: color-mix(in oklab, var(--tp-color-sky) 44%, var(--tp-color-line)); background: color-mix(in oklab, var(--tp-color-sky) 11%, var(--tp-color-sheet)); }

  .tp-poll { display: flex; flex-direction: column; gap: var(--tp-space-2); min-width: 0; }
  .tp-poll-opt { position: relative; overflow: hidden; display: flex; align-items: center; justify-content: space-between; gap: var(--tp-space-3); width: 100%; text-align: left; padding: 10px var(--tp-space-3); border-radius: var(--tp-radius-sm); border: 1px solid var(--tp-color-line); background: var(--tp-color-well); }
  .tp-poll-opt[data-picked="true"] { border-color: color-mix(in oklab, var(--tp-color-accent) 44%, var(--tp-color-line)); }
  .tp-poll-fill { position: absolute; inset: 0 auto 0 0; background: color-mix(in oklab, var(--tp-color-sky) 14%, transparent); pointer-events: none; transition: width var(--tp-motion-base) var(--tp-motion-easeOut); }
  .tp-poll-opt[data-picked="true"] .tp-poll-fill { background: color-mix(in oklab, var(--tp-color-accent) 18%, transparent); }

  .tp-diff { display: flex; flex-direction: column; gap: var(--tp-space-2); min-width: 0; }
  .tp-diff-code { margin: 0; padding: var(--tp-space-2) 0; border-radius: var(--tp-radius-md); border: 1px solid var(--tp-color-line); background: var(--tp-color-frame); overflow-x: auto; font-family: var(--tp-font-mono); font-size: var(--tp-text-micro); line-height: 1.55; }
  .tp-diff-line { display: grid; grid-template-columns: 3.5rem minmax(0, 1fr); gap: var(--tp-space-2); padding: 1px var(--tp-space-3); white-space: pre; }
  .tp-diff-line[data-kind="add"] { background: color-mix(in oklab, var(--tp-color-accent) 13%, transparent); color: var(--tp-color-accent-deep); }
  .tp-diff-line[data-kind="del"] { background: color-mix(in oklab, var(--tp-color-error) 13%, transparent); color: var(--tp-color-error-ink); }

  .tp-map { display: flex; flex-direction: column; gap: var(--tp-space-3); min-width: 0; container-type: inline-size; }
  .tp-map-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--tp-space-3); }
  @container (min-width: 44rem) { .tp-map-layout { grid-template-columns: minmax(0, 1fr) 256px; } }
  .tp-map-viewport { position: relative; min-height: 360px; overflow: hidden; border-radius: var(--tp-radius-md); border: 1px solid var(--tp-color-line); background: var(--tp-color-frame); cursor: grab; touch-action: none; overscroll-behavior: contain; user-select: none; }
  .tp-map-viewport:active { cursor: grabbing; }
  .tp-map-pin { position: absolute; transform: translate(-50%, -50%); min-height: 32px; width: 32px; height: 32px; padding: 0; border-radius: 999px; border: 2px solid var(--tp-color-sheet); display: inline-flex; align-items: center; justify-content: center; font-family: var(--tp-font-mono); font-size: var(--tp-text-micro); font-weight: 600; color: var(--tp-color-primary-content); }
  .tp-map-popup { position: absolute; z-index: 20; width: min(260px, calc(100% - 24px)); transform: translate(-50%, calc(-100% - 20px)); padding: var(--tp-space-3); border-radius: var(--tp-radius-md); border: 1px solid var(--tp-color-line); background: var(--tp-color-sheet); }
  .tp-map-popup[data-below="true"] { transform: translate(-50%, 20px); }
  .tp-map-hud { position: absolute; left: 10px; right: 10px; bottom: 10px; z-index: 10; display: flex; justify-content: space-between; gap: var(--tp-space-2); pointer-events: none; }
  .tp-map-zoom { position: absolute; right: 10px; bottom: 44px; z-index: 10; display: flex; flex-direction: column; gap: 2px; padding: 2px; border-radius: var(--tp-radius-sm); border: 1px solid var(--tp-color-line); background: var(--tp-color-sheet); }
  .tp-map-zoom > button { min-height: 32px; width: 32px; padding: 0; border: 0; background: transparent; }
  .tp-map-list { display: flex; flex-direction: column; gap: 6px; max-height: 360px; overflow-y: auto; }
  @media (pointer: coarse) {
    button, .tp-segmented > button, button.tp-chip, a.tp-chip, .tp-btn-sm, .tp-chart-pill, .tp-datatable-sort, .tp-calendar-day, .tp-map-zoom > button { min-height: 44px; min-width: 44px; }
  }
  @keyframes tp-skeleton { from { opacity: 0.6; } to { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .tp-skeleton { animation: none; } button { transition: none; } .tp-wbar-fill, .tp-wring-arc, .tp-widget-toggle svg { transition: none; } }
}
/* iOS zooms the page in when a text box under 16px is focused and stays zoomed, so every scroll after drifts
   sideways. On touch screens fields are at least 16px, as in TurnPanel itself. Outside the layer on purpose, so it
   wins over an app's own smaller field text. */
@media (pointer: coarse) {
  input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"]), textarea, select {
    font-size: max(16px, 1em);
  }
}
@media print {
  html[data-mount="print"] body { padding: 0; }
}
`;

/** Tokens, then the base layer: the CSS the host puts before an app's own. */
export function hostStylesheet(): string {
  return `${fontFacesCss()}${tokensCss()}${BASE}`;
}
