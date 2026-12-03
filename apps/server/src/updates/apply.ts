import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Putting a new server version in place on a Linux install (distribution.md §4.2): download the tarball the release
 * channel names, check its size and SHA-256 and the tarball's own SHA256SUMS, then run its install.sh, which swaps
 * the program folders in and restarts the service. On a system install this runs as root in turnpanel-update.service
 * and trusts nothing the server wrote except the channel and version it asks for.
 */

export const CHANNELS = ["stable", "beta", "nightly"] as const;
export type Channel = (typeof CHANNELS)[number];

/**
 * The channel a build came from, by its version (distribution.md §4.1): `0.0.0-nightly.<run>` is a nightly,
 * `X.Y.Z-beta.N` a beta, a plain `X.Y.Z` stable. A server whose organization names no channel follows its own, as
 * the desktop app does; before 2026-11-13 it asked for stable, which no nightly install could ever find.
 */
export function channelOfVersion(version: string): Channel {
  if (/-nightly(\.|$)/.test(version)) return "nightly";
  if (/-beta(\.|$)/.test(version)) return "beta";
  return "stable";
}

export interface ServerManifest {
  baseImage?: string;
  version: string;
  channel?: string;
  pub_date?: string;
  notes?: string;
  assets: Record<
    string,
    {
      file: string;
      url: string;
      sha256: string;
      bytes: number;
      /** The system extension image made from this tarball (distribution.md section 4.1); a server never installs it. */
      sysext?: { file: string; url: string; sha512: string; bytes: number };
    }
  >;
}

export type UpdateState = "requested" | "downloading" | "installing" | "failed" | "done";
export interface UpdateStatus {
  state: UpdateState;
  version: string;
  message: string | null;
  at: string;
}

/** `<data>/update/`: the request the server leaves for the root helper, and the status the helper writes back. */
export const updateDir = (dataDir: string) => join(dataDir, "update");
export const requestFile = (dataDir: string) => join(updateDir(dataDir), "request.json");
export const statusFile = (dataDir: string) => join(updateDir(dataDir), "status.json");

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Semantic version precedence (semver.org §11): -1, 0 or 1. Versions that don't parse compare as equal. */
export function compareVersions(a: string, b: string): number {
  if (!VERSION.test(a) || !VERSION.test(b)) return 0;
  const [coreA, preA] = split(a);
  const [coreB, preB] = split(b);
  for (let i = 0; i < 3; i++) {
    const d = (coreA[i] ?? 0) - (coreB[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const ia = preA.split(".");
  const ib = preB.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    const x = ia[i];
    const y = ib[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Math.sign(Number(x) - Number(y));
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function split(v: string): [number[], string | undefined] {
  const dash = v.indexOf("-");
  const core = (dash === -1 ? v : v.slice(0, dash)).split(".").map(Number);
  return [core, dash === -1 ? undefined : v.slice(dash + 1)];
}

/** The asset name a release gives this machine's CPU. */
export function assetKey(arch: string = process.arch, platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "linux" && (arch === "x64" || arch === "arm64")) return `linux-${arch}`;
  throw new Error(`There is no Server Edition server build for ${platform}/${arch}.`);
}

/** Reads and checks a channel manifest: a version, and for each asset a file, an address under `base` and a hash. */
export async function fetchManifest(
  base: string,
  channel: Channel,
  fetchImpl: typeof fetch = fetch,
): Promise<ServerManifest> {
  const url = `${base.replace(/\/+$/, "")}/${channel}.json`;
  const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`The ${channel} channel answered ${res.status} at ${url}.`);
  const body = (await res.json()) as Partial<ServerManifest>;
  if (
    typeof body.version !== "string" ||
    !VERSION.test(body.version) ||
    !body.assets ||
    typeof body.assets !== "object"
  )
    throw new Error(`The ${channel} channel's manifest at ${url} isn't one TurnPanel can read.`);
  return body as ServerManifest;
}

/** Writes the status without following a link someone put in its place: a new file, then a rename over the old. */
export async function writeStatus(
  dataDir: string,
  status: UpdateStatus,
  owner?: { uid: number; gid: number },
) {
  const dir = updateDir(dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.status-${randomBytes(6).toString("hex")}`);
  await writeFile(temp, `${JSON.stringify(status)}\n`, { flag: "wx", mode: 0o600 });
  if (owner) await chown(temp, owner.uid, owner.gid);
  await rename(temp, statusFile(dataDir));
}

export async function readStatus(dataDir: string): Promise<UpdateStatus | null> {
  try {
    const parsed = JSON.parse(await readFile(statusFile(dataDir), "utf8")) as UpdateStatus;
    return typeof parsed.state === "string" && typeof parsed.version === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Takes the request the server left: a regular, small file naming a channel and a version, removed as it is read so
 * the path unit can fire again. Anything else in it is ignored, and nothing of it is echoed back.
 */
export async function takeRequest(dataDir: string): Promise<{ channel: Channel; version: string }> {
  const file = requestFile(dataDir);
  const info = await lstat(file);
  if (!info.isFile() || info.size > 1024) {
    await unlink(file).catch(() => undefined);
    throw new Error("The update request isn't a plain file, so it was ignored.");
  }
  const text = await readFile(file, "utf8");
  await unlink(file).catch(() => undefined);
  let parsed: { channel?: unknown; version?: unknown };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error("The update request couldn't be read.");
  }
  const channel = CHANNELS.find((c) => c === parsed.channel);
  const version =
    typeof parsed.version === "string" && VERSION.test(parsed.version) ? parsed.version : undefined;
  if (!channel || !version)
    throw new Error("The update request named no channel or version TurnPanel knows.");
  return { channel, version };
}

export interface ApplyOptions {
  mode: "system" | "user";
  dataDir: string;
  /** `<releases base>/server`, from the official build (never from the request). */
  base: string;
  channel: Channel;
  version: string;
  /** The version running now: an older one is never installed (migrations only go forward). */
  current: string;
  /** Who the status file belongs to (the service account), on a system install. */
  owner?: { uid: number; gid: number };
  fetchImpl?: typeof fetch;
  /** Runs install.sh; replaced in tests. */
  runInstaller?: (script: string, args: string[]) => Promise<void>;
  arch?: string;
  platform?: NodeJS.Platform;
  now?: () => Date;
}

/** Downloads, checks and installs. Every outcome is written to the status file; a failure is also thrown. */
export async function applyUpdate(o: ApplyOptions): Promise<void> {
  const now = () => (o.now ?? (() => new Date()))().toISOString();
  const status = (state: UpdateState, message: string | null = null) =>
    writeStatus(o.dataDir, { state, version: o.version, message, at: now() }, o.owner);
  const work = await mkdtemp(join(tmpdir(), "turnpanel-update-"));
  try {
    await status("downloading");
    if (compareVersions(o.version, o.current) <= 0)
      throw new Error(
        `${o.version} isn't newer than ${o.current}, which is running. Older versions aren't installed.`,
      );
    const manifest = await fetchManifest(o.base, o.channel, o.fetchImpl);
    if (manifest.version !== o.version)
      throw new Error(
        `The ${o.channel} channel now names ${manifest.version}, not ${o.version}. Check for updates again.`,
      );
    const asset = manifest.assets[assetKey(o.arch, o.platform)];
    if (!asset || !/^[0-9a-f]{64}$/.test(asset.sha256) || !/^[\w.-]+\.tar\.gz$/.test(asset.file))
      throw new Error(`The ${o.channel} channel has no Linux build of ${o.version} for this CPU.`);
    if (new URL(asset.url).origin !== new URL(o.base).origin)
      throw new Error(
        `The ${o.channel} channel points the download somewhere other than the release bucket.`,
      );

    const tarball = join(work, asset.file);
    const res = await (o.fetchImpl ?? fetch)(asset.url, {
      redirect: "follow",
      signal: AbortSignal.timeout(30 * 60_000),
    });
    if (!res.ok || !res.body) throw new Error(`Downloading ${asset.file} answered ${res.status}.`);
    const hash = createHash("sha256");
    const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
    body.on("data", (chunk: Buffer) => hash.update(chunk));
    await pipeline(body, createWriteStream(tarball, { mode: 0o600 }));
    const bytes = (await stat(tarball)).size;
    const sha = hash.digest("hex");
    if (bytes !== asset.bytes || sha !== asset.sha256)
      throw new Error(`${asset.file} didn't match the release (size or SHA-256), so it wasn't installed.`);

    await run("tar", ["-xzf", tarball, "-C", work]);
    const dir = join(work, asset.file.replace(/\.tar\.gz$/, ""));
    await checkSums(dir);
    await status("installing");
    const install = o.runInstaller ?? ((script, args) => run("bash", [script, ...args], dir));
    await install(join(dir, "install.sh"), [o.mode === "system" ? "--system" : "--user"]);
    await status("done");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await status("failed", message).catch(() => undefined);
    throw err;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** The tarball's own SHA256SUMS: every file it lists must be there with that hash. */
export async function checkSums(dir: string): Promise<void> {
  let text: string;
  try {
    text = await readFile(join(dir, "SHA256SUMS"), "utf8");
  } catch {
    throw new Error("The downloaded tarball has no SHA256SUMS, so it wasn't installed.");
  }
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (!m) continue;
    const [, want, name] = m as unknown as [string, string, string];
    if (name.startsWith("/") || name.split("/").includes(".."))
      throw new Error(`SHA256SUMS names ${name}, outside the tarball.`);
    const got = createHash("sha256")
      .update(await readFile(join(dir, name)))
      .digest("hex");
    if (got !== want)
      throw new Error(`${name} in the tarball doesn't match its SHA256SUMS, so it wasn't installed.`);
  }
}

function run(cmd: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (c: Buffer) => {
      output += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      output += c.toString();
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${cmd} ${args[0] ?? ""} failed (exit code ${code}): ${output.trim().split("\n").slice(-5).join(" ")}`,
          ),
        );
    });
  });
}
