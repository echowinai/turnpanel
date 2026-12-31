import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ApiError, isId, runsOnHost, type SpaceSandbox, type SpaceVmStatus } from "@turnpanel/api";
import type { ProcessLauncher } from "../harnesses/types.js";
import { withHostCpuCount } from "../machine/vitals.js";
import type { AuditRecorder } from "../registry/registry.js";
import {
  type GuestStatus,
  NO_BASE_IMAGE,
  type RestartReason,
  type SpaceRuntime,
  type SpaceSpec,
  type Unsubscribe,
} from "../runtime/types.js";
import { assertUnmounted } from "../runtime/unmounted.js";
import type { Hub } from "../stream/hub.js";
import { mkdirShared } from "./shared-files.js";
import type { SpaceContexts } from "./space-contexts.js";
import type { SpaceRecord, SpaceStore } from "./space-store.js";
import type { SpaceLifecycle } from "./tools.js";

export interface SpaceManagerDeps {
  hostCores?: number;
  dataDir: string;
  store: SpaceStore;
  contexts: () => SpaceContexts;
  hub: Hub;
  audit: AuditRecorder;
  localNodeId: string;
  /** Undefined when this node can't run VMs; it then holds only its Super Space. */
  runtime: SpaceRuntime | undefined;
  /** The base image version regular spaces boot (base-image.md), or null when this node has none yet. */
  imageVersion(): string | null;
  /** Processes in Computer and local spaces run on the host. */
  hostLauncher: ProcessLauncher;
  /** False when the deployment closes the host (`host_access`): nothing is started in Computer or a local space. */
  hostAccess?(): boolean;
  /** Processes in a VM run through its guest agent. */
  guestLauncher(spaceId: string): ProcessLauncher;
  /**
   * Work around `runtime.ensure`: the egress proxy's port must exist before the VM boots, and the internal
   * listener can be served once the runtime has chosen its port.
   */
  hooks?: {
    beforeEnsure?(space: SpaceRecord): Promise<void>;
    afterEnsure?(space: SpaceRecord): Promise<void>;
    /** The VM is running and its process launcher is available. Also called after reconnecting or restarting. */
    afterRunning?(space: SpaceRecord): Promise<void>;
  };
  /** Told when a space couldn't start at node start, so the failure reaches the node log. */
  log?(space: SpaceRecord, error: Error): void;
  /** The host folders shared into a space, mounted at boot (space-runtime.md section 5). */
  folders?(spaceId: string): SpaceSpec["folders"];
  /** Newest base image on this node, when it has one: the version a new space or an update uses. */
  latestImage?(): Promise<string | null>;
  /** Whether this node has a base image version on its disk; a space that records one it lacks waits for it. */
  hasImage?(version: string): boolean;
  /**
   * Told when a space waits for a base image, so the download starts now rather than at the next retry
   * (base-image.md section 5).
   */
  needImage?(): void;
  /** Close sessions before stopping the sandbox. Each failed step can be reported and retried. */
  beforeDelete?(spaceId: string): Promise<string[]>;
  cleanupLog?(message: string, error?: unknown): void;
  /** The host folder holding all of a space's data (`<data>/spaces/<id>`). */
  dataDirOf?(space: SpaceRecord): string;
  /** How many VMs start at once when the node starts (space-runtime.md §3). */
  startConcurrency?: number;
  movingFromHere?(id: string): boolean;
}

/**
 * The host side of every space on this node: starts VMs, stops them for
 * archive and restarts, interrupts running turns first, and reports status
 * on `space:<id>:runtime`. Computer and local spaces have no VM: they run on the host whenever their node is up.
 */
export class SpaceManager implements SpaceLifecycle {
  private readonly runningSince = new Map<string, number>();
  private readonly guestSubscriptions = new Map<string, Unsubscribe>();
  private readonly runtimeSubscriptions: Unsubscribe[] = [];
  /** Spaces `startAll` couldn't start (no base image yet, say), tried again by `retryFailedStarts`. */
  private readonly failedStarts = new Set<string>();
  /** Spaces that start by themselves once the base image they boot is downloaded (base-image.md section 5). */
  private readonly waitingImage = new Set<string>();
  private readonly lifecycleWork = new Map<string, Promise<unknown>>();
  private readonly deleting = new Map<string, Promise<string[]>>();

  constructor(private readonly deps: SpaceManagerDeps) {
    const offStatus = deps.runtime?.on("status", (e) => {
      if (e.status === "running" && !this.runningSince.has(e.spaceId))
        this.runningSince.set(e.spaceId, Date.now());
      else if (e.status !== "running") this.runningSince.delete(e.spaceId);
      deps.hub.publish(`space:${e.spaceId}:runtime`, { status: e.status });
      if (e.status === "running" && !this.guestSubscriptions.has(e.spaceId)) {
        const space = deps.store.get(e.spaceId);
        if (space) void deps.hooks?.afterRunning?.(space).catch((error: Error) => deps.log?.(space, error));
        const off = deps.runtime?.agent(e.spaceId).onEvent((event) => {
          if (event.event === "system.metrics") {
            const reading = event.data as GuestStatus;
            // A container's /data is a folder on the host's disk, whose size says nothing about the space: its use
            // is what the runtime measured, against its quota (space-runtime.md section 9.3).
            const space = deps.store.get(e.spaceId);
            const container = space?.sandbox === "container";
            deps.hub.publish(`space:${e.spaceId}:runtime`, {
              status: "running",
              metrics: {
                ...(reading.specs ? { specs: withHostCpuCount(reading.specs, deps.hostCores) } : {}),
                cpuCores: reading.cpu.cores,
                ...(reading.workDisk ? { workDisk: reading.workDisk } : {}),
                cpuPercent: reading.cpu.percent,
                memoryUsedMiB: reading.memory.used / 2 ** 20,
                memoryTotalMiB: reading.memory.total / 2 ** 20,
                diskUsedGiB: container
                  ? (deps.runtime?.metrics(e.spaceId).diskBytes ?? 0) / 2 ** 30
                  : reading.disk.used / 2 ** 30,
                diskTotalGiB: container && space ? space.resources.diskGiB : reading.disk.total / 2 ** 30,
                ...(typeof reading.oomKills === "number" ? { oomKills: reading.oomKills } : {}),
              },
            });
          } else if (event.event === "ports.changed") {
            const { ports } = event.data as { ports: { port: number; processName?: string }[] | null };
            deps.hub.publish(`space:${e.spaceId}:runtime`, { status: "running", ports: ports ?? [] });
          }
        });
        if (off) this.guestSubscriptions.set(e.spaceId, off);
      } else if (e.status !== "running") {
        this.guestSubscriptions.get(e.spaceId)?.();
        this.guestSubscriptions.delete(e.spaceId);
      }
    });
    if (offStatus) this.runtimeSubscriptions.push(offStatus);
    const offCrash = deps.runtime?.on("crash", (e) => {
      const space = deps.store.get(e.spaceId);
      deps.audit.record({
        actor: { type: "system", id: "system" },
        action: "space.restarted",
        outcome: e.willRestart ? "success" : "failure",
        reason: "crash",
        target: { type: "space", id: e.spaceId, name: space?.name },
        context: { space: e.spaceId },
        details: { crashesInWindow: e.crashesInWindow },
      });
    });
    if (offCrash) this.runtimeSubscriptions.push(offCrash);
  }

  /** Release runtime listeners when the server stops, including VMs that stay alive across restarts. */
  close(): void {
    for (const off of this.guestSubscriptions.values()) off();
    this.guestSubscriptions.clear();
    for (const off of this.runtimeSubscriptions) off();
    this.runtimeSubscriptions.length = 0;
  }

  status(spaceId: string): SpaceVmStatus {
    const space = this.deps.store.get(spaceId);
    if (!space) return "unavailable";
    if (space.archivedAt) return "stopped";
    if (runsOnHost(space)) return space.homeNodeId === this.deps.localNodeId ? "running" : "unavailable";
    if (space.homeNodeId !== this.deps.localNodeId || !this.deps.runtime) return "unavailable";
    return this.deps.runtime.status(spaceId);
  }

  /** Seconds the VM has been up, or null when it isn't running. */
  uptimeSeconds(spaceId: string): number | null {
    if (this.status(spaceId) !== "running") return null;
    const since = this.runningSince.get(spaceId) ?? Date.now();
    if (!this.runningSince.has(spaceId)) this.runningSince.set(spaceId, since);
    return Math.max(0, Math.round((Date.now() - since) / 1000));
  }

  async latestImageVersion(): Promise<string | null> {
    return (await this.deps.latestImage?.()) ?? null;
  }

  launcher(spaceId: string): ProcessLauncher {
    const space = this.deps.store.require(spaceId);
    if (runsOnHost(space)) {
      if (this.deps.hostAccess?.() === false)
        throw new ApiError(
          "forbidden",
          "This computer runs every space in a sandbox, so nothing runs on it directly.",
        );
      return this.deps.hostLauncher;
    }
    if (!this.deps.runtime) {
      throw new ApiError("space_offline", "This node can't run space VMs, so this space can't run here.");
    }
    const status = this.deps.runtime.status(spaceId);
    if (status === "restarting")
      throw new ApiError("vm_restarting", "The space is restarting. Try again in a moment.");
    if (status !== "running")
      throw new ApiError(
        "space_offline",
        `The space's VM is ${status}. It starts on its own; try again shortly.`,
      );
    return this.deps.guestLauncher(spaceId);
  }

  /**
   * Starts a space. One that would boot a base image this node doesn't have yet (a new computer whose first download
   * is still running, or a space moved here from another) doesn't fail: it waits, the download starts if it isn't
   * running, and the space starts once the image is here (retryFailedStarts). Found on a new TurnPanel Cloud computer
   * 2026-11-12, and again 2026-11-17 for Resume, which told the person to download the image by hand.
   * `waitForBaseImage: false` makes the missing image an error instead.
   */
  async bringUp(space: SpaceRecord, opts: { waitForBaseImage?: boolean } = {}): Promise<void> {
    return this.serializeLifecycle(space.id, () => this.bringUpQueued(space, opts));
  }

  private async bringUpQueued(space: SpaceRecord, opts: { waitForBaseImage?: boolean }): Promise<void> {
    if (space.homeNodeId !== this.deps.localNodeId || !this.deps.store.get(space.id)) return;
    if (this.deps.movingFromHere?.(space.id))
      throw new ApiError("conflict", "Wait for the space to finish moving before starting it.");
    if (opts.waitForBaseImage === false) return this.bringUpNow(space);
    try {
      await this.bringUpNow(space);
      this.waitingImage.delete(space.id);
    } catch (e) {
      // A runtime that boots no image never gets here, as it doesn't fail.
      if (!this.lacksBaseImage(space)) throw e;
      this.failedStarts.add(space.id);
      this.waitingImage.add(space.id);
      this.deps.log?.(space, e as Error);
      this.deps.needImage?.();
    }
  }

  /** Whether a space is waiting for its base image to download before it starts by itself. */
  waitingForImage(spaceId: string): boolean {
    return this.waitingImage.has(spaceId);
  }

  private async bringUpNow(space: SpaceRecord): Promise<void> {
    // A local or Director space has no VM: its /space and /work are folders of its own on the host, there from the start.
    if (space.kind === "local" || space.kind === "director") {
      for (const sub of ["folder", "work"]) {
        mkdirShared(join(this.dirOf(space), sub), this.dirOf(space));
      }
      return;
    }
    if (runsOnHost(space)) return;
    const runtime = this.requireRuntime();
    await this.ensure(runtime, space);
    await runtime.start(space.id);
  }

  /** Whether a space would boot an image this node doesn't have yet (ensure's NO_BASE_IMAGE). */
  private lacksBaseImage(space: SpaceRecord): boolean {
    if (space.kind !== "regular") return false;
    const recorded = space.imageVersion === NO_BASE_IMAGE ? null : space.imageVersion;
    if (recorded === null) return this.deps.imageVersion() === null;
    // A space restored or moved here records the image it was made on, which this node may not have yet.
    return this.deps.hasImage ? !this.deps.hasImage(recorded) : false;
  }

  private async ensure(runtime: SpaceRuntime, space: SpaceRecord): Promise<void> {
    await this.deps.hooks?.beforeEnsure?.(space);
    // Older servers recorded NO_BASE_IMAGE when the node had no image yet; it names no image, so it counts as none.
    const recorded = space.imageVersion === NO_BASE_IMAGE ? null : space.imageVersion;
    const current = this.deps.imageVersion();
    // A space records the version it runs, so a later image update knows what it came from (base-image.md section 5).
    // Only a real image is recorded: with none on the node yet, the VM runtime refuses the start and says how to get one.
    if (recorded === null && current !== null && space.kind === "regular")
      this.deps.store.setImageVersion(space.id, current);
    const imageVersion = recorded ?? current ?? NO_BASE_IMAGE;
    await runtime.ensure({
      spaceId: space.id,
      vcpus: space.resources.vcpus,
      memoryMiB: space.resources.memoryMiB,
      // Only a container can go uncapped; a VM is always given its size.
      ...(space.sandbox === "container" && space.resources.capped === false ? { capped: false } : {}),
      diskGiB: space.resources.diskGiB,
      imageVersion,
      folders: this.deps.folders?.(space.id) ?? [],
      network: space.networkPolicy,
      // On by default where the node can give it (space-runtime.md section 4); an explicit choice wins.
      // A container has no GPU (space-runtime.md section 9.1).
      gpu: space.sandbox === "container" ? false : (space.resources.gpu ?? runtime.capabilities().gpu),
      folder: join(this.deps.dataDir, "spaces", space.id, "folder"),
      sandbox: space.sandbox,
    });
    await this.deps.hooks?.afterEnsure?.(space);
  }

  takeDown(space: SpaceRecord, _reason: "archive" | "remove" | "stop"): Promise<void> {
    return this.serializeLifecycle(space.id, async () => {
      if (space.kind === "super" || !this.deps.store.get(space.id)) return;
      this.failedStarts.delete(space.id);
      this.waitingImage.delete(space.id);
      const contexts = this.deps.contexts();
      if (contexts.openIds().includes(space.id)) await contexts.get(space.id).jobs.interruptAll();
      if (space.kind === "regular" && space.homeNodeId === this.deps.localNodeId)
        await this.deps.runtime?.stop(space.id, { graceSeconds: 30, sandbox: space.sandbox });
    });
  }

  restart(space: SpaceRecord, reason: "resources" | "admin" | "folders" | "image_update"): Promise<void> {
    return this.serializeLifecycle(space.id, () => this.restartQueued(space, reason));
  }

  private async restartQueued(
    space: SpaceRecord,
    reason: "resources" | "admin" | "folders" | "image_update",
  ): Promise<void> {
    if (runsOnHost(space) || !this.deps.store.get(space.id)) return;
    // A resize or folder change is saved for the next start when the space is stopped.
    if (reason !== "admin" && (this.deps.runtime?.status(space.id) ?? "stopped") === "stopped") return;
    const runtime = this.requireRuntime();
    await this.deps.contexts().get(space.id).jobs.interruptAll();
    const runtimeReason: RestartReason = reason === "admin" ? "requested" : reason;
    // Resources apply at boot (libkrun sets CPU and memory then), so ensure the new spec first.
    await this.ensure(runtime, space);
    await runtime.restart(space.id, runtimeReason);
    this.deps.audit.record({
      actor: { type: "system", id: "system" },
      action: "space.restarted",
      outcome: "success",
      reason: runtimeReason,
      target: { type: "space", id: space.id, name: space.name },
      context: { space: space.id },
    });
  }

  /**
   * Moves a space to another base image (base-image.md section 5): the VM restarts on the new base with an empty
   * system layer. When the restart fails the space goes back to the image it had.
   */
  updateImage(space: SpaceRecord, version: string) {
    return this.serializeLifecycle(space.id, () => this.updateImageQueued(space, version));
  }

  private async updateImageQueued(
    space: SpaceRecord,
    version: string,
  ): Promise<{ imageVersion: string; previous: string | null; rolledBack: boolean }> {
    if (runsOnHost(space))
      throw new ApiError("conflict", "This space runs on the host, so it has no VM and no base image.");
    const previous = space.imageVersion;
    if (previous === version) return { imageVersion: version, previous, rolledBack: false };
    const moved = this.deps.store.setImageVersion(space.id, version);
    try {
      if (this.deps.runtime?.status(space.id) === "running") await this.restartQueued(moved, "image_update");
      else if (this.deps.runtime) await this.ensure(this.deps.runtime, moved);
    } catch (err) {
      const back = this.deps.store.setImageVersion(space.id, previous);
      if (this.deps.runtime) {
        await this.ensure(this.deps.runtime, back).catch(() => {});
        if (this.deps.runtime.status(space.id) !== "running")
          await this.deps.runtime.start(space.id).catch(() => {});
      }
      this.deps.audit.record({
        actor: { type: "system", id: "system" },
        action: "image.updated",
        outcome: "failure",
        reason: (err as Error).message,
        target: { type: "space", id: space.id, name: space.name },
        context: { space: space.id },
        details: { from: previous, to: version, rolledBack: true },
      });
      return { imageVersion: previous ?? version, previous, rolledBack: true };
    }
    this.deps.audit.record({
      actor: { type: "system", id: "system" },
      action: "image.updated",
      outcome: "success",
      target: { type: "space", id: space.id, name: space.name },
      context: { space: space.id },
      details: { from: previous, to: version },
    });
    return { imageVersion: version, previous, rolledBack: false };
  }

  private serializeLifecycle<T>(spaceId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.lifecycleWork.get(spaceId) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.lifecycleWork.set(spaceId, run);
    const forget = () => {
      if (this.lifecycleWork.get(spaceId) === run) this.lifecycleWork.delete(spaceId);
    };
    void run.then(forget, forget);
    return run;
  }

  /** Keeps the directory entry until sandbox teardown and data removal succeed. */
  destroy(space: SpaceRecord): Promise<string[]> {
    const existing = this.deleting.get(space.id);
    if (existing) return existing;
    const run = this.serializeLifecycle(space.id, () => this.destroyQueued(space));
    this.deleting.set(space.id, run);
    const forget = () => this.deleting.delete(space.id);
    void run.then(forget, forget);
    return run;
  }

  /** Replay an unpublished copy from empty storage. Keep the directory record,
   * including its id, so a failed cleanup cannot orphan a second target. */
  cleanupStaging(space: SpaceRecord, reset: boolean): Promise<void> {
    return this.serializeLifecycle(space.id, async () => {
      const current = this.deps.store.get(space.id);
      const dir = this.dirOf(space);
      if (
        !current ||
        !isId("space", space.id) ||
        (current.kind !== "regular" && current.kind !== "local") ||
        current.archivedAt ||
        current.createdBy !== space.createdBy ||
        resolve(dir) !== resolve(this.deps.dataDir, "spaces", space.id)
      )
        throw new ApiError("conflict", "This is not a staging directory.");
      for (const path of [join(this.deps.dataDir, "spaces"), dir]) {
        const st = await lstat(path).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
          return undefined;
        });
        if (st && !st.isDirectory()) throw new ApiError("conflict", "A staging path was replaced.");
      }
      await assertUnmounted(dir);
      await this.destroyQueued(current, reset ? "reset" : "cancel");
      if (reset) await this.bringUpNow(current);
    });
  }

  private async destroyQueued(space: SpaceRecord, staging?: "reset" | "cancel"): Promise<string[]> {
    if (space.kind === "super") throw new ApiError("conflict", "Computer can't be deleted.");
    if (!this.deps.store.get(space.id)) return [];
    if (space.homeNodeId !== this.deps.localNodeId)
      throw new ApiError("conflict", "Delete the space from the node where it lives.");
    this.failedStarts.delete(space.id);
    this.waitingImage.delete(space.id);
    const contexts = this.deps.contexts();
    const warnings: string[] = [];
    await this.cleanupStep(warnings, "running jobs", async () => {
      if (contexts.openIds().includes(space.id)) await contexts.get(space.id).jobs.interruptAll();
    });
    warnings.push(...(await this.closeSpaceSessions(space.id)));
    const sandbox = space.kind === "regular" ? space.sandbox : undefined;
    const dir = this.dirOf(space);
    const runtime = this.deps.runtime;
    if (staging && (warnings.length || (sandbox && !runtime)))
      throw new ApiError("conflict", warnings.join(" ") || "The staging sandbox cannot be stopped.");
    let step = "stop the space's sandbox";
    try {
      if (sandbox && runtime)
        await runtime.destroy(space.id, { keepData: runtime.removeData !== undefined, sandbox });
      if (staging && sandbox && runtime?.status(space.id) !== "stopped")
        throw new Error("The staging sandbox is still running.");
      step = "remove the space's data";
      await contexts.release(space.id);
      if (staging) await assertUnmounted(dir);
      if (sandbox) await runtime?.removeData?.(space.id, sandbox, "space");
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      const path = (error as NodeJS.ErrnoException | null)?.path ?? dir;
      this.deps.cleanupLog?.(`Couldn't ${step} at ${path}`, error);
      throw new ApiError(
        "conflict",
        `Couldn't ${step} at ${path}. ${cleanupReason(error)} The space is still listed.`,
        { warnings },
      );
    }
    if (staging !== "reset") this.deps.store.remove(space.id);
    return warnings;
  }

  private async cleanupStep(warnings: string[], resource: string, action: () => Promise<unknown>) {
    try {
      await action();
    } catch (error) {
      const message = `Couldn't clean up ${resource}. ${cleanupReason(error)}`;
      this.deps.cleanupLog?.(message, error);
      warnings.push(message);
    }
  }

  private async closeSpaceSessions(spaceId: string): Promise<string[]> {
    const warnings: string[] = [];
    await this.cleanupStep(warnings, "space sessions", async () => {
      warnings.push(...((await this.deps.beforeDelete?.(spaceId)) ?? []));
    });
    return warnings;
  }

  private async removeSandbox(spaceId: string, sandbox: SpaceSandbox | undefined, dir: string) {
    const warnings: string[] = [];
    if (!sandbox) return warnings;
    const runtime = this.deps.runtime;
    if (!runtime) return warnings;
    const resource = sandbox === "container" ? "the space's container" : "the space's VM";
    await this.cleanupStep(warnings, `${resource} (${dir})`, async () => {
      await runtime.destroy(spaceId, { keepData: runtime.removeData !== undefined, sandbox });
    });
    return warnings;
  }

  retryCleanup(spaceId: string, sandbox?: SpaceSandbox): Promise<string[]> {
    return this.serializeLifecycle(spaceId, async () => {
      if (this.deps.store.get(spaceId)) {
        throw new ApiError("conflict", "This space still exists. Delete it before retrying clean-up.");
      }
      const dir = join(this.deps.dataDir, "spaces", spaceId);
      const warnings = await this.closeSpaceSessions(spaceId);
      const runtimeWarnings = await this.removeSandbox(spaceId, sandbox, dir);
      warnings.push(...runtimeWarnings);
      if (sandbox && !runtimeWarnings.length) {
        await this.cleanupStep(warnings, `leftover disks in ${dir}`, async () => {
          await this.deps.runtime?.removeData?.(spaceId, sandbox);
        });
      }
      if (!warnings.length) {
        await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
        });
      }
      return warnings;
    });
  }

  /** After loading the directory, remove only runtime-owned artifacts of spaces absent from it. */
  async sweepOrphans(): Promise<void> {
    const spaces = join(this.deps.dataDir, "spaces");
    for (const entry of await directoryEntries(spaces)) {
      const id = entry.name;
      if (!entry.isDirectory() || !isId("space", id) || this.deps.store.get(id)) continue;
      const dir = join(spaces, id);
      const run = join(dir, "run");
      const disks = join(dir, "disks");
      if (!(await exists(run)) && !(await exists(disks))) continue;
      const sandbox =
        (await exists(join(run, "sandbox.json"))) || (await exists(join(disks, "data"))) ? "container" : "vm";
      const warnings = await this.retryCleanup(id, sandbox).catch((error) => {
        this.deps.cleanupLog?.(`Couldn't clean up orphaned runtime for ${id} at ${dir}`, error);
        return ["See the node log for details."];
      });
      this.deps.cleanupLog?.(
        warnings.length
          ? `Orphaned runtime for ${id} at ${dir} still needs clean-up: ${warnings.join(" ")}`
          : `Cleaned up orphaned runtime for ${id} at ${dir}.`,
      );
    }
  }

  /** At node start: every regular space homed here starts, a few at a time (space-runtime.md §3). */
  async startAll(): Promise<void> {
    if (!this.deps.runtime) return;
    const runtime = this.deps.runtime;
    // Spaces already up (a restart that kept the VMs running, or an import that just made new ones) are left alone.
    const idle = (id: string) => {
      try {
        return !["running", "starting", "restarting"].includes(runtime.status(id));
      } catch {
        return true;
      }
    };
    const mine = this.deps.store
      .all({ includeArchived: false })
      .filter(
        (s) =>
          s.kind === "regular" &&
          s.homeNodeId === this.deps.localNodeId &&
          idle(s.id) &&
          !this.deps.movingFromHere?.(s.id),
      );
    const limit = this.deps.startConcurrency ?? 3;
    let next = 0;
    const worker = async () => {
      while (next < mine.length) {
        const space = mine[next++];
        if (!space) continue;
        this.failedStarts.delete(space.id);
        await this.bringUp(space).catch((e: Error) => {
          this.failedStarts.add(space.id);
          this.deps.log?.(space, e);
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, mine.length) }, worker));
  }

  /**
   * Starts again the spaces `startAll` couldn't start, once what they lacked is there (the first base image
   * finished downloading). A space someone stopped since, archived or moved away is left as it is.
   */
  async retryFailedStarts(): Promise<void> {
    const ids = [...this.failedStarts];
    this.failedStarts.clear();
    this.waitingImage.clear();
    if (!this.deps.runtime || ids.length === 0) return;
    const runtime = this.deps.runtime;
    for (const id of ids) {
      const space = this.deps.store.get(id);
      if (!space || space.archivedAt || space.homeNodeId !== this.deps.localNodeId) continue;
      let status: string | undefined;
      try {
        status = runtime.status(id);
      } catch {
        // The runtime never set it up: it is idle.
      }
      if (status && ["running", "starting", "restarting"].includes(status)) continue;
      await this.bringUp(space).catch((e: Error) => {
        this.failedStarts.add(id);
        this.deps.log?.(space, e);
      });
    }
  }

  async stopAll(): Promise<void> {
    if (!this.deps.runtime) return;
    for (const space of this.deps.store.all({ includeArchived: false })) {
      if (space.kind === "regular" && space.homeNodeId === this.deps.localNodeId) {
        // A space the runtime never set up (made by an import a moment ago) has nothing to stop.
        await Promise.resolve()
          .then(() => this.deps.runtime?.stop(space.id, { graceSeconds: 30 }))
          .catch(() => {});
      }
    }
  }

  private dirOf(space: SpaceRecord): string {
    return this.deps.dataDirOf?.(space) ?? join(this.deps.dataDir, "spaces", space.id);
  }

  private requireRuntime(): SpaceRuntime {
    if (!this.deps.runtime) {
      throw new ApiError(
        "conflict",
        "This node can't run space VMs. Regular spaces need a node that can (see Resources).",
      );
    }
    return this.deps.runtime;
  }
}

async function directoryEntries(dir: string) {
  return readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

/** Low-level errors stay in the node log. Surface filesystem problems in words people can act on. */
function cleanupReason(error: unknown): string {
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case "EACCES":
    case "EPERM":
      return "Ask the home node administrator to check ownership, permissions and immutable flags on this path, and restore the TurnPanel service's subordinate UID and GID mappings if they changed.";
    case "EBUSY":
      return "Ask the home node administrator to stop processes using this path and unmount any filesystems still mounted there.";
    case "EROFS":
      return "Ask the home node administrator to make the filesystem writable.";
    default:
      return "Ask the home node administrator to check the server log for the failing operation.";
  }
}
