#!/usr/bin/env node
// Fetches the signed TurnPanel add-on a release bundles and puts it where the artifact carries it
// (docs/specs/addon.md section 2.1):
//
//   node scripts/bundle-addon.mjs --out <dir> --platforms darwin-arm64[,linux-x64,...]
//
// For each platform it reads the version pinned in addon.lock.json, fetches <manifest base>/<version>/<os>-<arch>.json and
// the binary it names, checks the manifest's Ed25519 signature over `<version>:<sha256>` against the public keys
// and the binary's SHA-256 against the manifest, then writes `addon/turnpanel-addon[.exe]` and
// `addon/manifest.json` (the manifest, as the add-on manager reads it on first start). One platform writes
// into <dir>/addon/; several write into <dir>/<os>-<arch>/addon/. Any problem stops the release.
//
// Environment: TURNPANEL_ADDON_MANIFEST_BASE, TURNPANEL_ADDON_PUBLIC_KEYS (JSON list of { keyId, publicKey }).
import { createHash, createPublicKey, verify } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PLATFORM = /^(darwin|linux|win32)-(arm64|x64)$/;

function publicKeyObject(key) {
  if (key.includes("BEGIN PUBLIC KEY")) return createPublicKey(key);
  const raw = Buffer.from(key, "base64");
  if (raw.length !== 32) throw new Error("an Ed25519 public key is 32 bytes (base64) or a PEM");
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
}

/** Throws unless `manifest` is well formed, names `version`, and is signed by one of `keys`. */
export function verifyManifest(manifest, { version, keys, label }) {
  const where = label ?? "the add-on manifest";
  if (!manifest || typeof manifest !== "object") throw new Error(`${where} is not a JSON object`);
  for (const field of ["name", "version", "url", "sha256", "keyId", "signature"]) {
    if (typeof manifest[field] !== "string" || manifest[field] === "")
      throw new Error(`${where} has no ${field}`);
  }
  if (!/^[0-9a-f]{64}$/.test(manifest.sha256))
    throw new Error(`${where}: sha256 must be 64 lowercase hex characters`);
  if (manifest.version !== version)
    throw new Error(`${where} is version ${manifest.version}, but addon.lock.json pins ${version}`);
  if (!keys || keys.length === 0) throw new Error("no public keys to check the signature with");
  const key = keys.find((k) => k.keyId === manifest.keyId);
  if (!key)
    throw new Error(`${where} is signed with key ${manifest.keyId}, which is not among the public keys`);
  let ok = false;
  try {
    ok = verify(
      null,
      Buffer.from(`${manifest.version}:${manifest.sha256}`, "utf8"),
      publicKeyObject(key.publicKey),
      Buffer.from(manifest.signature, "base64"),
    );
  } catch {
    ok = false;
  }
  if (!ok) throw new Error(`the signature on ${where} does not check out`);
}

async function getBytes(url, doFetch, what) {
  let res;
  try {
    res = await doFetch(url);
  } catch (err) {
    throw new Error(`could not fetch ${what} (${url}): ${err.message}`);
  }
  if (!res.ok) throw new Error(`${what} answered ${res.status} at ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Fetches and checks one platform's add-on and writes it into `outDir/addon/`. Returns the files written.
 * `fetch` is for tests.
 */
export async function bundleAddon({ platform, version, base, keys, outDir, fetch: doFetch = fetch }) {
  if (!PLATFORM.test(platform))
    throw new Error(`unknown platform ${platform}; use darwin|linux|win32 and arm64|x64`);
  // The pinned version's own manifest, which never changes: the live one moves on with every add-on release, and
  // a release must bundle the version it pinned whatever came out since.
  const manifestUrl = `${base.replace(/\/+$/, "")}/${version}/${platform}.json`;
  let manifest;
  try {
    manifest = JSON.parse(
      (await getBytes(manifestUrl, doFetch, `the ${platform} manifest`)).toString("utf8"),
    );
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`the ${platform} manifest at ${manifestUrl} is not JSON`);
    throw err;
  }
  verifyManifest(manifest, { version, keys, label: `the ${platform} manifest` });
  const bytes = await getBytes(manifest.url, doFetch, `the ${platform} binary`);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== manifest.sha256)
    throw new Error(
      `the ${platform} binary does not match its signed hash (got ${sha}, expected ${manifest.sha256})`,
    );
  if (typeof manifest.size === "number" && manifest.size !== bytes.length)
    throw new Error(
      `the ${platform} binary is ${bytes.length} bytes, but its manifest says ${manifest.size}`,
    );

  const dir = join(outDir, "addon");
  mkdirSync(dir, { recursive: true });
  const binary = join(dir, platform.startsWith("win32") ? "turnpanel-addon.exe" : "turnpanel-addon");
  const part = `${binary}.part`;
  try {
    writeFileSync(part, bytes, { mode: 0o755 });
    chmodSync(part, 0o755);
    renameSync(part, binary);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
  const manifestFile = join(dir, "manifest.json");
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  return { binary, manifest: manifestFile, version: manifest.version, sha256: sha };
}

function readKeys(text) {
  let parsed;
  try {
    parsed = JSON.parse(text ?? "");
  } catch {
    throw new Error("TURNPANEL_ADDON_PUBLIC_KEYS is not set or not valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((k) => !k?.keyId || !k?.publicKey))
    throw new Error("TURNPANEL_ADDON_PUBLIC_KEYS must be a JSON list of { keyId, publicKey }");
  return parsed;
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      platforms: { type: "string" },
      lock: { type: "string" },
    },
  });
  if (!values.out || !values.platforms)
    throw new Error("usage: bundle-addon.mjs --out <dir> --platforms <os-arch>[,...]");
  const base = process.env.TURNPANEL_ADDON_MANIFEST_BASE;
  if (!base) throw new Error("TURNPANEL_ADDON_MANIFEST_BASE is not set");
  const keys = readKeys(process.env.TURNPANEL_ADDON_PUBLIC_KEYS);
  const lockFile = values.lock ?? fileURLToPath(new URL("../addon.lock.json", import.meta.url));
  const version = JSON.parse(readFileSync(lockFile, "utf8")).version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version))
    throw new Error(`${lockFile} has no version`);
  if (version === "0.0.0")
    throw new Error(
      "addon.lock.json still holds the placeholder version 0.0.0; set the add-on version being released",
    );
  const platforms = values.platforms
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (platforms.length === 0) throw new Error("no platforms given");
  for (const platform of platforms) {
    const outDir = platforms.length === 1 ? values.out : join(values.out, platform);
    const done = await bundleAddon({ platform, version, base, keys, outDir });
    console.log(`bundle-addon: ${platform} ${done.version} -> ${dirname(done.binary)}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`bundle-addon: ${err.message}`);
    process.exit(1);
  });
}
