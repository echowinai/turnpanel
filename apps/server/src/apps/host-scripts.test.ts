import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { appContentSecurityPolicy } from "./build.js";
import { GESTURE_RELAY_HASH, GESTURE_RELAY_JS } from "./gesture-relay.js";
import { HOST_SCRIPT_HASHES, servedAppPage } from "./host-scripts.js";
import { KEY_RELAY_HASH, KEY_RELAY_JS } from "./key-relay.js";
import { VISIBILITY_RELAY_HASH, VISIBILITY_RELAY_JS } from "./visibility-relay.js";

describe("the served page", () => {
  const built = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Reading list</title>
<style>a::after { content: "<meta charset=\\"utf-8\\">" }</style>
</head>
<body>
<div id="root"></div>
<script>console.log(1)</script>
</body>
</html>
`;

  it("carries the relays before the app's own script, right after the charset", () => {
    const html = servedAppPage(built);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts).toEqual([GESTURE_RELAY_JS, KEY_RELAY_JS, VISIBILITY_RELAY_JS, "console.log(1)"]);
    expect(html.indexOf(GESTURE_RELAY_JS)).toBeGreaterThan(html.indexOf('<meta charset="utf-8">'));
    expect(html.indexOf(VISIBILITY_RELAY_JS)).toBeLessThan(html.indexOf("<title>"));
  });

  it("is allowed to run each relay by its hash, alongside the app's", () => {
    const hash = (js: string) => `sha256-${createHash("sha256").update(js).digest("base64")}`;
    expect(GESTURE_RELAY_HASH).toBe(hash(GESTURE_RELAY_JS));
    expect(KEY_RELAY_HASH).toBe(hash(KEY_RELAY_JS));
    expect(VISIBILITY_RELAY_HASH).toBe(hash(VISIBILITY_RELAY_JS));
    expect(HOST_SCRIPT_HASHES).toEqual([GESTURE_RELAY_HASH, KEY_RELAY_HASH, VISIBILITY_RELAY_HASH]);
    const csp = appContentSecurityPolicy({ scriptHash: "sha256-app", styleHash: "sha256-style" });
    expect(csp).toContain(
      `script-src '${GESTURE_RELAY_HASH}' '${KEY_RELAY_HASH}' '${VISIBILITY_RELAY_HASH}' 'sha256-app'`,
    );
  });
});
