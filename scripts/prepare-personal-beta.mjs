#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { PLATFORMS } from "./write-channel-manifest.mjs";

const NIGHTLY = /^(\d+\.\d+\.\d+)-nightly\.([1-9]\d*)$/;
const SHA256 = /^[a-f0-9]{64}$/;

export function betaVersion(nightlyVersion) {
  const match = NIGHTLY.exec(nightlyVersion);
  if (!match) throw new Error("Choose an exact Personal nightly version (X.Y.Z-nightly.N).");
  return `${match[1]}-beta.${match[2]}`;
}

/** Plan aliases for the original installers, updater files and signatures. */
export function preparePersonalBeta({ nightly, manifest, sums, digest, base }) {
  const version = betaVersion(nightly);
  if (!SHA256.test(digest) || createHash("sha256").update(sums).digest("hex") !== digest) {
    throw new Error("SHA256SUMS does not match the tested nightly digest.");
  }
  if (manifest.version !== nightly) throw new Error("The source manifest has the wrong version.");
  if (manifest.betaPromotion !== true)
    throw new Error("Choose a nightly built with Personal channel selection.");
  const baseUrl = new URL(base);
  if (baseUrl.protocol !== "https:" || baseUrl.pathname !== "/v2/") {
    throw new Error("Expected the HTTPS release base ending in /v2/.");
  }
  const url = (v, file) => new URL(`desktop/${v}/${file}`, baseUrl).href;
  const checksums = new Map();
  for (const line of sums.trimEnd().split("\n")) {
    const match = /^([a-f0-9]{64}) [ *]([^/\\\s]+)$/.exec(line);
    if (!match || checksums.has(match[2])) throw new Error("Malformed source SHA256SUMS.");
    checksums.set(match[2], match[1]);
  }

  const files = [];
  function alias(source, destination) {
    const sha256 = checksums.get(source);
    if (!sha256) throw new Error(`Missing checksum for ${source}.`);
    files.push({ source, destination, sha256 });
  }

  const platforms = {};
  for (const [platform, filename] of Object.entries(PLATFORMS)) {
    const entry = manifest.platforms?.[platform];
    const source = filename(nightly);
    if (
      entry?.url !== url(nightly, source) ||
      typeof entry.signature !== "string" ||
      !entry.signature.trim()
    ) {
      throw new Error(`Missing or invalid nightly update for ${platform}.`);
    }
    const destination = filename(version);
    alias(source, destination);
    alias(`${source}.sig`, `${destination}.sig`);
    platforms[platform] = { url: url(version, destination), signature: entry.signature };
  }
  alias(`TurnPanel_${nightly}_aarch64.dmg`, `TurnPanel_${version}_aarch64.dmg`);

  return {
    files,
    manifest: {
      ...manifest,
      displayVersion: version,
      notes: manifest.notes?.replace(`TurnPanel ${nightly} (nightly)`, `TurnPanel ${version} (beta)`),
      platforms,
      sourceVersion: nightly,
      sourceChecksumsSha256: digest,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [nightly, digest, base] = process.argv.slice(2);
  if (!base) {
    // Validate before using the input to compose any object keys.
    console.log(betaVersion(nightly));
  } else {
    const plan = preparePersonalBeta({
      nightly,
      digest,
      base,
      manifest: JSON.parse(readFileSync("nightly-manifest.json", "utf8")),
      sums: readFileSync("nightly-SHA256SUMS", "utf8"),
    });
    writeFileSync("beta-plan.json", JSON.stringify(plan, null, 2));
    writeFileSync("manifest.json", `${JSON.stringify(plan.manifest, null, 2)}\n`);
  }
}
