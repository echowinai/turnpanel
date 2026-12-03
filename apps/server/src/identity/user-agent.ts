/**
 * The kind of client a user agent names: browser family and operating system, or a non-browser
 * client's product name. Shown on a person's device list and used for session binding below.
 */
export function clientKind(userAgent: string): string {
  const ua = userAgent.toLowerCase();
  const os = ua.includes("windows")
    ? "windows"
    : ua.includes("iphone") || ua.includes("ipad")
      ? "ios"
      : ua.includes("mac os") || ua.includes("macintosh")
        ? "macos"
        : ua.includes("android")
          ? "android"
          : ua.includes("linux")
            ? "linux"
            : "other";
  const browser = ua.includes("edg/")
    ? "edge"
    : ua.includes("firefox/") || ua.includes("fxios/")
      ? "firefox"
      : ua.includes("chrome/") || ua.includes("crios/") || ua.includes("chromium/")
        ? "chromium"
        : ua.includes("safari/")
          ? "safari"
          : // Non-browser clients (the CLI, scripts) are bound by their product name.
            (ua.split("/")[0]?.trim() ?? "other");
  return `${browser}:${os}`;
}

const BROWSERS = new Set(["edge", "firefox", "chromium", "safari"]);
const isBrowser = (kind: string) => BROWSERS.has(kind.split(":")[0] ?? "");

/**
 * What a session is bound to (identity.md section 4). A browser session stays valid in any browser user agent,
 * because a browser changes its own on request: a developer tools device view, a phone's "request desktop
 * site" and iPadOS switching between its iPad and Mac agents all present another browser and operating system,
 * and binding to those signed people out mid-session. A browser's cookie used by a non-browser client (a
 * script, the CLI) is still refused, and a non-browser client stays bound to its product name.
 */
export function sameClient(created: string, now: string): boolean {
  const a = clientKind(created);
  const b = clientKind(now);
  if (isBrowser(a) || isBrowser(b)) return isBrowser(a) && isBrowser(b);
  return a === b;
}
