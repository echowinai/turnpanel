import { closeSync, existsSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The folder the packaged helpers live in: `<prefix>/bin`, found from the running server's entry (`<prefix>/server/dist/main.js`). */
function installBinDir(): string | undefined {
  const entry = process.argv[1];
  return entry ? join(dirname(entry), "..", "..", "bin") : undefined;
}

/**
 * The install prefix of a packaged build (`<prefix>/server/dist/main.js`), when this looks like one: it holds
 * `bin/` beside `server/`. Undefined when running from a source checkout.
 */
export function installPrefix(): string | undefined {
  const entry = process.argv[1];
  if (!entry) return undefined;
  const prefix = join(dirname(entry), "..", "..");
  return existsSync(join(prefix, "server")) && existsSync(join(prefix, "bin")) ? prefix : undefined;
}

/** Where a helper is in a source checkout (this file is two folders below its package). */
export const repoPath = (relative: string): string =>
  fileURLToPath(new URL(`../../../${relative}`, import.meta.url));

/**
 * The default path of a helper program (turnpanel-vmm, gvproxy, llama-server, tp-guest): next to the
 * server in a packaged install, else the development path. The one place that decides this.
 */
export function defaultBinary(names: { packaged: string; dev: string }): string {
  const dir = installBinDir();
  if (dir) {
    const candidate = join(dir, names.packaged);
    if (existsSync(candidate)) return candidate;
  }
  return names.dev;
}

/**
 * Whether a Linux program is Ubuntu's snap Chromium (the `/snap/bin` launcher, or the `/usr/bin/chromium-browser`
 * script that runs it). Snap confinement keeps it out of a profile under TurnPanel's data folder and it can leave
 * the DevTools pipe unanswered, so it can't be the browser of a space (browser.md section 1).
 */
export function isSnapLauncher(path: string): boolean {
  try {
    if (realpathSync(path).startsWith("/snap/")) return true;
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(4096);
      const read = readSync(fd, head, 0, head.length, 0);
      const text = head.subarray(0, read).toString("latin1");
      return text.startsWith("#!") && /\bsnap\b/.test(text);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * A Chromium already on this computer, for the browser of spaces on the host when TurnPanel can't download its own
 * (browser.md section 1): Chrome for Testing first, then a system Chromium or Chrome. Undefined when none is found.
 */
export function findChromium(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const macApps = (app: string, binary: string) => [
    join("/Applications", app, "Contents", "MacOS", binary),
    // A person who isn't an administrator installs Chrome in their own Applications folder.
    ...(env.HOME ? [join(env.HOME, "Applications", app, "Contents", "MacOS", binary)] : []),
  ];
  const fixed: string[] =
    platform === "darwin"
      ? [
          ...macApps("Google Chrome for Testing.app", "Google Chrome for Testing"),
          ...macApps("Chromium.app", "Chromium"),
          ...macApps("Google Chrome.app", "Google Chrome"),
          ...macApps("Microsoft Edge.app", "Microsoft Edge"),
        ]
      : platform === "win32"
        ? [
            join(env.ProgramFiles ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
            join(
              env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
              "Google",
              "Chrome",
              "Application",
              "chrome.exe",
            ),
            join(env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
            join(env.LOCALAPPDATA ?? "", "Chromium", "Application", "chrome.exe"),
            // Every Windows PC has Edge, a Chromium that takes the same DevTools flags; it comes last so an installed
            // Chrome is preferred.
            join(
              env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
              "Microsoft",
              "Edge",
              "Application",
              "msedge.exe",
            ),
            join(env.ProgramFiles ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
          ]
        : [];
  for (const candidate of fixed) if (existsSync(candidate)) return candidate;
  if (platform === "darwin" || platform === "win32") return undefined;
  const names = [
    "chrome-for-testing",
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
  ];
  for (const dir of (env.PATH ?? "").split(":")) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (dir && existsSync(candidate) && !isSnapLauncher(candidate)) return candidate;
    }
  }
  return undefined;
}
