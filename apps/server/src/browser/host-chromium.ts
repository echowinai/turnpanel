import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ApiError } from "@turnpanel/api";
import {
  CHROME_FOR_TESTING,
  type ChromeForTestingPlatform,
  chromeForTestingExecutable,
  chromeForTestingPlatform,
} from "./chrome-for-testing.js";
import { unzip } from "./unzip.js";

export interface HostChromiumDeps {
  /** `super_space_browser`: a Chromium the person who runs the server chose. Wins over everything else. */
  configured(): string | undefined;
  /** Where Chrome for Testing may be downloaded from now, or why not (the config module's endpoint answer). */
  download(): { url: string } | { off: "air_gap" | "switched_off" | "not_configured" };
  /** Where downloaded browsers are kept: `<data>/browsers`. */
  dir: string;
  /** A Chromium already on the computer (findChromium), asked each time so one installed later is found. */
  find(): string | undefined;
  platform?: NodeJS.Platform;
  arch?: string;
  /** False on a Linux whose C library is musl (Alpine): Chrome for Testing is built for glibc only. */
  glibc?: boolean;
  fetch?: typeof fetch;
  /** The build to download; CHROME_FOR_TESTING unless a test says otherwise. */
  pin?: ChromiumPin;
  log?(message: string): void;
}

export interface ChromiumPin {
  version: string;
  archives: Partial<Record<ChromeForTestingPlatform, { size: number; sha256: string }>>;
}

/** Progress of getting the browser, in words for the live view ("Downloading the browser: 40%"). */
export type ChromiumProgress = (note: string) => void;

const isGlibc = (): boolean =>
  process.platform !== "linux" ||
  Boolean(
    (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
      ?.glibcVersionRuntime,
  );

/**
 * The Chromium that spaces on the host run (browser.md section 1), the one owner of choosing it: the configured
 * one, else TurnPanel's own pinned Chrome for Testing (downloaded on first use, checked against its SHA-256 and
 * kept under the data folder), else a Chromium found on the computer. It never uses anyone's own browser profile:
 * each space gives it a profile of its own.
 */
export class HostChromium {
  private installing: Promise<string> | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly progress = new Set<ChromiumProgress>();
  private readonly pin: ChromiumPin;

  constructor(private readonly deps: HostChromiumDeps) {
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.pin = deps.pin ?? CHROME_FOR_TESTING;
  }

  /** Chrome for Testing's build for this computer, if there is one it can run. */
  private get pinned(): ChromeForTestingPlatform | undefined {
    if (this.platform === "linux" && !(this.deps.glibc ?? isGlibc())) return undefined;
    const p = chromeForTestingPlatform(this.platform, this.arch);
    return p && this.pin.archives[p] ? p : undefined;
  }

  /** Where the pinned build's program is once installed. */
  managedPath(): string | undefined {
    const p = this.pinned;
    return p ? join(this.installDir(p), ...chromeForTestingExecutable(p)) : undefined;
  }

  private installDir(p: ChromeForTestingPlatform): string {
    return join(this.deps.dir, "chrome-for-testing", this.pin.version, p);
  }

  /**
   * The program that would run now without downloading anything, if there is one. The server warms a host
   * space's browser at start only then: the download waits for the first real use, where its progress is shown.
   */
  available(): string | undefined {
    const configured = this.deps.configured();
    if (configured) return existsSync(configured) ? configured : undefined;
    const managed = this.managedPath();
    if (managed && existsSync(managed)) return managed;
    return this.deps.find();
  }

  /** The program to run, downloading TurnPanel's own when it is needed and allowed. */
  async executable(progress?: ChromiumProgress): Promise<string> {
    const configured = this.deps.configured();
    if (configured) {
      if (existsSync(configured)) return configured;
      throw new ApiError(
        "unavailable",
        `super_space_browser names ${configured}, which isn't there. Correct the path, or unset it to let TurnPanel download its own browser.`,
      );
    }
    const managed = this.managedPath();
    if (managed && existsSync(managed)) return managed;
    const p = this.pinned;
    const source = this.deps.download();
    if (p && "url" in source) {
      try {
        return await this.install(p, source.url, progress);
      } catch (err) {
        const found = this.deps.find();
        if (found) {
          this.deps.log?.(`Couldn't download Chrome for Testing, using ${found}: ${errorText(err)}`);
          return found;
        }
        throw err instanceof ApiError ? err : new ApiError("unavailable", errorText(err));
      }
    }
    const found = this.deps.find();
    if (found) return found;
    throw new ApiError("unavailable", this.missingMessage(p, source));
  }

  private missingMessage(
    p: ChromeForTestingPlatform | undefined,
    source: { url: string } | { off: string },
  ): string {
    const install =
      this.platform === "darwin"
        ? "Install Google Chrome or Chromium"
        : this.platform === "win32"
          ? "Install Google Chrome or Microsoft Edge"
          : "Install Chromium with the system's package manager (for example `apk add chromium` or `apt install chromium`)";
    const set = "or set super_space_browser to a Chromium's path";
    if (!p)
      return `TurnPanel has no browser download for this computer and found no Chromium on it. ${install}, ${set}.`;
    const why =
      "off" in source && source.off === "air_gap"
        ? "In air-gapped mode TurnPanel doesn't download its browser"
        : "Downloading TurnPanel's browser is turned off (browser_download)";
    return `${why}, and no Chromium was found on this computer. ${install}, ${set}, then try again.`;
  }

  /** One download at a time for the whole server: every space on the host shares the build. */
  private install(p: ChromeForTestingPlatform, base: string, progress?: ChromiumProgress): Promise<string> {
    if (progress) this.progress.add(progress);
    this.installing ??= this.download(p, base).finally(() => {
      this.installing = null;
      this.progress.clear();
    });
    return this.installing;
  }

  private report(note: string): void {
    for (const h of [...this.progress]) h(note);
  }

  private async download(p: ChromeForTestingPlatform, base: string): Promise<string> {
    const archive = this.pin.archives[p] as { size: number; sha256: string };
    const version = this.pin.version;
    const dir = this.installDir(p);
    const url = `${base.replace(/\/+$/, "")}/${version}/${p}/chrome-${p}.zip`;
    const tag = randomBytes(4).toString("hex");
    const zip = `${dir}.${tag}.zip`;
    const staging = `${dir}.${tag}.partial`;
    await mkdir(dirname(dir), { recursive: true });
    this.deps.log?.(`Downloading Chrome for Testing ${version} for ${p} from ${url}`);
    try {
      this.report("Downloading the browser");
      const res = await (this.deps.fetch ?? fetch)(url);
      if (!res.ok || !res.body)
        throw new Error(`the download answered ${res.status}. Check this computer's internet connection`);
      const hash = createHash("sha256");
      let received = 0;
      let shown = -1;
      const count = new Transform({
        transform: (chunk: Buffer, _enc, done) => {
          hash.update(chunk);
          received += chunk.length;
          const percent = Math.floor((received / archive.size) * 100);
          if (percent !== shown && percent <= 100) {
            shown = percent;
            this.report(`Downloading the browser: ${percent}%`);
          }
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as never), count, createWriteStream(zip));
      if (received !== archive.size || hash.digest("hex") !== archive.sha256)
        throw new Error(
          "the downloaded browser didn't match the checksum TurnPanel expects, so it wasn't used. Try again to download it again",
        );
      this.report("Unpacking the browser");
      await unzip(zip, staging);
      // A program fetched by a browser on macOS carries a quarantine mark that makes Gatekeeper refuse it; this
      // download has none, but a copy put here by hand might.
      if (this.platform === "darwin") spawnSync("xattr", ["-dr", "com.apple.quarantine", staging]);
      await rm(dir, { recursive: true, force: true });
      await rename(staging, dir);
      await this.removeOldVersions();
      this.deps.log?.(`Chrome for Testing ${version} is ready`);
      return join(dir, ...chromeForTestingExecutable(p));
    } catch (err) {
      throw new ApiError("unavailable", `TurnPanel couldn't download its browser: ${errorText(err)}.`);
    } finally {
      await rm(zip, { force: true });
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** Builds of earlier pins: a TurnPanel update moves the pin, and the old browser is no longer needed. */
  private async removeOldVersions(): Promise<void> {
    const root = join(this.deps.dir, "chrome-for-testing");
    for (const name of await readdir(root).catch(() => [] as string[]))
      if (name !== this.pin.version) await rm(join(root, name), { recursive: true, force: true });
  }
}

function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/\.$/, "");
}
