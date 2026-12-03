import { createHash } from "node:crypto";

/**
 * What an app frame gets when it asks for a build that is no longer there (apps.md §2, "A version that is gone"):
 * the app was updated or rebuilt since its page was opened, and the frame (re)loaded the old address. Instead of an
 * error body, which the frame would show as raw JSON, it is a small page whose one script tells the host
 * (`tp:stale-build`, `StaleBuild` in `@turnpanel/app-sdk/protocol`), and `AppFrame` opens the app again on its
 * current build. Without a host that understands it, the page says in words what to do.
 */
export const STALE_PAGE_JS = `parent.postMessage({ type: "tp:stale-build" }, "*");`;

/** The CSP source that lets exactly this script run. */
export const STALE_PAGE_HASH = `sha256-${createHash("sha256").update(STALE_PAGE_JS).digest("base64")}`;

export const STALE_PAGE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<title>This app was updated</title><script>${STALE_PAGE_JS}</script></head>
<body><p>This app was updated. Reload it to open the new version.</p></body></html>`;

/** The headers of the stale page: the same lockdown as an app's page, with only its own script allowed. */
export function stalePageHeaders(): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": [
      "default-src 'none'",
      `script-src '${STALE_PAGE_HASH}'`,
      "form-action 'none'",
      "base-uri 'none'",
      "frame-ancestors 'self'",
      "sandbox allow-scripts",
    ].join("; "),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": "no-store",
  };
}
