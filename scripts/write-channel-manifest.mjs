#!/usr/bin/env node
// Writes the desktop app's channel manifest in Tauri's static updater format (docs/specs/distribution.md section 4):
//
//   node scripts/write-channel-manifest.mjs --dir <folder of release files> --version 1.2.3 --base-url <public base>/v2 \
//        [--notes-file notes.md] [--pub-date 2026-10-28T12:00:00Z] [--out nightly.json]
//
// <folder> holds the updater archives and their signatures a release built, named
//   TurnPanel_<version>_aarch64.app.tar.gz(.sig)   macOS, Apple silicon
//   TurnPanel_<version>_x64-setup.exe(.sig)        Windows
//   TurnPanel_<version>_{amd64,aarch64}.AppImage(.sig)  Linux
// The result is { version, notes, pub_date, platforms: { "<os>-<arch>": { url, signature } } } with each url under
// <base-url>/desktop/<version>/. A missing file or signature stops the script: a manifest must never point at nothing.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** The platforms a release must carry, by the key Tauri's updater looks up. */
export const PLATFORMS = {
  "darwin-aarch64": (v) => `TurnPanel_${v}_aarch64.app.tar.gz`,
  "windows-x86_64": (v) => `TurnPanel_${v}_x64-setup.exe`,
  "linux-x86_64": (v) => `TurnPanel_${v}_amd64.AppImage`,
  "linux-aarch64": (v) => `TurnPanel_${v}_aarch64.AppImage`,
};

export function buildChannelManifest({
  dir,
  version,
  baseUrl,
  notes = "",
  pubDate,
  read = readFileSync,
  exists = existsSync,
}) {
  const base = baseUrl.replace(/\/+$/, "");
  if (!/^https:\/\//.test(base)) throw new Error("--base-url must be an https address");
  const platforms = {};
  for (const [key, name] of Object.entries(PLATFORMS)) {
    const file = name(version);
    const sig = join(dir, `${file}.sig`);
    if (!exists(join(dir, file))) throw new Error(`${file} is missing from ${dir}`);
    if (!exists(sig)) throw new Error(`${file}.sig is missing from ${dir}`);
    const signature = read(sig, "utf8").trim();
    if (!signature) throw new Error(`${file}.sig is empty`);
    platforms[key] = { url: `${base}/desktop/${version}/${file}`, signature };
  }
  return { version, notes: notes.trim(), pub_date: pubDate ?? new Date().toISOString(), platforms };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({
    options: {
      dir: { type: "string" },
      version: { type: "string" },
      "base-url": { type: "string" },
      "notes-file": { type: "string" },
      "pub-date": { type: "string" },
      out: { type: "string" },
    },
  });
  try {
    if (!values.dir || !values.version || !values["base-url"])
      throw new Error("--dir, --version and --base-url are required");
    const manifest = buildChannelManifest({
      dir: values.dir,
      version: values.version,
      baseUrl: values["base-url"],
      notes: values["notes-file"] ? readFileSync(values["notes-file"], "utf8") : "",
      pubDate: values["pub-date"],
    });
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    if (values.out) writeFileSync(values.out, text);
    else process.stdout.write(text);
  } catch (err) {
    console.error(`write-channel-manifest: ${err.message}`);
    process.exit(1);
  }
}
