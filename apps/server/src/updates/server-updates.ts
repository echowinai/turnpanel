import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ApiError, type settingsTools } from "@turnpanel/api";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import {
  assetKey,
  type Channel,
  channelOfVersion,
  compareVersions,
  fetchManifest,
  readStatus,
  requestFile,
  updateDir,
  writeStatus,
} from "./apply.js";
import type { CombinedUpdate } from "./combined-update.js";

type View = settingsTools.ServerUpdateView;
const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
export interface ServerUpdatesDeps {
  config: ServerConfig;
  dataDir: string;
  version: string;
  /** Tells the organization's admins (policy `notify`, distribution.md §4.2). */
  notifyAdmins?(title: string, body: string): void;
  log?(line: string): void;
  fetchImpl?: typeof fetch;
  /** Starts the per-user installer apart from the server, so it outlives the restart it causes; replaced in tests. */
  startUserInstaller?(args: string[]): void;
  now?: () => Date;
  arch?: string;
  platform?: NodeJS.Platform;
}

/**
 * This server's own updates (distribution.md §4.2): the newest version on its release channel, checked by hand and
 * daily, and putting it in place from the browser on a Linux install. On a system install the server only asks;
 * turnpanel-update.service, as root, downloads, checks and installs. On a per-user install it runs the same steps
 * itself. The organization's update policy decides whether admins are told and whether it is applied on its own.
 */
export class ServerUpdates {
  combined?: CombinedUpdate;
  requesting = false;
  private found: {
    version: string;
    notes: string | null;
    publishedAt: string | null;
  } | null = null;
  private checkedAt: string | null = null;
  private checkError: string | null = null;
  private notified: string | null = null;
  private timers: NodeJS.Timeout[] = [];
  constructor(private readonly deps: ServerUpdatesDeps) {}

  /** The daily check (and, under the `window` policy, the hourly look for the maintenance window). */
  start(): void {
    if (this.deps.config.values.variant === "personal") return;
    const tick = () => void this.background();
    const first = setTimeout(tick, 60_000);
    const daily = setInterval(tick, DAY);
    const hourly = setInterval(() => void this.applyInWindow(), HOUR);
    for (const t of [first, daily, hourly]) t.unref();
    const resume = () =>
      void this.combined
        ?.resume()
        .catch((err: unknown) =>
          this.deps.log?.(`Combined update could not continue: ${(err as Error).message}`),
        );
    const combined = setInterval(resume, 2_000);
    combined.unref();
    resume();
    this.timers.push(first, daily, hourly, combined);
  }
  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
  private get channel(): Channel {
    return this.deps.config.values.releaseChannel ?? channelOfVersion(this.deps.version);
  }
  private how(): Pick<View, "how" | "howTo"> {
    const c = this.deps.config;
    if (c.values.variant === "personal")
      return {
        how: "desktop",
        howTo: "Update TurnPanel Personal from Settings > Updates in the desktop app on this computer.",
      };
    if (c.install === "sysext")
      return {
        how: "manual",
        howTo:
          "This server's programs are a system extension, so it can't update itself. Whoever runs this computer updates it (on TurnPanel Cloud, TurnPanel does).",
      };
    if (c.install)
      return {
        how: "server",
        howTo: null,
      };
    if (c.inDocker)
      return {
        how: "docker",
        howTo:
          "This server runs in Docker. Pull the new image (docker compose pull, then docker compose up -d) to update it.",
      };
    return {
      how: "manual",
      howTo:
        "This server wasn't installed with install.sh, so it can't update itself. Install the new version the way you installed this one.",
    };
  }
  private checks(): View["checks"] {
    if (this.deps.config.values.variant === "personal") return "switched_off";
    const e = endpoint("serverUpdates", this.deps.config);
    return "url" in e
      ? "on"
      : e.off === "air_gap"
        ? "air_gap"
        : e.off === "switched_off"
          ? "switched_off"
          : "not_configured";
  }
  async status(): Promise<View> {
    const progress = await readStatus(this.deps.dataDir);
    return {
      combined: (await this.combined?.status()) ?? null,
      current: this.deps.version,
      channel: this.channel,
      checks: this.checks(),
      available: this.found && compareVersions(this.found.version, this.deps.version) > 0 ? this.found : null,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      ...this.how(),
      // A "done" left from an update that is now running isn't news; one for another version is.
      progress:
        progress && !(progress.state === "done" && progress.version === this.deps.version) ? progress : null,
    };
  }
  async check(): Promise<View> {
    if (this.deps.config.values.variant === "personal")
      throw new ApiError(
        "conflict",
        "Check for Personal updates from Settings > Updates in the desktop app on this computer.",
      );
    const where = endpoint("serverUpdates", this.deps.config);
    if (!("url" in where)) {
      throw new ApiError(
        "conflict",
        where.off === "air_gap"
          ? "Air-gapped mode makes no outside calls, so it can't check for updates. Install updates from a file."
          : where.off === "switched_off"
            ? "Update checks are switched off. Turn them on above to check."
            : "This build has no release channel to check (a build from source). Update it the way you built it.",
      );
    }
    try {
      const m = await fetchManifest(where.url, this.channel, this.deps.fetchImpl);
      // A version with no build for this CPU isn't offered.
      const ours = (() => {
        try {
          return Boolean(m.assets[assetKey(this.deps.arch, this.deps.platform)]);
        } catch {
          return false;
        }
      })();
      this.found =
        ours || this.how().how !== "server"
          ? {
              version: m.version,
              notes: m.notes ?? null,
              publishedAt: m.pub_date ?? null,
            }
          : null;
      this.checkError = null;
    } catch (err) {
      this.checkError = err instanceof Error ? err.message : String(err);
    }
    this.checkedAt = (this.deps.now ?? (() => new Date()))().toISOString();
    return this.status();
  }

  /** Starts putting `version` in place. The server restarts on the new version once it is installed. */
  async update(version: string, fromCombined = false): Promise<View> {
    if (this.requesting || (!fromCombined && this.combined?.isBusy()))
      throw new ApiError("conflict", "An update is already being installed. Wait for it to finish.");
    this.requesting = true;
    try {
      return await this.requestUpdate(version, fromCombined);
    } finally {
      this.requesting = false;
    }
  }

  private async requestUpdate(version: string, fromCombined: boolean): Promise<View> {
    const combined = await this.combined?.status();
    if (!fromCombined && combined && combined.state !== "done" && combined.state !== "failed")
      throw new ApiError("conflict", "A combined update is already running. Read server.updateStatus.");
    const { how, howTo } = this.how();
    if (how !== "server") throw new ApiError("conflict", howTo ?? "This server can't update itself.");
    const where = endpoint("serverUpdates", this.deps.config);
    if (!("url" in where))
      throw new ApiError("conflict", "This server makes no update checks, so it can't update itself.");
    const offered = (await this.status()).available;
    if (!offered || offered.version !== version)
      throw new ApiError("conflict", `${version} isn't the version on offer. Check for updates again.`);
    const running = (await readStatus(this.deps.dataDir))?.state;
    if (running === "requested" || running === "downloading" || running === "installing")
      throw new ApiError("conflict", "An update is already being installed. Wait for it to finish.");
    const at = (this.deps.now ?? (() => new Date()))().toISOString();
    await writeStatus(this.deps.dataDir, {
      state: "requested",
      version,
      message: null,
      at,
    });
    if (this.deps.config.install === "system") {
      // turnpanel-update.path starts the root helper when this file appears; it takes only the channel and version.
      const dir = updateDir(this.deps.dataDir);
      await mkdir(dir, {
        recursive: true,
        mode: 0o700,
      });
      const temp = `${requestFile(this.deps.dataDir)}.${randomBytes(4).toString("hex")}`;
      await writeFile(
        temp,
        JSON.stringify({
          channel: this.channel,
          version,
        }),
        {
          flag: "wx",
          mode: 0o600,
        },
      );
      await rename(temp, requestFile(this.deps.dataDir));
    } else {
      const start = this.deps.startUserInstaller ?? startDetached;
      start([
        "--user",
        "--data",
        this.deps.dataDir,
        "--channel",
        this.channel,
        "--version",
        version,
        "--base",
        where.url,
        "--current",
        this.deps.version,
      ]);
    }
    this.deps.log?.(`Updating the server to ${version} (asked from Settings > Updates).`);
    return this.status();
  }
  private async background(): Promise<void> {
    if (this.checks() !== "on") return;
    const view = await this.check().catch(() => null);
    const offered = view?.available;
    if (!offered || this.notified === offered.version) return;
    const policy = this.deps.config.values.updatePolicy ?? "notify";
    if (policy === "notify" || (policy === "window" && this.how().how !== "server")) {
      this.notified = offered.version;
      this.deps.notifyAdmins?.(
        `TurnPanel ${offered.version} is out`,
        this.how().how === "server"
          ? `This server runs ${this.deps.version}. Update it from Settings > Updates.`
          : `This server runs ${this.deps.version}. ${this.how().howTo ?? ""}`.trim(),
      );
    }
    await this.applyInWindow();
  }

  /** Under the `window` policy, installs what is on offer once the maintenance window opens. */
  private async applyInWindow(): Promise<void> {
    const v = this.deps.config.values;
    if ((v.updatePolicy ?? "notify") !== "window" || this.how().how !== "server") return;
    const offered = (await this.status()).available;
    if (!offered) return;
    const hour = (this.deps.now ?? (() => new Date()))().getHours();
    const start = v.updateWindowStart ?? 3;
    const hours = v.updateWindowHours ?? 2;
    const inWindow = (hour - start + 24) % 24 < hours;
    if (!inWindow) return;
    await this.update(offered.version).catch((err: unknown) =>
      this.deps.log?.(`The update in the maintenance window didn't start: ${(err as Error).message}`),
    );
  }
}

/** The per-user installer, in a process of its own that the service's restart doesn't end (KillMode=process). */
function startDetached(args: string[]): void {
  const script = fileURLToPath(new URL("./apply-main.js", import.meta.url));
  const child = spawn(process.execPath, [script, ...args], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}
