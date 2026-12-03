import { useEffect } from "react";
import { toast } from "../design/toast";

/**
 * Notices when this page is an older build of the UI than the one the server now serves (after an update or a
 * redeploy, with a tab left open), and offers a reload. An old page talking to a newer API sends inputs the API
 * no longer takes, so its errors make no sense to the person until they reload.
 *
 * A build names its entry script by content hash (`/assets/index-<hash>.js`), so comparing the entry this page
 * runs with the one in the server's index.html tells builds apart without any version stamping, including
 * builds from source. A development server has no hashed entry, and then nothing is checked.
 */

const ENTRY = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']*\/assets\/[^"']+\.js)["']/i;

/** The path of the hashed entry script an index.html loads, or null when it has none. */
export function entryOf(html: string): string | null {
  const src = html.match(ENTRY)?.[1];
  if (!src) return null;
  try {
    return new URL(src, "http://x").pathname;
  } catch {
    return null;
  }
}

/** The entry script this page runs, read from the page itself. */
function runningEntry(): string | null {
  if (typeof document === "undefined") return null;
  for (const s of document.querySelectorAll<HTMLScriptElement>("script[type=module][src]")) {
    const path = new URL(s.src, window.location.href).pathname;
    if (path.startsWith("/assets/") && path.endsWith(".js")) return path;
  }
  return null;
}

const MIN_GAP = 60_000;
/** Even a forced check (after a refused input) waits this long after the last one. */
const FORCED_GAP = 5_000;
const EVERY = 10 * 60_000;

let lastCheck = 0;
let inFlight = false;
let offered = false;

/**
 * Asks the server for its current index.html and offers a reload when it names another entry script. Asks
 * at most once a minute, or every few seconds with `force`, and offers the reload once per page.
 */
export async function checkForNewBuild(force = false): Promise<boolean> {
  if (offered || inFlight) return offered;
  const mine = runningEntry();
  if (!mine) return false;
  const now = Date.now();
  if (now - lastCheck < (force ? FORCED_GAP : MIN_GAP)) return false;
  lastCheck = now;
  inFlight = true;
  try {
    // A plain fetch is not a navigation, so the shell worker lets it through to the server.
    const res = await fetch("/", { cache: "no-store", credentials: "same-origin" });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return false;
    const served = entryOf(await res.text());
    if (!served || served === mine) return false;
    offered = true;
    toast({
      title: "TurnPanel has been updated",
      body: "This page is from an older version. Reload to get the new one, or some actions may fail.",
      duration: 0,
      action: { label: "Reload", run: () => window.location.reload() },
    });
    return true;
  } catch {
    // Offline or the server is restarting: the next check will tell.
    return false;
  } finally {
    inFlight = false;
  }
}

/** Checks when the page comes back into view or online, and every ten minutes while it stays open. */
export function useStaleBuildCheck(): void {
  useEffect(() => {
    if (!runningEntry()) return;
    const check = () => {
      if (document.visibilityState === "visible") void checkForNewBuild();
    };
    const timer = window.setInterval(check, EVERY);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    window.addEventListener("online", check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("online", check);
    };
  }, []);
}

/** For tests: forget earlier checks. */
export function resetStaleBuildCheck(): void {
  lastCheck = 0;
  inFlight = false;
  offered = false;
}
