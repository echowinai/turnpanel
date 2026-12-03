#!/usr/bin/env node
// Stamps the release version into the server's and CLI's package.json, which each reads at run time for the
// version it reports (Settings > Updates, `turnpanel --version`, telemetry). Run by the release workflow before
// `pnpm build`; a build from source keeps 0.0.0.
//
//   node scripts/stamp-version.mjs <version>
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PACKAGES = ["apps/server/package.json", "apps/cli/package.json"];

/** The package.json text with its version replaced. Throws a plain message on a version that isn't semver. */
export function stampVersion(text, version) {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? ""))
    throw new Error(`the version ${version} is not a semantic version.`);
  const pkg = JSON.parse(text);
  pkg.version = version;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const version = process.argv[2] ?? process.env.TURNPANEL_VERSION;
    for (const rel of PACKAGES) {
      const file = fileURLToPath(new URL(`../${rel}`, import.meta.url));
      writeFileSync(file, stampVersion(readFileSync(file, "utf8"), version));
      console.log(`stamp-version: ${rel} is ${version}`);
    }
  } catch (err) {
    console.error(`stamp-version: ${err.message}`);
    process.exit(2);
  }
}
