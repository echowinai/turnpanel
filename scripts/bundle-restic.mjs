#!/usr/bin/env node
// Fetches the restic a build bundles and checks it (docs/specs/backups.md section 2), as bundle-addon.mjs does for the
// add-on:
//
//   node scripts/bundle-restic.mjs --out <dir> --platforms linux-x64[,linux-arm64,darwin-arm64,win32-x64] [--cache <dir>]
//
// For each platform it reads packaging/restic.lock.json, fetches restic's own release archive (a .bz2 of the binary,
// or a .zip on Windows), checks its SHA-256 against the pinned one (copied from that release's SHA256SUMS), unpacks it
// and writes `bin/restic[.exe]`, then runs it on this machine when it can, to see it says the pinned version. One
// platform writes into <dir>/bin/; several write into <dir>/<os>-<arch>/bin/. With --cache, a checked archive is kept
// there and used again while its checksum matches. Any problem stops the build. Unpacking uses the machine's bzip2 and
// unzip (or tar, or PowerShell on Windows), which every build machine has.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const PLATFORM = /^(darwin|linux|win32)-(arm64|x64)$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Throws unless the lock file names a version and, for every platform, an https URL and a SHA-256. */
export function readLock(text, where = "packaging/restic.lock.json") {
  let lock;
  try {
    lock = JSON.parse(text);
  } catch {
    throw new Error(`${where} is not JSON`);
  }
  if (typeof lock?.version !== "string" || !/^\d+\.\d+\.\d+$/.test(lock.version))
    throw new Error(`${where} has no version`);
  if (!lock.platforms || typeof lock.platforms !== "object") throw new Error(`${where} has no platforms`);
  for (const [platform, p] of Object.entries(lock.platforms)) {
    if (!PLATFORM.test(platform)) throw new Error(`${where}: unknown platform ${platform}`);
    if (typeof p?.url !== "string" || !p.url.startsWith("https://"))
      throw new Error(`${where}: ${platform} has no https url`);
    if (!p.url.includes(lock.version))
      throw new Error(`${where}: ${platform}'s url isn't for ${lock.version}`);
    if (typeof p.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(p.sha256))
      throw new Error(`${where}: ${platform}'s sha256 must be 64 lowercase hex characters`);
  }
  return lock;
}

async function getBytes(url, doFetch) {
  let res;
  try {
    res = await doFetch(url, { redirect: "follow" });
  } catch (err) {
    throw new Error(`could not fetch ${url}: ${err.message}`);
  }
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function run(cmd, args, input) {
  const r = spawnSync(cmd, args, { input, maxBuffer: 512 * 1024 * 1024 });
  if (r.error || r.status !== 0) return undefined;
  return r.stdout;
}

/** The binary inside a release archive. */
export function unpack(archive, bytes, { member, tmp }) {
  if (archive.endsWith(".bz2")) {
    const out = run("bzip2", ["-dc"], bytes) ?? run("bunzip2", ["-c"], bytes);
    if (!out) throw new Error("bzip2 isn't installed, or the archive is damaged; install bzip2");
    return out;
  }
  if (archive.endsWith(".zip")) {
    mkdirSync(tmp, { recursive: true });
    const zip = join(tmp, "restic.zip");
    writeFileSync(zip, bytes);
    const out =
      run("unzip", ["-p", zip, member]) ??
      run("tar", ["-xOf", zip, member]) ??
      (process.platform === "win32"
        ? (() => {
            const dir = join(tmp, "unzipped");
            const done = run("powershell", [
              "-NoProfile",
              "-Command",
              `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dir}' -Force`,
            ]);
            return done !== undefined && existsSync(join(dir, member))
              ? readFileSync(join(dir, member))
              : undefined;
          })()
        : undefined);
    rmSync(zip, { force: true });
    if (!out || out.length === 0) throw new Error(`couldn't take ${member} out of the zip; install unzip`);
    return out;
  }
  throw new Error(`unknown archive type: ${archive}`);
}

/**
 * Fetches, checks and writes one platform's restic into `outDir/bin/`. Returns what it wrote. `fetch` and `unpackWith`
 * are for tests.
 */
export async function bundleRestic({
  platform,
  lock,
  outDir,
  cacheDir,
  fetch: doFetch = fetch,
  unpackWith = unpack,
}) {
  if (!PLATFORM.test(platform))
    throw new Error(`unknown platform ${platform}; use darwin|linux|win32 and arm64|x64`);
  const pin = lock.platforms[platform];
  if (!pin) throw new Error(`packaging/restic.lock.json pins no restic for ${platform}`);
  const name = pin.url.split("/").pop();
  let bytes;
  const cached = cacheDir ? join(cacheDir, name) : undefined;
  if (cached && existsSync(cached) && sha256(readFileSync(cached)) === pin.sha256)
    bytes = readFileSync(cached);
  else {
    bytes = await getBytes(pin.url, doFetch);
    const got = sha256(bytes);
    if (got !== pin.sha256)
      throw new Error(
        `${name} has SHA-256 ${got}, but packaging/restic.lock.json pins ${pin.sha256}. Not using it.`,
      );
    if (cached) {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(cached, bytes);
    }
  }
  const binary = unpackWith(name, bytes, { member: pin.member, tmp: join(outDir, ".restic-tmp") });
  rmSync(join(outDir, ".restic-tmp"), { recursive: true, force: true });
  const dir = join(outDir, "bin");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, platform.startsWith("win32") ? "restic.exe" : "restic");
  const part = `${file}.part`;
  try {
    writeFileSync(part, binary, { mode: 0o755 });
    chmodSync(part, 0o755);
    renameSync(part, file);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
  // On the platform it is for, it must say it is the pinned version.
  if (platform === `${process.platform}-${process.arch}`) {
    const out = run(file, ["version"]);
    if (!out?.toString().includes(`restic ${lock.version}`))
      throw new Error(`${file} doesn't run as restic ${lock.version}`);
  }
  return { binary: file, version: lock.version, sha256: pin.sha256 };
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      platforms: { type: "string" },
      lock: { type: "string" },
      cache: { type: "string" },
    },
  });
  if (!values.out || !values.platforms)
    throw new Error("usage: bundle-restic.mjs --out <dir> --platforms <os-arch>[,...] [--cache <dir>]");
  const lockFile = values.lock ?? fileURLToPath(new URL("../packaging/restic.lock.json", import.meta.url));
  const lock = readLock(readFileSync(lockFile, "utf8"), lockFile);
  const platforms = values.platforms
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (platforms.length === 0) throw new Error("no platforms given");
  for (const platform of platforms) {
    const outDir = platforms.length === 1 ? values.out : join(values.out, platform);
    const done = await bundleRestic({ platform, lock, outDir, cacheDir: values.cache });
    console.log(`bundle-restic: ${platform} restic ${done.version} -> ${dirname(done.binary)}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`bundle-restic: ${err.message}`);
    process.exit(1);
  });
}
