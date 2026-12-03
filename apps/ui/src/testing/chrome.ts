import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { compile } from "tailwindcss";

/** The folders in `dir`, newest name first. */
function folders(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
}

/**
 * Finds a Chrome for Testing, Chromium or Chrome for the UI's real-browser tests, in the order the server's own
 * browser tests look (puppeteer's cache first, as CI installs it there). Null when there is none, so the test
 * can skip and say so.
 */
export function findChrome(): string | null {
  const candidates: string[] = [];
  const shells = join(homedir(), ".cache", "puppeteer", "chrome-headless-shell");
  for (const v of folders(shells))
    for (const dir of folders(join(shells, v)))
      candidates.push(
        join(shells, v, dir, "chrome-headless-shell"),
        join(shells, v, dir, "chrome-headless-shell.exe"),
      );
  const cache = join(homedir(), ".cache", "puppeteer", "chrome");
  for (const v of folders(cache))
    candidates.push(
      join(cache, v, "chrome-linux64", "chrome"),
      join(cache, v, "chrome-win64", "chrome.exe"),
      join(
        cache,
        v,
        "chrome-mac-arm64",
        "Google Chrome for Testing.app",
        "Contents",
        "MacOS",
        "Google Chrome for Testing",
      ),
      join(
        cache,
        v,
        "chrome-mac-x64",
        "Google Chrome for Testing.app",
        "Contents",
        "MacOS",
        "Google Chrome for Testing",
      ),
    );
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  );
  return candidates.find((p) => existsSync(p)) ?? null;
}

const UI_SRC = join(process.cwd(), "apps/ui/src");
const require = createRequire(import.meta.url);

/**
 * The UI's real stylesheet for `html`: index.css and the given sheets of its own, run through Tailwind for exactly
 * the classes the markup uses. Vitest leaves CSS out, so a test that measures layout builds it here.
 */
export async function uiStylesheet(html: string, sheets: string[] = []): Promise<string> {
  const source = [
    readFileSync(join(UI_SRC, "index.css"), "utf8"),
    ...sheets.map((s) => readFileSync(join(UI_SRC, s), "utf8")),
  ].join("\n");
  const compiler = await compile(source, {
    base: UI_SRC,
    loadStylesheet: async (id, base) => {
      const path = id === "tailwindcss" ? require.resolve("tailwindcss/index.css") : join(base, id);
      return { path, base: dirname(path), content: readFileSync(path, "utf8") };
    },
  });
  const candidates = new Set<string>();
  for (const m of html.matchAll(/class="([^"]*)"/g))
    for (const c of (m[1] ?? "").split(/\s+/)) if (c) candidates.add(c);
  return compiler.build([...candidates]);
}
