#!/usr/bin/env node
/**
 * Moves the Chrome for Testing pin that Computer's browser downloads (apps/server/src/browser/chrome-for-testing.ts,
 * browser.md section 1) to the current stable release, or to the version given: downloads each platform's archive
 * once, and writes its size and SHA-256 into the pin. Run it before a release, then commit the file.
 * Run: node scripts/pin-chrome-for-testing.mjs [<version>]
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const FILE = new URL("../apps/server/src/browser/chrome-for-testing.ts", import.meta.url);
const BASE = "https://storage.googleapis.com/chrome-for-testing-public";
const PLATFORMS = ["linux-arm64", "linux64", "mac-arm64", "mac-x64", "win64"];

let version = process.argv[2];
if (!version) {
  const res = await fetch(
    "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json",
  );
  if (!res.ok) throw new Error(`Chrome for Testing's version list answered ${res.status}`);
  version = (await res.json()).channels.Stable.version;
}
console.log(`Pinning Chrome for Testing ${version}`);

const archives = {};
for (const p of PLATFORMS) {
  const url = `${BASE}/${version}/${p}/chrome-${p}.zip`;
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${url} answered ${res.status}`);
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of res.body) {
    hash.update(chunk);
    size += chunk.length;
  }
  archives[p] = { size, sha256: hash.digest("hex") };
  console.log(`${p}: ${size} bytes, ${archives[p].sha256}`);
}

const key = (p) => (/^[a-z0-9]+$/.test(p) ? p : `"${p}"`);
const body = PLATFORMS.map(
  (p) => `    ${key(p)}: {\n      size: ${archives[p].size},\n      sha256: "${archives[p].sha256}",\n    },`,
).join("\n");
const source = readFileSync(FILE, "utf8");
const next = source.replace(
  /export const CHROME_FOR_TESTING = \{[\s\S]*?\n\} as const;/,
  `export const CHROME_FOR_TESTING = {\n  version: "${version}",\n  archives: {\n${body}\n  },\n} as const;`,
);
if (next === source) console.log("The pin is already there.");
else writeFileSync(FILE, next);
