import { createHash } from "node:crypto";
import { GESTURE_RELAY_HASH, GESTURE_RELAY_JS } from "./gesture-relay.js";
import { KEY_RELAY_HASH, KEY_RELAY_JS } from "./key-relay.js";
import { VISIBILITY_RELAY_HASH, VISIBILITY_RELAY_JS } from "./visibility-relay.js";

/**
 * The host's own scripts in every served app page (apps.md §2), in the order they run: the gesture and key relays,
 * then the visibility relay.
 */
export const HOST_SCRIPTS: readonly string[] = [GESTURE_RELAY_JS, KEY_RELAY_JS, VISIBILITY_RELAY_JS];

/** The CSP sources that let exactly those scripts run. */
export const HOST_SCRIPT_HASHES: readonly string[] = [
  GESTURE_RELAY_HASH,
  KEY_RELAY_HASH,
  VISIBILITY_RELAY_HASH,
];

/**
 * The page as served: the built document with the host's scripts early in its head, before the app's own script.
 * They go after the build's charset line (the first thing in the head, before any app content), so a string in the
 * app's CSS or code can never be mistaken for the place to put them.
 */
export function servedAppPage(html: string): string {
  const tags = HOST_SCRIPTS.map((js) => `<script>${js}</script>`).join("");
  const marker = /<meta charset="utf-8">/i.exec(html) ?? /<head>/i.exec(html);
  if (!marker) return tags + html;
  const at = marker.index + marker[0].length;
  return `${html.slice(0, at)}\n${tags}${html.slice(at)}`;
}

const HOST_SCRIPTS_DIGEST = createHash("sha256")
  .update(HOST_SCRIPT_HASHES.join(" "))
  .digest("hex")
  .slice(0, 16);

/**
 * The entity tag of a served page: its build and the host's scripts, the only two things that change what is sent
 * for one address, so a server update that changes a relay never leaves a cached page with the old one.
 */
export function appPageTag(buildId: string): string {
  return `"${buildId}-${HOST_SCRIPTS_DIGEST}"`;
}
