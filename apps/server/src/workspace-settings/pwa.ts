import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import type { Context, Hono } from "hono";
import type { AppEnv } from "../http/app.js";
import type { Database } from "../storage/database.js";
import { LOGO_PATH, logoHeaders } from "./logo.js";

/**
 * The installed app's name and icon (screens.md section 7, "Installed app"): the web app manifest and the
 * apple-touch icon follow the organization's name and logo, else they are TurnPanel's. The logo is drawn into
 * square PNGs here, since a home screen takes neither an SVG nor a picture of any shape.
 */

export const DEFAULT_APP_NAME = "TurnPanel";

/** Each picture the installed app needs: its size, the share of it the logo fills, and what is behind the logo. */
export const PWA_ICONS = {
  "icon-192.png": { size: 192, fill: 1, background: null },
  "icon-512.png": { size: 512, fill: 1, background: null },
  // A launcher crops a maskable icon to its own shape, keeping only the middle 80% circle for sure, so the logo
  // sits inside the square that circle holds, on white.
  "icon-maskable-512.png": { size: 512, fill: 0.56, background: "#ffffff" },
  // iOS paints transparency black, so the logo goes on white.
  "apple-touch-icon.png": { size: 180, fill: 1, background: "#ffffff" },
} as const;

export type PwaIcon = keyof typeof PWA_ICONS;

const isIcon = (name: string): name is PwaIcon => Object.hasOwn(PWA_ICONS, name);

/** Where the organization's icons are served: `/api/sign-in/logo/<icon>?v=<version>`. */
export const iconUrl = (icon: PwaIcon, version: number): string => `${LOGO_PATH}/${icon}?v=${version}`;

/** Browser chrome colours per theme, the same as the UI's (apps/ui/src/design/theme.ts). */
const THEMES = {
  light: { background: "#f2f5fc", theme: "#e9eef8" },
  dark: { background: "#0b0f1e", theme: "#070a14" },
} as const;

/** The web app manifest for one theme: the organization's name and icons when it has them, else TurnPanel's. */
export function pwaManifest(input: {
  name: string | null;
  logoVersion: number | null;
  theme: "light" | "dark";
}): Record<string, unknown> {
  const name = input.name?.trim() || DEFAULT_APP_NAME;
  const v = input.logoVersion;
  const src = (icon: PwaIcon) => (v === null ? `/icons/${icon}` : iconUrl(icon, v));
  return {
    id: "/turnpanel",
    name,
    short_name: name,
    description: "Your private AI workspace, running on your own machine.",
    start_url: "/?source=pwa",
    scope: "/",
    display: "standalone",
    display_override: ["standalone", "browser"],
    background_color: THEMES[input.theme].background,
    theme_color: THEMES[input.theme].theme,
    categories: ["productivity", "utilities"],
    icons: [
      { src: src("icon-192.png"), sizes: "192x192", type: "image/png", purpose: "any" },
      { src: src("icon-512.png"), sizes: "512x512", type: "image/png", purpose: "any" },
      { src: src("icon-maskable-512.png"), sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}

let ready: Promise<void> | undefined;

/** Loads the renderer once; it is WebAssembly, so it runs the same on every platform. Loading it twice is refused. */
export function loadRenderer(): Promise<void> {
  ready ??= initWasm(
    readFileSync(createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm")),
  ).catch((e) => {
    ready = undefined;
    throw e;
  });
  return ready;
}

/** The types the renderer reads. WebP isn't one, so a WebP logo leaves the installed app with TurnPanel's icon. */
const DRAWABLE = new Set(["image/png", "image/jpeg", "image/svg+xml"]);

/**
 * Draws a logo into a square PNG: scaled to fit (never cropped or stretched) and centred, over the background or
 * left transparent. Null when the picture can't be drawn or draws nothing, so the caller shows the default.
 */
export async function renderIcon(
  logo: { type: string; bytes: Uint8Array },
  spec: { size: number; fill: number; background: string | null },
): Promise<Buffer | null> {
  if (!DRAWABLE.has(logo.type)) return null;
  await loadRenderer();
  const { size, fill, background } = spec;
  const inner = Math.round(size * fill);
  const at = Math.round((size - inner) / 2);
  const href = `data:${logo.type};base64,${Buffer.from(logo.bytes).toString("base64")}`;
  const picture = `<image x="${at}" y="${at}" width="${inner}" height="${inner}" preserveAspectRatio="xMidYMid meet" xlink:href="${href}"/>`;
  const svg = (behind: string | null) =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${behind ? `<rect width="${size}" height="${size}" fill="${behind}"/>` : ""}${picture}</svg>`;
  try {
    // Drawn without the background first: a picture the renderer couldn't read leaves every pixel empty.
    const bare = new Resvg(svg(null), { font: { loadSystemFonts: false } }).render();
    const pixels = bare.pixels;
    let drawn = false;
    for (let i = 3; i < pixels.length; i += 4)
      if (pixels[i] !== 0) {
        drawn = true;
        break;
      }
    if (!drawn) return null;
    const png = background
      ? new Resvg(svg(background), { font: { loadSystemFonts: false } }).render().asPng()
      : bare.asPng();
    return Buffer.from(png);
  } catch {
    return null;
  }
}

interface LogoRow {
  content_type: string | null;
  data: Uint8Array | null;
  version: number;
}

/**
 * The installed app's routes: both themes' manifests, the apple-touch icon at the address iOS asks for, and the
 * organization's icons (on Personal, the instance's). Requests from inside a space get TurnPanel's, as with the
 * logo itself. Nothing here is cached by version except the icons, so a new name or logo is what the next install
 * reads.
 */
export function mountPwaRoutes(
  app: Hono<AppEnv>,
  d: { db: Database; name(): string | null; uiDir?: string },
): void {
  const rendered = new Map<string, Promise<Buffer | null>>();
  let renderedVersion = -1;

  const branded = (c: Context<AppEnv>): boolean => c.get("origin").origin !== "internal";
  const logo = (c: Context<AppEnv>): LogoRow | null => {
    if (!branded(c)) return null;
    const r = d.db.get<LogoRow>("select content_type, data, version from workspace_logo where id = 1");
    return r?.data && r.content_type ? r : null;
  };
  /** The logo drawn as one icon, kept for as long as the logo stays the same; null when it can't be drawn. */
  const draw = (r: LogoRow, icon: PwaIcon): Promise<Buffer | null> => {
    if (r.version !== renderedVersion) {
      rendered.clear();
      renderedVersion = r.version;
    }
    let png = rendered.get(icon);
    if (!png) {
      png = renderIcon({ type: r.content_type as string, bytes: r.data as Uint8Array }, PWA_ICONS[icon]);
      rendered.set(icon, png);
    }
    return png;
  };

  const manifest = (theme: "light" | "dark") => async (c: Context<AppEnv>) => {
    const r = logo(c);
    // The icons are listed only when the logo really draws, or the installed app would have no icon at all.
    const drawable = r ? (await draw(r, "icon-512.png")) !== null : false;
    const body = pwaManifest({
      name: branded(c) ? d.name() : null,
      logoVersion: r && drawable ? r.version : null,
      theme,
    });
    return c.body(JSON.stringify(body), 200, {
      "content-type": "application/manifest+json; charset=utf-8",
      "cache-control": "no-cache",
    });
  };
  app.get("/manifest.webmanifest", manifest("light"));
  app.get("/manifest-dark.webmanifest", manifest("dark"));

  const defaultFile = (c: Context<AppEnv>, path: string) => {
    const file = d.uiDir ? join(d.uiDir, path) : null;
    if (!file || !existsSync(file)) return c.text("Not found", 404);
    return c.body(readFileSync(file), 200, { "content-type": "image/png", "cache-control": "no-cache" });
  };

  // iOS reads the page's apple-touch-icon link, and asks these addresses itself when there is none.
  for (const path of ["/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"])
    app.get(path, async (c) => {
      const r = logo(c);
      const png = r ? await draw(r, "apple-touch-icon.png") : null;
      if (!png) return defaultFile(c, "apple-touch-icon.png");
      return c.body(new Uint8Array(png), 200, { ...logoHeaders("image/png", false) });
    });

  app.get(`${LOGO_PATH}/:icon`, async (c) => {
    const icon = c.req.param("icon");
    if (!isIcon(icon)) return c.text("Not found", 404);
    const r = logo(c);
    const png = r ? await draw(r, icon) : null;
    // No logo, or one that can't be drawn: TurnPanel's icon, never an empty one.
    if (!png)
      return icon === "apple-touch-icon.png" ? defaultFile(c, icon) : c.redirect(`/icons/${icon}`, 302);
    const cacheable = c.req.query("v") === String(r?.version);
    return c.body(new Uint8Array(png), 200, logoHeaders("image/png", cacheable));
  });
}
