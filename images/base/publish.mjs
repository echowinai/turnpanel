#!/usr/bin/env node
// Signs a built base image and publishes it (docs/specs/base-image.md sections 5 and 6):
//
//   node images/base/publish.mjs --version base-2026.10.3 --arch aarch64 --key-file <path> --key-id <id> \
//        --bucket <bucket> --base-url <public base> [--account-id <id>] [--dry-run] \
//        [--security] [--notes <what's new>] [--notes-url <https address>]
//
// It reads out/<version>-<arch>.img/.json/.packages (build.sh's output), writes the signed manifest core checks
// (apps/server/src/reaching/signed-download.ts) and, unless --dry-run, uploads with the AWS CLI to Cloudflare R2:
//
//   <prefix>/<version>/<version>-<arch>.img          the image (immutable)
//   <prefix>/<version>/<version>-<arch>.img.zst      the image compressed with zstd, which servers download
//                                                    instead and unpack as it arrives (immutable)
//   <prefix>/<version>/<version>-<arch>.packages     the package list, input to the sources bundle (immutable)
//   <prefix>/<version>/manifest-<amd64|arm64>.json   the signed manifest (immutable; refused if it exists)
//   <prefix>/latest/manifest-<amd64|arm64>.json      the same manifest, written last, so `latest` moves only once
//                                                    everything it points at is in place
//
// The manifest's image address is <base-url>/<prefix>/<version>/<image file>, the public address, so the
// host lives in the repository variable R2_PUBLIC_BASE_URL and never in this repository.
//
// Signing key: the Ed25519 release key shared with the add-on's manifests, as a base64 32-byte seed
// (--key-file, or TURNPANEL_RELEASE_SIGNING_KEY). Key id: --key-id or TURNPANEL_RELEASE_KEY_ID.
// R2: --bucket / R2_BUCKET, --account-id / R2_ACCOUNT_ID, and AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY.
//
// Release metadata (the manifest's `release`): --security marks a security or critical update, which spaces
// can put off for an hour at most instead of a day; --notes is a line of "what's new" and --notes-url a page.
import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createZstdCompress, constants as zlib } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
/** What the build calls an architecture, and what core asks for (base-images.ts). */
export const ARCH_NAMES = { aarch64: "arm64", x86_64: "amd64" };
/** The manifest's `name`; core signs it into the message (signed-download.ts). */
export const MANIFEST_NAME = "turnpanel-base-image";

/** An Ed25519 private key from a base64 32-byte seed (what the add-on's keygen.sh writes). */
export function privateKeyFromSeed(seedText) {
  const seed = Buffer.from(seedText.trim(), "base64");
  if (seed.length !== 32) throw new Error("the signing key must be a base64 32-byte Ed25519 seed");
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
}

/** The bytes core verifies, exactly as signed-download.ts builds them. */
export function signedMessage({ name, version, sha256 }) {
  return Buffer.from(`turnpanel-asset-v1\n${name}\n${version}\n${sha256}`, "utf8");
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Compresses the image for download with zstd at level 19: a base image shrinks about six times (base-image.md
 * section 5). One thread, since Node's zstd fails with worker threads; a 2 GB image takes a few minutes.
 */
export async function compressImage(src, dest, level = 19) {
  await pipeline(
    createReadStream(src),
    createZstdCompress({ params: { [zlib.ZSTD_c_compressionLevel]: level } }),
    createWriteStream(dest),
  );
  return statSync(dest).size;
}

/**
 * Builds the signed manifest for one built image. `sha256` and `size` are taken from the file itself, and the
 * build's own record (out/<version>-<arch>.json) must agree with it, so a stale or damaged image is not signed.
 */
export async function buildManifest({
  outDir,
  version,
  arch,
  publicBase,
  prefix,
  privateKey,
  keyId,
  compressed,
  release,
}) {
  const archName = ARCH_NAMES[arch];
  if (!archName) throw new Error(`unknown --arch ${arch}; use aarch64 or x86_64`);
  const stem = `${version}-${arch}`;
  const file = `${stem}.img`;
  const imagePath = join(outDir, file);
  const recordPath = join(outDir, `${stem}.json`);
  for (const p of [imagePath, recordPath])
    if (!existsSync(p)) throw new Error(`${p} does not exist; build first`);
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  const size = statSync(imagePath).size;
  const sha256 = await sha256File(imagePath);
  if (record.sha256 !== sha256 || record.sizeBytes !== size || record.version !== version)
    throw new Error(
      `${file} does not match its build record ${stem}.json (hash, size or version); rebuild it`,
    );
  const base = `${publicBase.replace(/\/+$/, "")}/${prefix}/${version}`;
  const asset = { name: MANIFEST_NAME, version, url: `${base}/${file}`, sha256, size };
  return {
    ...asset,
    keyId,
    signature: sign(null, signedMessage(asset), privateKey).toString("base64"),
    // Unsigned, and safe so: core checks what it unpacks to against the signed hash and size (signed-download.ts).
    ...(compressed
      ? { compressed: { url: `${base}/${compressed.file}`, format: "zstd", size: compressed.size } }
      : {}),
    // Informational; core ignores what it does not read, and none of it is signed.
    arch: archName,
    components: record.components,
    builtAt: record.builtAt,
    ...(record.commit ? { commit: record.commit } : {}),
    // Unsigned too: it only sets how long spaces may put the update off and what the prompt says, as plain text.
    ...(release ? { release } : {}),
  };
}

/** The manifest's `release`, or undefined when nothing was said about the release. */
export function releaseMetadata({ security = false, notes, notesUrl } = {}) {
  if (notesUrl && !/^https:\/\/\S+$/.test(notesUrl)) throw new Error(`--notes-url must be an https address`);
  const text = notes?.trim() ?? "";
  if (text.length > 280) throw new Error("--notes is shown in a small prompt; keep it to 280 characters");
  if (!security && !text && !notesUrl) return undefined;
  return { security, notes: text || null, notesUrl: notesUrl || null };
}

/** The uploads of one publish, in the order they must happen (latest last). */
export function uploadPlan({ outDir, version, arch, prefix, manifestPath, compressedPath }) {
  const archName = ARCH_NAMES[arch];
  const stem = `${version}-${arch}`;
  const dir = `${prefix}/${version}`;
  const immutable = "public, max-age=31536000, immutable";
  return [
    {
      from: join(outDir, `${stem}.img`),
      key: `${dir}/${stem}.img`,
      type: "application/octet-stream",
      cache: immutable,
    },
    ...(compressedPath
      ? [
          {
            from: compressedPath,
            key: `${dir}/${stem}.img.zst`,
            type: "application/zstd",
            cache: immutable,
          },
        ]
      : []),
    {
      from: join(outDir, `${stem}.packages`),
      key: `${dir}/${stem}.packages`,
      type: "text/plain",
      cache: immutable,
      optional: true,
    },
    {
      from: manifestPath,
      key: `${dir}/manifest-${archName}.json`,
      type: "application/json",
      cache: immutable,
      versioned: true,
    },
    {
      from: manifestPath,
      key: `${prefix}/latest/manifest-${archName}.json`,
      type: "application/json",
      cache: "public, max-age=60",
    },
  ];
}

function aws(args, { endpoint, env }) {
  return spawnSync("aws", [...args, "--endpoint-url", endpoint], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export async function publish(opts) {
  const {
    outDir,
    version,
    arch,
    keyText,
    keyId,
    bucket,
    publicBase,
    accountId,
    prefix = "v2/base-images",
    dryRun = false,
    manifestDir,
    force = false,
    log = console.log,
    env = process.env,
    compressionLevel = 19,
    release,
    deferLatest = false,
  } = opts;
  if (!/^base-\d{4}\.\d{1,2}\.\d+$/.test(version))
    throw new Error(`${version} is not a base-<year>.<month>.<n> version`);
  if (!keyId) throw new Error("--key-id (or TURNPANEL_RELEASE_KEY_ID) is required");
  if (!publicBase) throw new Error("--base-url (or R2_PUBLIC_BASE_URL) is required");
  const privateKey = privateKeyFromSeed(keyText);
  const archName = ARCH_NAMES[arch];
  if (!archName) throw new Error(`unknown --arch ${arch}; use aarch64 or x86_64`);
  mkdirSync(manifestDir, { recursive: true });
  // Made fresh beside the manifest each time, so a copy from an older build is never published.
  const stem = `${version}-${arch}`;
  const compressedPath = join(manifestDir, `${stem}.img.zst`);
  const imagePath = join(outDir, `${stem}.img`);
  if (!existsSync(imagePath)) throw new Error(`${imagePath} does not exist; build first`);
  log(`compressing ${stem}.img with zstd`);
  const compressedSize = await compressImage(imagePath, compressedPath, compressionLevel);
  const manifest = await buildManifest({
    outDir,
    version,
    arch,
    publicBase,
    prefix,
    privateKey,
    keyId,
    compressed: { file: `${stem}.img.zst`, size: compressedSize },
    release: releaseMetadata(release),
  });
  const manifestPath = join(manifestDir, `manifest-${archName}.json`);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  log(`manifest: ${manifestPath}`);
  log(
    `  ${manifest.name} ${manifest.version} ${archName} sha256 ${manifest.sha256} (${manifest.size} bytes)`,
  );
  log(`  image address: ${manifest.url}`);
  log(`  compressed: ${manifest.compressed.url} (${compressedSize} bytes)`);
  const plan = uploadPlan({ outDir, version, arch, prefix, manifestPath, compressedPath }).filter(
    (u) => (!u.optional || existsSync(u.from)) && (!deferLatest || !u.key.includes("/latest/")),
  );
  const target = (u) => `s3://${bucket ?? "<bucket>"}/${u.key}`;
  if (dryRun) {
    log("dry run, nothing is uploaded. Would upload, in this order:");
    for (const u of plan) log(`  ${u.from} -> ${target(u)}`);
    return { manifest, manifestPath, plan };
  }
  if (!bucket) throw new Error("--bucket (or R2_BUCKET) is required");
  if (!accountId) throw new Error("--account-id (or R2_ACCOUNT_ID) is required");
  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const awsEnv = {
    ...env,
    AWS_DEFAULT_REGION: "auto",
    // R2 does not take the AWS CLI's newer default checksums.
    AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
    AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
  };
  if (!awsEnv.AWS_ACCESS_KEY_ID || !awsEnv.AWS_SECRET_ACCESS_KEY)
    throw new Error("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (the R2 token) are required");
  const probe = spawnSync("aws", ["--version"], { encoding: "utf8", env: awsEnv });
  if (probe.error || probe.status !== 0)
    throw new Error("the AWS CLI (aws) is required to upload; install it or use --dry-run");
  const versioned = plan.find((u) => u.versioned);
  const head = aws(["s3api", "head-object", "--bucket", bucket, "--key", versioned.key], {
    endpoint,
    env: awsEnv,
  });
  if (head.status === 0 && !force)
    throw new Error(
      `${versioned.key} already exists; a published version is immutable. Use a new version, or --force to replace it.`,
    );
  for (const u of plan) {
    log(`uploading ${u.from} -> ${target(u)}`);
    const r = aws(
      [
        "s3",
        "cp",
        u.from,
        target(u),
        "--content-type",
        u.type,
        "--cache-control",
        u.cache,
        "--only-show-errors",
      ],
      { endpoint, env: awsEnv },
    );
    if (r.status !== 0) throw new Error(`upload of ${u.key} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  log(
    `published ${version} (${archName}); ${deferLatest ? "latest deferred until all architectures pass" : "latest now points at it"}`,
  );
  return { manifest, manifestPath, plan };
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      version: { type: "string" },
      arch: { type: "string" },
      "key-file": { type: "string" },
      "key-id": { type: "string" },
      bucket: { type: "string" },
      "base-url": { type: "string" },
      "account-id": { type: "string" },
      prefix: { type: "string" },
      "out-dir": { type: "string" },
      "manifest-dir": { type: "string" },
      "dry-run": { type: "boolean" },
      force: { type: "boolean" },
      "defer-latest": { type: "boolean" },
      security: { type: "boolean" },
      notes: { type: "string" },
      "notes-url": { type: "string" },
    },
  });
  const env = process.env;
  const outDir = resolve(v["out-dir"] ?? join(HERE, "out"));
  const keyText = v["key-file"] ? readFileSync(v["key-file"], "utf8") : env.TURNPANEL_RELEASE_SIGNING_KEY;
  if (!keyText) throw new Error("give the signing key with --key-file or TURNPANEL_RELEASE_SIGNING_KEY");
  if (!v.version || !v.arch) throw new Error("--version and --arch are required");
  await publish({
    outDir,
    version: v.version,
    arch: v.arch,
    keyText,
    keyId: v["key-id"] ?? env.TURNPANEL_RELEASE_KEY_ID,
    bucket: v.bucket ?? env.R2_BUCKET,
    publicBase: v["base-url"] ?? env.R2_PUBLIC_BASE_URL,
    accountId: v["account-id"] ?? env.R2_ACCOUNT_ID,
    prefix: v.prefix ?? "v2/base-images",
    dryRun: v["dry-run"] ?? false,
    force: v.force ?? false,
    deferLatest: v["defer-latest"] ?? false,
    release: { security: v.security ?? false, notes: v.notes, notesUrl: v["notes-url"] },
    manifestDir: resolve(v["manifest-dir"] ?? join(outDir, "publish", `${v.version}-${v.arch}`)),
    env,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`publish: ${err.message}`);
    process.exit(1);
  });
}
