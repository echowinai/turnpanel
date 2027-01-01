import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type AuditRecordInput, type settingsTools } from "@turnpanel/api";
import { BASE_IMAGE_VERSION, endpoint, type ServerConfig } from "@turnpanel/config";
import {
  type AssetRelease,
  downloadSigned,
  fetchManifest,
  type SignedAsset,
  type TrustedKey,
  verifyAsset,
} from "../reaching/signed-download.js";

type Download = settingsTools.MachineView["baseImage"]["download"];

export type BaseImageReadiness =
  | { ready: true; state: "not_needed" | "given" }
  | { ready: true; state: "ready"; version: string }
  | { ready: false; state: "downloading" | "verifying"; receivedBytes: number; totalBytes: number | null }
  | { ready: false; state: "failed"; error: string | null; reason?: "network" | "disk" | "other" }
  | { ready: false; state: "missing" };

/**
 * The node's base images (base-image.md section 5): downloaded once per node into `<data>/images/<version>.img`,
 * signature and hash checked, the previous version kept until nothing uses it so an image update can roll back.
 * The manifest of a version is `<baseImage url>/<version>/manifest-<arch>.json` (`latest` when none is named).
 */
export class BaseImages {
  private download: Download = {
    state: "idle",
    version: null,
    receivedBytes: 0,
    totalBytes: null,
    error: null,
  };
  private running: Promise<Download> | undefined;
  private followup: Promise<unknown> | undefined;
  /** The newest published version the last check saw (signature verified), or null when none was read. */
  private published: string | null = null;
  private timer: NodeJS.Timeout | undefined;
  private retry: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  /** Release metadata read from `<version>.release.json`, so a space list doesn't touch the disk each time. */
  private releases = new Map<string, AssetRelease | null>();
  /** The versions spaces record (`useSpaces`), so one restored from another machine gets the image it was made on. */
  private spacesUse: () => readonly string[] = () => [];

  constructor(
    private readonly d: {
      config: ServerConfig;
      dataDir: string;
      trusted: readonly TrustedKey[];
      arch?: string;
      fetch?: typeof fetch;
      publish(event: Download): void;
      audit: { record(input: AuditRecordInput): unknown };
      /** Whether this machine can boot space VMs; a node that can't has no use for an image. Defaults to yes. */
      canRunVms?: () => boolean;
      canAutoDownload?: () => Promise<boolean>;
      /**
       * How long to wait before each new try when a download fails on the network (base-image.md section 5): a
       * dropped connection resumes where it stopped. Three tries over about a minute by default.
       */
      retryDelaysMs?: readonly number[];
    },
  ) {}

  get dir(): string {
    return join(this.d.dataDir, "images");
  }

  pathOf(version: string): string {
    return join(this.dir, `${version}.img`);
  }

  private releasePath(version: string): string {
    return join(this.dir, `${version}.release.json`);
  }

  /**
   * What a version's release said about itself (a security flag, "what's new"), kept beside the image when its
   * signed manifest was read; null for a version whose manifest said nothing or was never read (an imported file).
   */
  releaseOf(version: string): AssetRelease | null {
    const known = this.releases.get(version);
    if (known !== undefined) return known;
    let release: AssetRelease | null = null;
    try {
      const r = JSON.parse(readFileSync(this.releasePath(version), "utf8")) as Partial<AssetRelease>;
      release = {
        security: r.security === true,
        notes: typeof r.notes === "string" ? r.notes : null,
        notesUrl: typeof r.notesUrl === "string" ? r.notesUrl : null,
      };
    } catch {
      release = null;
    }
    this.releases.set(version, release);
    return release;
  }

  /** Keeps a verified manifest's release metadata for its version. A manifest without any leaves nothing. */
  private async keepRelease(manifest: SignedAsset): Promise<void> {
    if (!manifest.release) return;
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.releasePath(manifest.version), `${JSON.stringify(manifest.release)}\n`);
    this.releases.set(manifest.version, manifest.release);
  }

  private get pointer(): string {
    return join(this.dir, "current");
  }

  /** Versions on this node, newest first by name (`base-<year>.<month>.<n>` sorts in time order). */
  async kept(): Promise<string[]> {
    const files = await readdir(this.dir).catch(() => [] as string[]);
    return files
      .filter((f) => f.endsWith(".img"))
      .map((f) => f.slice(0, -4))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  }

  /** The version new spaces boot: a local override, the app pin when downloaded, or the last downloaded image. */
  async current(): Promise<string | null> {
    const configured = this.d.config.values.baseImage;
    if (configured)
      return (
        configured
          .split(/[\\/]/)
          .pop()
          ?.replace(/\.(img|tar\.gz)$/, "") ?? null
      );
    if (BASE_IMAGE_VERSION) return existsSync(this.pathOf(BASE_IMAGE_VERSION)) ? BASE_IMAGE_VERSION : null;
    const pointed = (await readFile(this.pointer, "utf8").catch(() => "")).trim();
    if (pointed && existsSync(this.pathOf(pointed))) return pointed;
    return (await this.kept())[0] ?? null;
  }

  /** The same as `current`, for code that can't wait (a space's list entry). */
  currentSync(): string | null {
    const configured = this.d.config.values.baseImage;
    if (configured)
      return (
        configured
          .split(/[\\/]/)
          .pop()
          ?.replace(/\.(img|tar\.gz)$/, "") ?? null
      );
    if (BASE_IMAGE_VERSION) return existsSync(this.pathOf(BASE_IMAGE_VERSION)) ? BASE_IMAGE_VERSION : null;
    try {
      const pointed = readFileSync(this.pointer, "utf8").trim();
      if (pointed && existsSync(this.pathOf(pointed))) return pointed;
      return (
        readdirSync(this.dir)
          .filter((f) => f.endsWith(".img"))
          .map((f) => f.slice(0, -4))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0] ?? null
      );
    } catch {
      return null;
    }
  }

  state(): Download {
    return this.download;
  }

  private set(next: Partial<Download>): void {
    this.download = { ...this.download, ...next };
    this.d.publish(this.download);
  }

  /**
   * Whether this node can start a space now as far as the base image goes (base-image.md section 5, "Ready"): what
   * a TurnPanel Cloud computer waits for before it is handed over, so its first space never waits on a download.
   * `not_needed` on a node that runs no sandboxes, `given` when the configuration names an image file.
   */
  readiness(): BaseImageReadiness {
    if (this.d.canRunVms && !this.d.canRunVms()) return { ready: true, state: "not_needed" };
    if (this.d.config.values.baseImage) return { ready: true, state: "given" };
    // With an app pin, the current image is the pinned one or none: a new space boots the pin.
    const current = this.currentSync();
    if (current !== null) return { ready: true, state: "ready", version: current };
    const d = this.download;
    if (d.state === "failed")
      return { ready: false, state: "failed", error: d.error, ...(d.reason ? { reason: d.reason } : {}) };
    if (d.state === "downloading" || d.state === "verifying")
      return {
        ready: false,
        state: d.state,
        receivedBytes: d.receivedBytes,
        totalBytes: d.totalBytes,
      };
    return { ready: false, state: "missing" };
  }

  /** Starts the download and returns at once with its state; progress goes out on `workspace:image`. */
  /** Tells `ensure` which versions the node's spaces record (the server's space store). */
  useSpaces(versions: () => readonly string[]): void {
    this.spacesUse = versions;
  }

  /** `current`: whether the download becomes the version new spaces boot (not for an older one a space needs). */
  start(version?: string, current = true): Download {
    const outside = endpoint("baseImage", this.d.config);
    if ("off" in outside)
      throw new ApiError(
        outside.off === "not_configured" ? "unavailable" : "unavailable_in_air_gap",
        outside.off === "not_configured"
          ? "This build has no address to download base images from (a build from source). Copy the base image file to <data>/images/<version>.img instead."
          : "Air-gapped mode makes no outside calls. Copy the base image file to <data>/images/<version>.img instead.",
      );
    if (this.running) return this.download;
    this.download = {
      state: "downloading",
      version: version ?? null,
      receivedBytes: 0,
      totalBytes: null,
      error: null,
    };
    this.d.publish(this.download);
    this.running = this.runWithRetries(outside.url, version, current)
      .catch((err: Error) => {
        const reason = failureReason(err);
        this.set({ state: "failed", error: failureWords(err, reason), reason });
        return this.download;
      })
      .finally(() => {
        this.running = undefined;
      });
    // One download at a time: what else a space needs comes right after a good one, not at the next retry
    // (found 2026-11-13: a moved space waited 15 minutes behind the pinned image's download).
    this.followup = this.running.then((d) => (d.state === "done" ? this.ensure() : false));
    return this.download;
  }

  /** Wait for this exact request, independently of background downloads queued after it. */
  async downloadVersion(version: string): Promise<Download> {
    await this.idle();
    this.start(version, false);
    const result = await this.running;
    if (!result) throw new Error("The requested image download did not start.");
    return result;
  }

  /**
   * The published version when it is newer than every version on this node, else null (none newer, not checked yet,
   * air-gapped, or no image address). Never downloads.
   */
  async available(): Promise<string | null> {
    if (!this.published || "off" in endpoint("baseImage", this.d.config)) return null;
    const have = [...(await this.kept()), ...[await this.current()].filter((v): v is string => v !== null)];
    return have.every((v) => v.localeCompare(this.published as string, "en", { numeric: true }) < 0)
      ? this.published
      : null;
  }

  /** Reads the signed `latest` manifest once. A failure leaves what was known and is not an error for anyone. */
  check(): Promise<void> {
    if (this.checking) return this.checking;
    const outside = endpoint("baseImage", this.d.config);
    if ("off" in outside) return Promise.resolve();
    const arch = this.d.arch ?? (process.arch === "arm64" ? "arm64" : "amd64");
    this.checking = (async () => {
      try {
        const manifest = await fetchManifest(
          `${outside.url}/${BASE_IMAGE_VERSION ?? "latest"}/manifest-${arch}.json`,
          this.d.fetch ?? fetch,
        );
        verifyAsset(manifest, this.d.trusted);
        this.published = manifest.version;
        await this.keepRelease(manifest);
      } catch {
        // Offline or a bad manifest: keep the last answer.
      }
    })().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  /**
   * Download the app pin when missing, or latest on first run in a source build with an image endpoint.
   * Existing spaces keep their recorded versions. Explicit local images and outside-call policy take precedence.
   */
  async ensure(): Promise<boolean> {
    if (this.running || (this.d.canRunVms && !this.d.canRunVms())) return false;
    if ("off" in endpoint("baseImage", this.d.config) || this.d.config.values.baseImage) return false;
    if (this.d.canAutoDownload && !(await this.d.canAutoDownload())) return false;
    const current = await this.current();
    if (!(BASE_IMAGE_VERSION ? current === BASE_IMAGE_VERSION : current !== null)) {
      this.start();
      return true;
    }
    // A space restored from another machine (a move, or a backup's restore) records the image it was made on, which
    // this one may never have had: the target downloads it (migration.md section 2; found 2026-11-13, when a moved
    // container space couldn't start). Once it is here the server starts the spaces that were waiting for it.
    const missing = [...new Set(this.spacesUse())].find((v) => v !== current && !existsSync(this.pathOf(v)));
    if (!missing) return false;
    this.start(missing, false);
    return true;
  }

  /**
   * Checks now (without holding up the start) and then once a day, and makes sure there is an image: now, and
   * again every `retryMs` while there is none, so a download that failed (offline, a sleep) is tried again.
   */
  watch(everyMs = 24 * 60 * 60 * 1000, retryMs = 15 * 60 * 1000): void {
    if (this.timer) return;
    void this.check();
    this.timer = setInterval(() => void this.check(), everyMs);
    this.timer.unref();
    void this.ensure();
    this.retry = setInterval(() => void this.ensure(), retryMs);
    this.retry.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.retry) clearInterval(this.retry);
    this.timer = undefined;
    this.retry = undefined;
  }

  /** Resolves when the running download ends (tests, shutdown). */
  async idle(): Promise<void> {
    do {
      await this.running;
      await this.followup;
    } while (this.running);
  }

  /** `run`, tried again after a pause when the network was the problem; a partial download resumes. */
  private async runWithRetries(
    base: string,
    requested: string | undefined,
    current: boolean,
  ): Promise<Download> {
    const delays = this.d.retryDelaysMs ?? [5_000, 15_000, 45_000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.run(base, requested, current);
      } catch (err) {
        const pause = delays[attempt];
        if (pause === undefined || failureReason(err as Error) !== "network") throw err;
        this.set({ state: "downloading" });
        await new Promise((r) => setTimeout(r, pause).unref?.());
      }
    }
  }

  private async run(base: string, requested: string | undefined, current = true): Promise<Download> {
    const doFetch = this.d.fetch ?? fetch;
    const arch = this.d.arch ?? (process.arch === "arm64" ? "arm64" : "amd64");
    const manifest = await fetchManifest(
      `${base}/${requested ?? BASE_IMAGE_VERSION ?? "latest"}/manifest-${arch}.json`,
      doFetch,
    );
    verifyAsset(manifest, this.d.trusted);
    const expected = requested ?? BASE_IMAGE_VERSION;
    if (expected && manifest.version !== expected)
      throw new Error(
        `The base image manifest names ${manifest.version}, expected ${expected}. Nothing was applied.`,
      );
    // What is downloaded: the compressed copy when there is one.
    this.set({ version: manifest.version, totalBytes: manifest.compressed?.size ?? manifest.size ?? null });
    await mkdir(this.dir, { recursive: true });
    if (!existsSync(this.pathOf(manifest.version))) {
      await downloadSigned({
        asset: manifest,
        trusted: this.d.trusted,
        fetch: doFetch,
        dest: this.pathOf(manifest.version),
        mode: 0o644,
        onProgress: (received, total) => {
          // Every few percent is enough for a progress bar; a flood of events isn't.
          const step = Math.max(1, Math.floor((total ?? 100 * 1024 * 1024) / 100));
          if (received - this.download.receivedBytes >= step || received === total)
            this.set({ receivedBytes: received, totalBytes: total });
        },
        onVerifying: () => this.set({ state: "verifying" }),
      });
    }
    await this.keepRelease(manifest);
    if (current) await writeFile(this.pointer, manifest.version);
    this.d.audit.record({
      actor: { type: "system", id: "system" },
      action: "image.updated",
      outcome: "success",
      details: { version: manifest.version, how: "download" },
    });
    this.set({ state: "done", receivedBytes: this.download.totalBytes ?? this.download.receivedBytes });
    return this.download;
  }

  /** Removes versions that are neither current nor in use by a space. Returns what was removed. */
  async prune(inUse: ReadonlySet<string>): Promise<string[]> {
    const current = await this.current();
    const removed: string[] = [];
    for (const version of await this.kept()) {
      if (version === current || inUse.has(version)) continue;
      await rm(this.pathOf(version), { force: true });
      await rm(this.releasePath(version), { force: true });
      this.releases.delete(version);
      removed.push(version);
    }
    return removed;
  }
}

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** What made a download fail, read from the error and its cause: the network, the disk, or something else. */
export function failureReason(err: Error): "network" | "disk" | "other" {
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (code === "ENOSPC" || code === "EDQUOT") return "disk";
    if (typeof code === "string" && NETWORK_CODES.has(code)) return "network";
    // fetch rejects with a TypeError ("fetch failed") when it can't reach the server or the connection drops.
    if (e instanceof TypeError && /fetch failed|network|terminated/i.test(e.message)) return "network";
    if (e instanceof Error && /answered 5\d\d|answered 429/.test(e.message)) return "network";
  }
  return "other";
}

/** The failure in plain words, saying what went wrong and what happens next. Never a step to take by hand. */
export function failureWords(err: Error, reason: "network" | "disk" | "other"): string {
  if (reason === "disk")
    return "There isn't enough free disk space on this computer for the space environment. Free some space, then try again.";
  if (reason === "network")
    return "TurnPanel couldn't reach the download server, so the space environment didn't finish downloading. Check this computer's internet connection. It tries again by itself.";
  return err.message;
}
