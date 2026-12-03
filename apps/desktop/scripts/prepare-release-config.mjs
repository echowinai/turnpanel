#!/usr/bin/env node
// Writes src-tauri/tauri.release.conf.json: the settings a release build adds on top of tauri.conf.json (the
// release version, the updater's public key and the address of the channel manifest). The address comes from the
// releases base the official build is published to, passed in, so no TurnPanel host name is written in the shell.
//
//   node apps/desktop/scripts/prepare-release-config.mjs --releases-base <base> --version 1.2.3 \
//        [--channel stable|beta|nightly] (--pubkey-file updater.key.pub | --pubkey <text>)
//   --no-updater writes only the version, for a build whose updater signing key isn't configured yet.
//   --nsis-compression none|zlib|bzip2|lzma sets the Windows installer's compression (Tauri's default is lzma, the
//   smallest and slowest to bundle; the release workflow passes zlib for nightlies).
//
// Each also reads an environment variable: TURNPANEL_RELEASES_BASE, TURNPANEL_VERSION, TAURI_UPDATER_PUBKEY (the
// public half of the minisign key whose private half is the TAURI_SIGNING_PRIVATE_KEY secret).
// The channel manifest is <base>/desktop/<channel>.json (docs/specs/distribution.md section 4).
//
// Then build with: tauri build --config src-tauri/tauri.release.conf.json
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CHANNELS = ["stable", "beta", "nightly"];
const NSIS_COMPRESSIONS = ["none", "zlib", "bzip2", "lzma"];

/** The overlay for a release build. Throws a plain message when something needed is missing. */
export function releaseOverlay({
  releasesBase,
  version,
  channel = "stable",
  pubkey,
  updater = true,
  nsisCompression,
}) {
  if (!CHANNELS.includes(channel)) throw new Error("--channel must be stable, beta or nightly.");
  if (version !== undefined && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version))
    throw new Error(`the version ${version} is not a semantic version.`);
  if (nsisCompression !== undefined && !NSIS_COMPRESSIONS.includes(nsisCompression))
    throw new Error("--nsis-compression must be none, zlib, bzip2 or lzma.");
  const nsis = nsisCompression ? { windows: { nsis: { compression: nsisCompression } } } : {};
  // A build without the updater (its signing key isn't configured yet) only takes the version.
  if (!updater) return { ...(version ? { version } : {}), ...(nsisCompression ? { bundle: nsis } : {}) };
  const base = (releasesBase ?? "").trim().replace(/\/+$/, "");
  if (!base)
    throw new Error("pass --releases-base (or set TURNPANEL_RELEASES_BASE): where the release is published.");
  if (!/^https:\/\//.test(base)) throw new Error("the releases base must be an https address.");
  const key = (pubkey ?? "").trim();
  if (!key)
    throw new Error(
      "pass the updater's public key with --pubkey-file or --pubkey (or set TAURI_UPDATER_PUBKEY).",
    );
  return {
    ...(version ? { version } : {}),
    bundle: { createUpdaterArtifacts: true, ...nsis },
    plugins: { updater: { pubkey: key, endpoints: [`${base}/desktop/${channel}.json`] } },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  try {
    const pubkeyFile = flag("--pubkey-file");
    const overlay = releaseOverlay({
      releasesBase: flag("--releases-base") ?? process.env.TURNPANEL_RELEASES_BASE,
      version: flag("--version") ?? process.env.TURNPANEL_VERSION,
      channel: flag("--channel") ?? "stable",
      updater: !args.includes("--no-updater"),
      nsisCompression: flag("--nsis-compression"),
      pubkey:
        flag("--pubkey") ??
        (pubkeyFile ? readFileSync(pubkeyFile, "utf8") : process.env.TAURI_UPDATER_PUBKEY),
    });
    const out = join(dirname(fileURLToPath(import.meta.url)), "../src-tauri/tauri.release.conf.json");
    writeFileSync(out, `${JSON.stringify(overlay, null, 2)}\n`);
    console.log(`wrote ${out} (${overlay.plugins ? "updater on" : "no updater"})`);
  } catch (err) {
    console.error(`prepare-release-config: ${err.message}`);
    process.exit(2);
  }
}
