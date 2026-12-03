import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The biggest icon.svg an app may ship (apps.md section 1). */
export const ICON_MAX_BYTES = 64 * 1024;

/** Things that have no place in an icon: scripts, embedded pages, event handlers, links out. */
const FORBIDDEN: [RegExp, string][] = [
  [/<\s*script/i, "a <script>"],
  [/<\s*foreignObject/i, "a <foreignObject>"],
  [/<\s*iframe|<\s*embed|<\s*object/i, "an embedded page"],
  [/\son[a-z]+\s*=/i, "an event handler"],
  [/javascript:/i, "a javascript: link"],
  [/<!ENTITY/i, "an entity declaration"],
  [
    /(?:xlink:)?href\s*=\s*["']\s*(?!#|data:image\/(?:png|jpeg|webp|gif);base64,)/i,
    "a link to anything but a shape in the file",
  ],
];

/**
 * Whether text is an SVG picture and nothing more: the one check for every SVG TurnPanel serves as an image (app
 * icons, the organization's logo). Null when it is fine.
 */
export function svgTextProblem(
  text: string,
): { kind: "not_svg" } | { kind: "forbidden"; what: string } | null {
  if (!/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) return { kind: "not_svg" };
  for (const [pattern, what] of FORBIDDEN) if (pattern.test(text)) return { kind: "forbidden", what };
  return null;
}

/** Sentences about the icon file, empty when it is fine. Checked when the app is written, tested and installed. */
export function iconProblems(appDir: string, icon: string | undefined): string[] {
  if (!icon) return [];
  const say = (m: string) => [`manifest.json icon: ${m}`];
  if (!/\.svg$/i.test(icon)) return say(`${icon} isn't an SVG. Use a file ending in .svg, like icon.svg.`);
  const file = join(appDir, icon);
  if (!existsSync(file)) return say(`${icon} doesn't exist. Write it with apps.write or remove the field.`);
  const size = statSync(file).size;
  if (size > ICON_MAX_BYTES)
    return say(`${icon} is ${Math.ceil(size / 1024)} KiB; the limit is ${ICON_MAX_BYTES / 1024} KiB.`);
  const problem = svgTextProblem(readFileSync(file, "utf8"));
  if (problem?.kind === "not_svg") return say(`${icon} isn't an SVG document (it should start with <svg).`);
  if (problem) return say(`${icon} contains ${problem.what}. An icon is a picture only.`);
  return [];
}

/** The icon's text and a cache key, or null when there is none or it isn't acceptable. */
export function readIcon(appDir: string, icon: string | undefined): { svg: string; version: number } | null {
  if (!icon || iconProblems(appDir, icon).length > 0) return null;
  const file = join(appDir, icon);
  return { svg: readFileSync(file, "utf8"), version: Math.floor(statSync(file).mtimeMs) };
}

/** Served as an image only: no scripts, no loads, sandboxed even if opened directly. */
export function iconHeaders(): Record<string, string> {
  return {
    "content-type": "image/svg+xml; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": "private, max-age=300",
  };
}
