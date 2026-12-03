import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The folders in `dir`, newest name first; puppeteer's cache also keeps a `.metadata` file beside them. */
function folders(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
}

/**
 * Finds a Chrome for Testing, Chromium or Chrome on this machine, for tests that need a real
 * browser. Returns null when there is none, so such a test can skip with a message.
 */
export function findChrome(): string | null {
  const candidates: string[] = [];
  // chrome-headless-shell first: where a full Chrome cannot draw (a sandboxed CI job, no GPU) it still answers screenshots.
  const shells = join(homedir(), ".cache", "puppeteer", "chrome-headless-shell");
  if (existsSync(shells)) {
    for (const v of folders(shells)) {
      for (const dir of folders(join(shells, v)))
        candidates.push(
          join(shells, v, dir, "chrome-headless-shell"),
          join(shells, v, dir, "chrome-headless-shell.exe"),
        );
    }
  }
  const cache = join(homedir(), ".cache", "puppeteer", "chrome");
  if (existsSync(cache)) {
    for (const v of folders(cache)) {
      candidates.push(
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
        join(cache, v, "chrome-linux64", "chrome"),
        join(cache, v, "chrome-win64", "chrome.exe"),
      );
    }
  }
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  );
  return candidates.find((p) => existsSync(p)) ?? null;
}
