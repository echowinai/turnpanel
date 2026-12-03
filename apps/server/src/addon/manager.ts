import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  type WriteStream,
} from "node:fs";
import { chmod, copyFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, accountTools } from "@turnpanel/api";
import { ADDON_PUBLIC_KEYS, endpoint, isOfficialAddonBuild, type ServerConfig } from "@turnpanel/config";
import {
  addonMessage,
  downloadSigned,
  fetchManifest,
  parseSignedAsset,
  type SignedAsset,
  type TrustedKey,
  verifyAsset,
} from "../reaching/signed-download.js";
import {
  AddonClient,
  type AddonEndpoint,
  type AddonPresence,
  type AddonTarget,
  checkHello,
} from "./client.js";
import type { AddonHello } from "./protocol.js";

/**
 * The add-on manager (addon.md §2 and §3): fetches the signed TurnPanel add-on (or uses `addon_path` in
 * development), starts it with its socket, state folder and control token, restarts it when it exits, swaps in
 * new versions between requests, and keeps it stopped in air-gapped mode.
 */

export type AddonState =
  /** This build has no add-on to fetch (a build from source), and no `addon_path`. */
  | "not_installed"
  /** Air-gapped mode: stopped and never started. */
  | "air_gap"
  /** An official build was given `addon_path` without `addon_unsigned=allow`. */
  | "refused"
  | "downloading"
  | "starting"
  | "running"
  /** Stopped for good after crashing too often, or it couldn't be fetched or started. */
  | "failed"
  | "stopped";

export interface AddonStatus {
  state: AddonState;
  version: string | null;
  features: string[];
  /** Running from `addon_path`, with no signature check. */
  unsigned: boolean;
  path: string | null;
  /** In plain words, when it isn't running. */
  reason: string | null;
  /** The last update check's problem, when the running version couldn't be replaced. */
  updateProblem: string | null;
  /** Why the copy bundled with this build was ignored (it failed its check), when it was. */
  bundledProblem: string | null;
}

export interface AddonManagerDeps {
  config: ServerConfig;
  dataDir: string;
  /** Where the signed manifests are. Defaults to the build-time hook in packages/config. */
  manifestUrl?: () => string | undefined;
  /** The keys the manifest must be signed with. Defaults to `ADDON_PUBLIC_KEYS`. */
  publicKeys?: () => readonly TrustedKey[];
  /** Where the build keeps its bundled copy (`manifest.json` and the binary). Defaults to `<resources_dir>/addon`. */
  bundledDir?: () => string | undefined;
  /** Whether this is an official build, which refuses an unsigned `addon_path`. */
  official?: () => boolean;
  /** The environment the add-on starts with (PATH and the like), besides its control token. */
  env?: Record<string, string>;
  fetch?: typeof fetch;
  spawn?: typeof nodeSpawn;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Waits before each restart after a crash. */
  restartDelaysMs?: number[];
  crashWindowMs?: number;
  maxCrashes?: number;
  /** How often to look for a new version. */
  checkEveryMs?: number;
  readyTimeoutMs?: number;
  /** How long an update waits for requests on the old process before stopping it anyway. */
  drainMs?: number;
  clock?: () => number;
  log?(line: string): void;
}

interface Running {
  child: ChildProcess;
  endpoint: AddonEndpoint;
  hello: AddonHello;
  binary: string;
  socket: string | undefined;
  inflight: number;
  drained?: () => void;
  stopping: boolean;
}

interface Installed {
  version: string;
  binary: string;
}

const DAY_MS = 86_400_000;
const FETCH_RETRY_MS = 10 * 60_000;

/** Compares dotted version numbers (`1.10.0` after `1.9.0`); anything that isn't numeric sorts by its text. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.+-]/);
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const [x, y] = [pa[i] ?? "0", pb[i] ?? "0"];
    const [nx, ny] = [Number(x), Number(y)];
    if (Number.isInteger(nx) && Number.isInteger(ny)) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const fileSha256 = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });

export const ADDON_STOPPED_AFTER_CRASHES =
  "The TurnPanel add-on stopped three times in five minutes, so it won't be started again until TurnPanel restarts.";

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());

export class AddonManager {
  readonly client: AddonClient;
  private current: Running | undefined;
  private state: AddonState = "stopped";
  private reason: string | null = null;
  private updateProblem: string | null = null;
  private bundledProblem: string | null = null;
  private crashes: number[] = [];
  private restartTimer: NodeJS.Timeout | undefined;
  private checkTimer: NodeJS.Timeout | undefined;
  private busy: Promise<void> | undefined;
  private stopped = false;
  private generation = 0;
  private log: WriteStream | undefined;

  constructor(private readonly d: AddonManagerDeps) {
    this.client = new AddonClient({
      target: () => this.target(),
      presence: () => this.presence(),
      missing: () => this.missing(),
    });
    // Known before it starts: a build with no add-on to fetch or bundle and no addon_path has none.
    if (!d.config.values.addonPath && !this.manifestUrl() && !this.bundled()) {
      this.state = "not_installed";
      this.reason = accountTools.ADDON_MISSING;
    }
  }

  // ---- paths ---------------------------------------------------------------------------------------

  private get platform(): NodeJS.Platform {
    return this.d.platform ?? process.platform;
  }

  private dir(): string {
    return join(this.d.dataDir, "node", "addon");
  }

  private binaryFor(version: string): string {
    const safe = version.replace(/[^A-Za-z0-9._-]/g, "_");
    return join(this.dir(), `turnpanel-addon-${safe}${this.platform === "win32" ? ".exe" : ""}`);
  }

  /** `addon.sock`, and `addon-2.sock` for the second process during an update; the two names alternate. */
  private socketFor(slot: number): string {
    const name = slot === 0 ? "addon.sock" : "addon-2.sock";
    const inData = join(this.dir(), name);
    // Unix socket paths are limited to about 100 bytes.
    if (Buffer.byteLength(inData) < 100) return inData;
    const hash = createHash("sha256").update(this.d.dataDir).digest("hex").slice(0, 12);
    return join(tmpdir(), `tp-addon-${hash}-${slot}.sock`);
  }

  private installedFile(): string {
    return join(this.dir(), "installed.json");
  }

  private installed(): Installed | undefined {
    try {
      const i = JSON.parse(readFileSync(this.installedFile(), "utf8")) as Installed;
      return existsSync(i.binary) ? i : undefined;
    } catch {
      return undefined;
    }
  }

  private now(): number {
    return (this.d.clock ?? Date.now)();
  }

  private note(line: string): void {
    this.d.log?.(line);
  }

  // ---- what callers see ----------------------------------------------------------------------------

  private target(): AddonTarget | undefined {
    const r = this.current;
    if (!r || r.stopping || this.d.config.values.airGap) return undefined;
    return {
      endpoint: r.endpoint,
      hello: r.hello,
      begin: () => {
        r.inflight += 1;
        let ended = false;
        return () => {
          if (ended) return;
          ended = true;
          r.inflight -= 1;
          if (r.inflight === 0) r.drained?.();
        };
      },
    };
  }

  private presence(): AddonPresence {
    if (this.d.config.values.airGap) return "air_gap";
    if (this.target()) return "present";
    return this.state === "not_installed" || this.state === "refused" ? "absent" : "down";
  }

  private missing(): ApiError {
    switch (this.presence()) {
      case "air_gap":
        return new ApiError(
          "unavailable_in_air_gap",
          "Air-gapped mode makes no outside calls, so the TurnPanel add-on is stopped.",
        );
      case "present":
        return new ApiError(
          "unavailable",
          "This version of the TurnPanel add-on doesn't offer that. Update the add-on.",
        );
      case "down":
        return new ApiError(
          "unavailable",
          `The TurnPanel add-on isn't running right now${this.reason ? `: ${this.reason}` : ""}. Look at Health.`,
        );
      default:
        return new ApiError("unavailable", accountTools.ADDON_MISSING);
    }
  }

  status(): AddonStatus {
    const r = this.current;
    const unsigned = this.d.config.values.addonPath !== undefined;
    return {
      state: this.d.config.values.airGap ? "air_gap" : this.state,
      version: r?.hello.version ?? this.installed()?.version ?? null,
      features: r?.hello.features ?? [],
      unsigned,
      path: unsigned ? (this.d.config.values.addonPath ?? null) : (r?.binary ?? null),
      reason: this.d.config.values.airGap
        ? "Air-gapped mode makes no outside calls, so the add-on is stopped."
        : this.reason,
      updateProblem: this.updateProblem,
      bundledProblem: this.bundledProblem,
    };
  }

  // ---- lifecycle -----------------------------------------------------------------------------------

  /** Starts the add-on where it may run, and the daily check for a new version. */
  async start(): Promise<void> {
    this.stopped = false;
    if (!this.checkTimer) {
      this.checkTimer = setInterval(
        () => void (this.current ? this.checkForUpdate() : this.reconcile()),
        this.d.checkEveryMs ?? DAY_MS,
      );
      this.checkTimer.unref();
    }
    await this.reconcile();
  }

  /** Runs starts, stops and updates one at a time. */
  private serially(run: () => Promise<void>): Promise<void> {
    const next = (this.busy ?? Promise.resolve()).then(run, run);
    this.busy = next;
    const clear = () => {
      if (this.busy === next) this.busy = undefined;
    };
    next.then(clear, clear);
    return next;
  }

  /** Runs the add-on exactly when it may: stopped in air-gapped mode, started otherwise. */
  reconcile(): Promise<void> {
    const run = async () => {
      if (this.stopped) return;
      if (this.d.config.values.airGap) {
        this.clearRestart();
        await this.stopCurrent();
        this.state = "air_gap";
        return;
      }
      if (this.current) return;
      if (this.state === "failed" && this.crashes.length >= (this.d.maxCrashes ?? 3)) return;
      await this.launch();
    };
    return this.serially(run);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearRestart();
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = undefined;
    await this.busy?.catch(() => undefined);
    await this.stopCurrent();
    this.state = "stopped";
    const log = this.log;
    this.log = undefined;
    // Waits for the file to close, so the data folder can be removed right after stopping.
    if (log && !log.closed) {
      await new Promise<void>((resolve) => {
        log.once("close", resolve);
        log.end();
      });
    }
  }

  private clearRestart(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
  }

  /** Which binary to run, fetching it when needed. Undefined when there is nothing to run, with the state saying why. */
  private async binary(): Promise<{ path: string; version: string | null } | undefined> {
    const v = this.d.config.values;
    if (v.addonPath) {
      const official = (this.d.official ?? isOfficialAddonBuild)();
      if (official && v.addonUnsigned !== "allow") {
        this.state = "refused";
        this.reason =
          "This official build won't run an unsigned add-on from addon_path unless addon_unsigned is allow.";
        return undefined;
      }
      return { path: v.addonPath, version: null };
    }
    await this.installBundled();
    const manifestUrl = this.manifestUrl();
    const have = this.installed();
    if (!manifestUrl) {
      // A bundled copy needs no address; without it and without a bundle there is nothing to run.
      if (have) return { path: have.binary, version: have.version };
      if (this.bundled() && this.bundledProblem) {
        this.state = "failed";
        this.reason = this.bundledProblem;
        return undefined;
      }
      this.state = "not_installed";
      this.reason = accountTools.ADDON_MISSING;
      return undefined;
    }
    try {
      const manifest = await this.fetchManifest(manifestUrl);
      // Never go back to an older version than the one already checked (the bundled copy can be newer).
      if (have && compareVersions(manifest.version, have.version) <= 0)
        return { path: have.binary, version: have.version };
      this.state = "downloading";
      return { path: await this.download(manifest), version: manifest.version };
    } catch (err) {
      // Offline, or a bad manifest: a binary checked earlier is still good.
      if (have) {
        this.updateProblem = (err as Error).message;
        return { path: have.binary, version: have.version };
      }
      this.state = "failed";
      this.reason = (err as Error).message;
      // Not a crash: try again in a while, as the network may come back.
      this.clearRestart();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        void this.reconcile();
      }, FETCH_RETRY_MS);
      this.restartTimer.unref();
      return undefined;
    }
  }

  /** The folder of the copy this build carries, when it has one (addon.md §2). */
  private bundledFolder(): string | undefined {
    if (this.d.bundledDir) return this.d.bundledDir();
    const resources = this.d.config.values.resourcesDir;
    return resources ? join(resources, "addon") : undefined;
  }

  private bundled(): { dir: string; manifest: string; binary: string } | undefined {
    const dir = this.bundledFolder();
    if (!dir) return undefined;
    const manifest = join(dir, "manifest.json");
    if (!existsSync(manifest)) return undefined;
    return { dir, manifest, binary: join(dir, `turnpanel-addon${this.platform === "win32" ? ".exe" : ""}`) };
  }

  /**
   * Installs the copy this build carries when nothing is installed or the installed version is older, after the
   * same checks as a download: the manifest's signature, then the binary's hash. A copy that fails is ignored
   * and the reason is kept for Health (addon.md §2).
   */
  private async installBundled(): Promise<void> {
    const b = this.bundled();
    if (!b) return;
    let manifest: SignedAsset;
    try {
      manifest = parseSignedAsset(JSON.parse(readFileSync(b.manifest, "utf8")));
    } catch (err) {
      this.bundledProblem = `The add-on bundled with this build was ignored: its manifest can't be read (${(err as Error).message}).`;
      return;
    }
    const have = this.installed();
    if (have && compareVersions(have.version, manifest.version) >= 0) {
      this.bundledProblem = null;
      return;
    }
    const dest = this.binaryFor(manifest.version);
    const part = `${dest}.part`;
    try {
      verifyAsset(manifest, (this.d.publicKeys ?? (() => ADDON_PUBLIC_KEYS))(), addonMessage);
      mkdirSync(this.dir(), { recursive: true, mode: 0o700 });
      await copyFile(b.binary, part);
      if ((await fileSha256(part)) !== manifest.sha256)
        throw new Error(`its binary doesn't match the hash the manifest names (add-on ${manifest.version})`);
      await chmod(part, 0o700);
      await rename(part, dest);
      await writeFile(this.installedFile(), JSON.stringify({ version: manifest.version, binary: dest }), {
        mode: 0o600,
      });
      this.bundledProblem = null;
      this.note(`Installed the bundled TurnPanel add-on ${manifest.version}.`);
    } catch (err) {
      await rm(part, { force: true });
      this.bundledProblem = `The add-on bundled with this build was ignored: ${(err as Error).message}`;
      this.note(this.bundledProblem);
    }
  }

  private manifestUrl(): string | undefined {
    if (this.d.manifestUrl) return this.d.manifestUrl();
    const answer = endpoint("addonManifest", this.d.config);
    return "url" in answer ? answer.url : undefined;
  }

  private fetchManifest(base: string): Promise<SignedAsset> {
    const arch = this.d.arch ?? process.arch;
    return fetchManifest(`${base.replace(/\/+$/, "")}/${this.platform}-${arch}.json`, this.d.fetch ?? fetch);
  }

  /** Verifies the manifest's signature and the bytes' hash, then keeps the binary. Nothing is kept otherwise. */
  private async download(manifest: SignedAsset): Promise<string> {
    const dest = this.binaryFor(manifest.version);
    mkdirSync(this.dir(), { recursive: true, mode: 0o700 });
    await downloadSigned({
      asset: manifest,
      trusted: (this.d.publicKeys ?? (() => ADDON_PUBLIC_KEYS))(),
      fetch: this.d.fetch ?? fetch,
      dest,
      mode: 0o700,
      message: addonMessage,
    });
    await chmod(dest, 0o700);
    await writeFile(this.installedFile(), JSON.stringify({ version: manifest.version, binary: dest }), {
      mode: 0o600,
    });
    return dest;
  }

  private async launch(): Promise<void> {
    const bin = await this.binary();
    if (!bin) return;
    this.state = "starting";
    try {
      this.current = await this.spawn(bin.path, 0);
      this.state = "running";
      this.reason = null;
      this.note(`TurnPanel add-on ${this.current.hello.version} is running.`);
    } catch (err) {
      this.state = "failed";
      this.reason = (err as Error).message;
      this.crashed();
    }
  }

  private logStream(): WriteStream {
    if (!this.log) {
      const dir = join(this.d.dataDir, "node", "logs");
      mkdirSync(dir, { recursive: true });
      const stream = createWriteStream(join(dir, "addon.log"), { flags: "a", mode: 0o600 });
      // A log that can't be written (the folder was removed, the disk is full) must not take the server down;
      // the next line starts a new stream.
      stream.on("error", () => {
        if (this.log === stream) this.log = undefined;
      });
      this.log = stream;
    }
    return this.log;
  }

  /** Starts one add-on process and waits until it says hello. */
  private async spawn(binary: string, slot: number): Promise<Running> {
    mkdirSync(join(this.dir(), "state"), { recursive: true, mode: 0o700 });
    const token = randomBytes(32).toString("base64url");
    const windows = this.platform === "win32";
    let endpointOf: AddonEndpoint;
    let socket: string | undefined;
    let args: string[];
    if (windows) {
      const port = await freePort();
      endpointOf = { host: "127.0.0.1", port, token };
      args = ["serve", "--listen", `127.0.0.1:${port}`, "--state", join(this.dir(), "state")];
    } else {
      socket = this.socketFor(slot);
      await rm(socket, { force: true });
      endpointOf = { socketPath: socket, token };
      args = ["serve", "--socket", socket, "--state", join(this.dir(), "state")];
    }
    const child = (this.d.spawn ?? nodeSpawn)(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...(this.d.env ?? {}), TURNPANEL_ADDON_TOKEN: token },
    });
    const log = this.logStream();
    child.stdout?.on("data", (c: Buffer) => log.write(c));
    child.stderr?.on("data", (c: Buffer) => log.write(c));
    const generation = ++this.generation;
    let exited: string | undefined;
    const running: Running = {
      child,
      endpoint: endpointOf,
      hello: { name: "turnpanel-addon", version: "unknown", protocol: 1, features: [] },
      binary,
      socket,
      inflight: 0,
      stopping: false,
    };
    child.once("error", (err) => {
      exited = `it couldn't be started: ${err.message}`;
    });
    child.once("exit", (code, signal) => {
      exited ??= `it exited (${code ?? signal ?? "unknown"})`;
      if (socket) void rm(socket, { force: true });
      if (this.current === running && !running.stopping) {
        this.current = undefined;
        this.state = "failed";
        this.reason = `The add-on stopped: ${exited}.`;
        log.write(`[turnpanel] add-on generation ${generation} ${exited}\n`);
        this.crashed();
      }
    });
    // Hello, over the new process's own endpoint, until it answers.
    const probe = new AddonClient({
      target: () => ({ endpoint: endpointOf, hello: running.hello, begin: () => () => undefined }),
      presence: () => "present",
      missing: () => new ApiError("unavailable", "The add-on isn't answering yet."),
      timeoutMs: 2_000,
    });
    const deadline = this.now() + (this.d.readyTimeoutMs ?? 10_000);
    let last: Error | undefined;
    while (this.now() < deadline) {
      if (exited) throw new Error(`The TurnPanel add-on didn't start: ${exited}.`);
      try {
        running.hello = checkHello(await probe.hello());
        return running;
      } catch (err) {
        last = err as Error;
        if (err instanceof ApiError && err.message.includes("protocol")) {
          await this.kill(running);
          throw err;
        }
      }
      await sleep(50);
    }
    await this.kill(running);
    throw new Error(
      `The TurnPanel add-on didn't answer within ${Math.round((this.d.readyTimeoutMs ?? 10_000) / 1000)} seconds${last ? ` (${last.message})` : ""}.`,
    );
  }

  /** Records a crash and restarts after the next wait, or gives up after too many in a short time. */
  private crashed(): void {
    if (this.stopped || this.d.config.values.airGap) return;
    const now = this.now();
    const window = this.d.crashWindowMs ?? 5 * 60_000;
    this.crashes = [...this.crashes.filter((t) => now - t < window), now];
    const max = this.d.maxCrashes ?? 3;
    if (this.crashes.length >= max) {
      this.state = "failed";
      this.reason = `${ADDON_STOPPED_AFTER_CRASHES} Last problem: ${this.reason ?? "unknown"}`;
      this.note(this.reason);
      return;
    }
    const delays = this.d.restartDelaysMs ?? [1_000, 5_000];
    const wait = delays[Math.min(this.crashes.length - 1, delays.length - 1)] ?? 1_000;
    this.clearRestart();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.reconcile();
    }, wait);
    this.restartTimer.unref();
  }

  /** Looks for a newer version and, when there is one, starts it, moves requests to it, then stops the old one. */
  checkForUpdate(): Promise<void> {
    const run = async () => {
      if (this.stopped || this.d.config.values.airGap || this.d.config.values.addonPath) return;
      const old = this.current;
      const base = this.manifestUrl();
      if (!old || !base) return;
      let fresh: Running;
      try {
        const manifest = await this.fetchManifest(base);
        if (compareVersions(manifest.version, old.hello.version) <= 0) {
          this.updateProblem = null;
          return;
        }
        const binary = await this.download(manifest);
        fresh = await this.spawn(binary, old.socket === this.socketFor(0) ? 1 : 0);
      } catch (err) {
        this.updateProblem = `The new add-on version couldn't be started, so the running one stays: ${(err as Error).message}`;
        this.note(this.updateProblem);
        return;
      }
      // From here on new requests go to the new process; the old one finishes what it has, then stops.
      this.current = fresh;
      this.updateProblem = null;
      this.note(`TurnPanel add-on updated from ${old.hello.version} to ${fresh.hello.version}.`);
      await this.drain(old);
      await this.kill(old);
      if (old.binary !== fresh.binary && !this.d.config.values.addonPath)
        await rm(old.binary, { force: true });
    };
    return this.serially(run);
  }

  private drain(r: Running): Promise<void> {
    r.stopping = true;
    if (r.inflight === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.d.drainMs ?? 30_000);
      timer.unref();
      r.drained = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private kill(r: Running): Promise<void> {
    r.stopping = true;
    const child = r.child;
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 3000).unref();
    });
  }

  private async stopCurrent(): Promise<void> {
    const r = this.current;
    this.current = undefined;
    if (r) await this.kill(r);
  }
}
