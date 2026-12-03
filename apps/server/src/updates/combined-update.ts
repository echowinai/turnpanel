import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, settingsTools } from "@turnpanel/api";
import { compareVersions, type ServerManifest, type UpdateStatus, updateDir } from "./apply.js";

type Run = settingsTools.CombinedUpdateRun;
export interface CombinedUpdateDeps {
  dataDir: string;
  version: string;
  imagePin: string | undefined;
  manifest(): Promise<ServerManifest>;
  install(version: string): Promise<unknown>;
  installerStatus(): Promise<UpdateStatus | null>;
  /** Must reject remote, host, archived or unavailable spaces before any installation starts. */
  inspect(spaceId: string): { imageVersion: string; running: boolean };
  download(version: string): Promise<void>;
  apply(spaceId: string, version: string): Promise<void>;
  log?(message: string): void;
}

export async function readCombinedUpdate(dataDir: string): Promise<Run | null> {
  try {
    return settingsTools.combinedUpdateRun.parse(
      JSON.parse(await readFile(join(updateDir(dataDir), "combined.json"), "utf8")),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      "The combined update record cannot be read. Restore update/combined.json before retrying.",
    );
  }
}

/** Only the unfinished server installation gates ordinary image recovery on the rest of the node. */
export function blocksAutomaticImageDownloads(run: Run | null): boolean {
  return Boolean(run && (run.state === "server" || run.failedStep === "server"));
}

/** One durable continuation of the existing installer, downloader and space image lifecycle. */
export class CombinedUpdate {
  private busy = false;
  private readonly file: string;
  constructor(private readonly d: CombinedUpdateDeps) {
    this.file = join(updateDir(d.dataDir), "combined.json");
  }

  status(): Promise<Run | null> {
    return readCombinedUpdate(this.d.dataDir);
  }

  private async save(run: Run): Promise<void> {
    run.at = new Date().toISOString();
    await mkdir(updateDir(this.d.dataDir), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomBytes(6).toString("hex")}`;
    await writeFile(temp, `${JSON.stringify(run)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temp, this.file);
    this.d.log?.(
      `Combined update ${run.id}: ${run.state}, server ${run.version}, image ${run.imageVersion}, space ${run.spaceId}${run.message ? `: ${run.message}` : ""}`,
    );
  }

  isBusy(): boolean {
    return this.busy;
  }

  async start(spaceId: string): Promise<Run> {
    if (this.busy) throw new ApiError("conflict", "A combined update is already running.");
    this.busy = true;
    let run: Run | undefined;
    try {
      const prior = await this.status();
      if (prior && prior.state !== "done" && prior.state !== "failed")
        throw new ApiError("conflict", "A combined update is already running. Read server.updateStatus.");
      const installer = await this.d.installerStatus();
      if (installer && ["requested", "downloading", "installing"].includes(installer.state))
        throw new ApiError("conflict", "A server update is already being installed. Wait for it to finish.");
      const space = this.d.inspect(spaceId);
      const manifest = await this.d.manifest();
      if (!manifest.baseImage || !/^base-\d{4}\.\d+\.\d+$/.test(manifest.baseImage))
        throw new ApiError(
          "conflict",
          "The server release has no valid base image pin. Publish a release with baseImage first.",
        );
      if (compareVersions(manifest.version, this.d.version) < 0)
        throw new ApiError(
          "conflict",
          "The release channel is older than this server. Select its channel before updating.",
        );
      const install = manifest.version !== this.d.version;
      run = {
        id: randomBytes(12).toString("hex"),
        spaceId,
        version: manifest.version,
        imageVersion: manifest.baseImage,
        previousImage: space.imageVersion,
        state: install ? "server" : "image",
        message: null,
        at: new Date().toISOString(),
      };
      await this.save(run);
      if (install) await this.d.install(run.version);
      return run;
    } catch (err) {
      if (run) {
        run.failedStep = run.state === "failed" || run.state === "done" ? undefined : run.state;
        run.state = "failed";
        run.message = (err as Error).message;
        await this.save(run);
      }
      throw err;
    } finally {
      this.busy = false;
    }
  }

  /** Called on startup and periodically, so the initiating browser need not stay open. */
  async resume(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    let run: Run | null = null;
    try {
      run = await this.status();
      if (!run || run.state === "done" || run.state === "failed") return;
      if (run.state === "server") {
        const status = await this.d.installerStatus();
        if (status?.version === run.version && status.state === "failed")
          throw new Error(`Server update failed: ${status.message}`);
        // install.sh restarts the service before the helper writes its final status.
        if (this.d.version !== run.version || status?.version !== run.version || status.state !== "done") {
          if (Date.now() - Date.parse(run.at) > 60 * 60_000)
            throw new Error(
              "The matching server did not finish installing within an hour. Check the service and installer logs, then retry.",
            );
          return;
        }
        run.state = "image";
        await this.save(run);
      }
      if (this.d.version !== run.version || this.d.imagePin !== run.imageVersion)
        throw new Error(
          "The running server and embedded base image pin do not match this update. No image was applied. Install the matching release and retry.",
        );
      this.d.inspect(run.spaceId);
      if (run.state === "image") {
        await this.d.download(run.imageVersion);
        run.state = "applying";
        await this.save(run);
      }
      try {
        await this.d.apply(run.spaceId, run.imageVersion);
        const space = this.d.inspect(run.spaceId);
        if (space.imageVersion !== run.imageVersion || !space.running)
          throw new Error("The space did not confirm a running guest on the selected image.");
      } catch (err) {
        // The manager normally rolls back a failed boot. This also covers failed confirmation and restart recovery.
        try {
          await this.d.apply(run.spaceId, run.previousImage);
          const back = this.d.inspect(run.spaceId);
          if (back.imageVersion !== run.previousImage || !back.running)
            throw new Error("Previous image not running.");
        } catch (rollback) {
          throw new Error(
            `Space apply failed: ${(err as Error).message} Rollback needs attention: ${(rollback as Error).message}`,
          );
        }
        throw new Error(`Space apply failed; restored ${run.previousImage}: ${(err as Error).message}`);
      }
      run.state = "done";
      run.message = `Confirmed server ${run.version} and running space image ${run.imageVersion}.`;
      await this.save(run);
    } catch (err) {
      if (run) {
        run.failedStep = run.state === "failed" || run.state === "done" ? undefined : run.state;
        run.state = "failed";
        run.message = (err as Error).message;
        await this.save(run);
      } else this.d.log?.((err as Error).message);
    } finally {
      this.busy = false;
    }
  }
}
