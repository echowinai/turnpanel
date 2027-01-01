import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { ApiError, type AuditRecordInput } from "@turnpanel/api";
import { keyOf, type NodeKey } from "../secrets/cipher.js";
import { Database } from "../storage/database.js";
import { BulkReceiver, sendPackage } from "./bulk.js";
import { type Directory, dir } from "./directory.js";
import type { NodeLinks } from "./links.js";
import type { NodePresence } from "./presence.js";
import { buildSpacePackage, installSpacePackage } from "./space-package.js";

/**
 * Moving a space to another node (cluster.md section 6): pause it, stop its VM, copy its folder,
 * database, data disk and app databases over a node link, verify hashes, change its home node in the
 * directory, start it on the target. The state of a move is a row in `space_moves`, so a move in
 * progress survives a restart and carries on from where it was.
 */

export const MOVE_STATES = [
  "preparing",
  "pausing",
  "stopping",
  "copying",
  "switching",
  "starting",
  "done",
  "failed",
] as const;
export type MoveState = (typeof MOVE_STATES)[number];

export interface MoveHooks {
  importDisk?(staging: string): Promise<void>;
  /**
   * New jobs wait. Running ones finish, or are stopped when `force` is set (the person confirmed).
   * Throws an ApiError when jobs are running and `force` isn't set.
   */
  pause(spaceId: string, opts: { force: boolean }): Promise<void>;
  /** Stops the VM. Returns whether it was running. */
  stop(spaceId: string): Promise<{ wasRunning: boolean }>;
  /** After a failed move: lets jobs run again and starts the VM if it was running. */
  resume(spaceId: string, opts: { wasRunning: boolean }): Promise<void>;
  /** On the target, once the space's files are in place: sets it up and starts it. */
  start(spaceId: string): Promise<void>;
  /** On the source, once the space lives elsewhere: forget it. */
  release(spaceId: string): Promise<void>;
}

export const noMoveHooks: MoveHooks = {
  pause: async () => undefined,
  stop: async () => ({ wasRunning: false }),
  resume: async () => undefined,
  start: async () => undefined,
  release: async () => undefined,
};

export interface MoveRow {
  convert_to_container: number;
  space_id: string;
  from_node: string;
  to_node: string;
  state: MoveState;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

export interface MoveView {
  spaceId: string;
  from: string;
  to: string;
  state: MoveState;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** Shared host folders that do not move with the space. */
  droppedFolders: string[];
  convertToContainer?: boolean;
  transfer?: { processed: number; total: number; hashing?: boolean };
}

export interface MoveOptions {
  convertToContainer?: boolean;
  /** The person has seen the shared folders that stay behind and wants the move anyway. */
  acknowledgeFolders: boolean;
  /** Stop running jobs instead of refusing. */
  force: boolean;
}

export interface SpaceMoverDeps {
  selfId: string;
  dataDir: string;
  directory: Directory;
  links: NodeLinks;
  presence: NodePresence;
  nodeSecretKey: NodeKey;
  hooks: MoveHooks;
  audit: { record(input: AuditRecordInput): unknown };
  clock?: () => Date;
  log?: (line: string) => void;
  /** Where a space's files are; `<data>/spaces/<spaceId>` by default (architecture.md section 3). */
  spaceDir?: (spaceId: string) => string;
}

export class SpaceMover {
  private readonly active = new Map<string, Promise<void>>();
  private readonly clock: () => Date;
  private readonly spaceDir: (spaceId: string) => string;

  constructor(private readonly deps: SpaceMoverDeps) {
    this.clock = deps.clock ?? (() => new Date());
    this.spaceDir = deps.spaceDir ?? ((id) => join(deps.dataDir, "spaces", id));
    deps.links.handle("space.move", async (params, from) => {
      void from;
      const p = params as { spaceId: string; to: string; options: MoveOptions; actor: string };
      return this.start(p.spaceId, p.to, p.options, p.actor);
    });
    // The target has the directory row once its own copy has applied the write; the sender waits for that.
    deps.links.handle("space.move.ready", (params) => {
      const { spaceId } = params as { spaceId: string };
      const move = this.row(spaceId, { open: true });
      return { ready: move?.to_node === deps.selfId };
    });
    deps.links.handle("space.arrived", async (params) => {
      const { spaceId } = params as { spaceId: string };
      // The source may have committed the switch before this follower has applied it.
      for (let i = 0; i < 100; i++) {
        if (
          deps.directory.db.get<{ home_node_id: string }>("select home_node_id from spaces where id = ?", [
            spaceId,
          ])?.home_node_id === deps.selfId
        ) {
          await deps.hooks.start(spaceId);
          return null;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new ApiError("unavailable", "The directory has not applied the change of home yet.");
    });
    new BulkReceiver(deps.links, join(deps.dataDir, "incoming"), {
      accept: (meta, peer) => {
        if (meta.kind !== "move")
          throw new ApiError("invalid_input", `This node doesn't take ${meta.kind} transfers.`);
        const move = this.row(meta.spaceId, { open: true });
        if (
          !move ||
          move.to_node !== deps.selfId ||
          move.from_node !== peer.id ||
          meta.id !== `${meta.spaceId}.${Date.parse(move.started_at)}`
        ) {
          throw new ApiError("forbidden", "No move of that space to this node has been started.");
        }
      },
      install: async ({ stagingDir, spaceId, transferKey, from }) => {
        const move = this.row(spaceId, { open: true });
        if (!move || move.to_node !== deps.selfId || move.from_node !== from.id)
          throw new ApiError("forbidden", "This transfer does not match the active move.");
        if (move.convert_to_container) {
          if (!deps.hooks.importDisk)
            throw new ApiError("unavailable", "VM conversion is unavailable on this node.");
          await deps.hooks.importDisk(stagingDir);
        }
        installSpacePackage({
          stagingDir,
          finalDir: this.spaceDir(spaceId),
          spaceId,
          nodeSecretKey: keyOf(deps.nodeSecretKey),
          packageKey: transferKey,
          setAsideDir: join(deps.dataDir, "spaces", ".replaced"),
        });
      },
    });
  }

  private row(spaceId: string, opts: { open: boolean }): MoveRow | undefined {
    const terminal = "('done', 'failed')";
    return this.deps.directory.db.get<MoveRow>(
      `select * from space_moves where space_id = ? ${opts.open ? `and state not in ${terminal}` : ""} order by started_at desc limit 1`,
      [spaceId],
    );
  }

  /** The startup sweep must not boot a source disk that a resumed move is reading. */
  movingFromHere(spaceId: string): boolean {
    return this.row(spaceId, { open: true })?.from_node === this.deps.selfId;
  }

  /** Moves that are not finished, for the Nodes page and for resuming. */
  list(opts: { all?: boolean; spaceId?: string } = {}): MoveView[] {
    const rows = this.deps.directory.db.all<MoveRow>(
      `select * from space_moves ${opts.spaceId ? "where space_id = ?" : opts.all ? "" : "where state not in ('done', 'failed')"} order by started_at desc limit 100`,
      opts.spaceId ? [opts.spaceId] : [],
    );
    return rows.map((r) => this.view(r));
  }

  // High frequency counters stay on the sender. Only phase changes need directory replication.
  private readonly transfers = new Map<string, NonNullable<MoveView["transfer"]>>();

  private view(r: MoveRow): MoveView {
    const transfer = r.state === "copying" && this.transfers.get(r.space_id);
    return {
      spaceId: r.space_id,
      from: r.from_node,
      to: r.to_node,
      state: r.state,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      error: r.error,
      convertToContainer: Boolean(r.convert_to_container),
      ...(transfer ? { transfer } : {}),
      droppedFolders: [],
    };
  }

  /** Shared host folders of a space on this node. They stay behind when it moves. */
  hostFolders(spaceId: string): { hostPath: string; mountName: string }[] {
    const path = join(this.spaceDir(spaceId), "space.db");
    if (!existsSync(path)) return [];
    const db = Database.open(path, { kind: "space" });
    try {
      return db
        .all<{ host_path: string; mount_name: string }>("select host_path, mount_name from host_folders")
        .map((r) => ({ hostPath: r.host_path, mountName: r.mount_name }));
    } finally {
      db.close();
    }
  }

  /**
   * Starts a move and returns once it is under way. If the space lives on another node, that node is
   * asked to do it, because its files are there.
   */
  async start(spaceId: string, toNodeId: string, options: MoveOptions, actor: string): Promise<MoveView> {
    const { directory, selfId } = this.deps;
    const space = directory.db.get<{
      id: string;
      kind: string;
      sandbox: string;
      home_node_id: string;
      name: string;
    }>("select id, kind, sandbox, home_node_id, name from spaces where id = ?", [spaceId]);
    if (!space) throw new ApiError("not_found", "That space doesn't exist.");
    if (space.kind === "super") {
      throw new ApiError(
        "invalid_input",
        "A Computer space runs on the host of its own node and can't be moved.",
      );
    }
    if (space.kind === "director") {
      throw new ApiError(
        "invalid_input",
        "A Director space stays on the node it was made on and can't be moved.",
      );
    }
    if (space.kind === "local") {
      throw new ApiError(
        "invalid_input",
        `${space.name} is a local space: it runs on its node's computer, and what its jobs did there stays there, so it can't be moved.`,
      );
    }
    if (space.sandbox === "container") {
      // Its data folder belongs to the container's own uids, which the server can't read to copy (space-runtime.md §9.3).
      throw new ApiError(
        "conflict",
        `${space.name} runs in a container, and container spaces can't be moved yet.`,
      );
    }
    if (space.home_node_id !== selfId) {
      if (space.home_node_id === toNodeId)
        throw new ApiError("invalid_input", `${space.name} already lives on that node.`);
      const answer = await this.deps.links.request(space.home_node_id, "space.move", {
        spaceId,
        to: toNodeId,
        options,
        actor,
      });
      return answer as MoveView;
    }
    if (toNodeId === selfId) throw new ApiError("invalid_input", `${space.name} already lives on this node.`);
    const target = directory.db.get<{
      id: string;
      name: string;
      removed_at: string | null;
      capabilities: string;
    }>("select id, name, removed_at, capabilities from nodes where id = ?", [toNodeId]);
    if (!target || target.removed_at)
      throw new ApiError("not_found", "That node isn't part of the organization.");
    const caps = JSON.parse(target.capabilities) as { vm?: boolean; container?: boolean };
    if (options.convertToContainer && !caps.container)
      throw new ApiError("conflict", "Choose a node with container support for conversion.");
    if (!options.convertToContainer && !caps.vm) {
      throw new ApiError(
        "invalid_input",
        `${target.name} can't run VMs (see its capabilities), so a regular space can't live there.`,
      );
    }
    if (this.deps.presence.isOffline(toNodeId) || !this.deps.links.isUp(toNodeId)) {
      throw new ApiError("unavailable", `${target.name} is offline. Move the space when it is back.`);
    }
    if (this.row(spaceId, { open: true })) {
      throw new ApiError("invalid_input", `${space.name} is already being moved.`);
    }
    const folders = this.hostFolders(spaceId);
    if (folders.length > 0 && !options.acknowledgeFolders) {
      throw new ApiError(
        "invalid_input",
        `${space.name} shares ${folders.length} folder${folders.length === 1 ? "" : "s"} from this machine (${folders.map((f) => f.hostPath).join(", ")}). Shared folders don't move. Confirm that you want to move the space without them, then add them again on ${target.name} if it has the same folders.`,
        { folders },
      );
    }
    const startedAt = this.clock().toISOString();
    await directory.write([
      dir.insert("space_moves", {
        space_id: spaceId,
        from_node: selfId,
        to_node: toNodeId,
        state: "preparing",
        convert_to_container: options.convertToContainer ? 1 : 0,
        started_at: startedAt,
      }),
    ]);
    const row = this.row(spaceId, { open: true }) as MoveRow;
    this.run(row, options);
    return { ...this.view(row), droppedFolders: folders.map((f) => f.hostPath) };
  }

  /** Resolves when the move of this space has finished or failed (for tests and the CLI). */
  async settled(spaceId: string): Promise<MoveView | undefined> {
    await this.active.get(spaceId);
    const r = this.row(spaceId, { open: false });
    return r ? this.view(r) : undefined;
  }

  /** Picks up moves this node was running when it stopped. */
  resume(): void {
    for (const r of this.deps.directory.db.all<MoveRow>(
      "select * from space_moves where from_node = ? and state not in ('done', 'failed')",
      [this.deps.selfId],
    )) {
      this.run(r, { acknowledgeFolders: true, force: true });
    }
  }

  private run(row: MoveRow, options: MoveOptions): void {
    if (this.active.has(row.space_id)) return;
    const p = this.drive(row, options)
      .catch((e) =>
        this.deps.log?.(`Move of ${row.space_id} stopped: ${e instanceof Error ? e.message : String(e)}`),
      )
      .finally(() => this.active.delete(row.space_id));
    this.active.set(row.space_id, p);
  }

  private async setState(row: MoveRow, state: MoveState, extra: { error?: string } = {}): Promise<void> {
    const finished = state === "done" || state === "failed";
    await this.deps.directory.write([
      dir.update(
        "space_moves",
        {
          state,
          ...(finished ? { finished_at: this.clock().toISOString() } : {}),
          ...(extra.error ? { error: extra.error } : {}),
        },
        { space_id: row.space_id, started_at: row.started_at },
      ),
    ]);
    row.state = state;
  }

  private async drive(row: MoveRow, options: MoveOptions): Promise<void> {
    const { hooks, directory, selfId } = this.deps;
    let wasRunning = false;
    const target = directory.db.get<{ name: string }>("select name from nodes where id = ?", [row.to_node]);
    try {
      if (row.state === "preparing") await this.setState(row, "pausing");
      if (row.state === "pausing") {
        await hooks.pause(row.space_id, { force: options.force });
        await this.setState(row, "stopping");
      }
      if (row.state === "stopping") {
        wasRunning = (await hooks.stop(row.space_id)).wasRunning;
        await this.setState(row, "copying");
      }
      if (row.state === "copying") {
        await this.copy(row);
        await this.setState(row, "switching");
      }
      if (row.state === "switching") {
        // One write: from here the directory says the space lives on the target.
        await directory.write([
          dir.update(
            "spaces",
            {
              home_node_id: row.to_node,
              ...(row.convert_to_container ? { sandbox: "container", image_version: null } : {}),
            },
            { id: row.space_id },
          ),
          dir.update(
            "space_moves",
            { state: "starting" },
            { space_id: row.space_id, started_at: row.started_at },
          ),
        ]);
        row.state = "starting";
      }
    } catch (e) {
      const error = e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e);
      await this.setState(row, "failed", { error }).catch(() => undefined);
      await this.abortOnTarget(row);
      await hooks
        .resume(row.space_id, { wasRunning })
        .catch((err) => this.deps.log?.(`Resuming ${row.space_id} failed: ${String(err)}`));
      this.deps.audit.record({
        actor: { type: "system", id: "system" },
        action: "space.moved",
        outcome: "failure",
        reason: error,
        target: { type: "space", id: row.space_id, space: row.space_id },
        details: { from: selfId, to: row.to_node, converted: Boolean(row.convert_to_container) },
      });
      return;
    }
    // Never resume the old VM once the directory has switched. A restart may resume at this step.
    const warnings: string[] = [];
    try {
      await hooks.release(row.space_id);
      this.retire(row.space_id);
    } catch {
      warnings.push("The source is stopped but its original files could not be parked.");
    }
    // The space is on the target now. Starting it there is not part of whether the move worked.
    try {
      await this.deps.links.request(row.to_node, "space.arrived", { spaceId: row.space_id }, 120_000);
    } catch (e) {
      warnings.push(`Moved but could not start: ${e instanceof Error ? e.message : String(e)}`);
      this.deps.log?.(
        `${target?.name ?? row.to_node} has the space but couldn't start it: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    await this.setState(row, "done", warnings.length ? { error: warnings.join(" ") } : {});
    this.deps.audit.record({
      actor: { type: "system", id: "system" },
      action: "space.moved",
      outcome: "success",
      target: { type: "space", id: row.space_id, space: row.space_id },
      details: { from: selfId, to: row.to_node, converted: Boolean(row.convert_to_container) },
    });
  }

  private async copy(row: MoveRow): Promise<void> {
    const spaceDir = this.spaceDir(row.space_id);
    await this.waitForTarget(row);
    let built: Awaited<ReturnType<typeof buildSpacePackage>> | undefined;
    try {
      await sendPackage(
        {
          links: this.deps.links,
          toNode: row.to_node,
          id: `${row.space_id}.${Date.parse(row.started_at)}`,
          kind: "move",
          onProgress: (processed, total) => this.transfers.set(row.space_id, { processed, total }),
          spaceId: row.space_id,
        },
        async (transferKey) => {
          built?.cleanup();
          built = await buildSpacePackage({
            spaceId: row.space_id,
            spaceDir,
            nodeSecretKey: keyOf(this.deps.nodeSecretKey),
            packageKey: transferKey,
            dropHostFolders: true,
            onHash: (processed, total) =>
              this.transfers.set(row.space_id, { processed, total, hashing: true }),
            refuseLinks: Boolean(row.convert_to_container),
          });
          return { files: built.files, dirs: built.dirs };
        },
      );
    } finally {
      this.transfers.delete(row.space_id);
      built?.cleanup();
    }
  }

  private async waitForTarget(row: MoveRow): Promise<void> {
    for (let i = 0; i < 50; i += 1) {
      // On startup we resume before the peer handshake. Give the link the same
      // grace period as directory replication, including a drop during the request.
      try {
        const answer = (await this.deps.links.request(row.to_node, "space.move.ready", {
          spaceId: row.space_id,
        })) as { ready: boolean };
        if (answer.ready) return;
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "unavailable") || i === 49) throw error;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new ApiError(
      "unavailable",
      "The other node hasn't received the move yet. Check it is on and in the cluster, then try again.",
    );
  }

  /** The source keeps nothing at the space's path, so it is never mistaken for the live copy. */
  private retire(spaceId: string): void {
    const from = this.spaceDir(spaceId);
    if (!existsSync(from)) return;
    const parking = join(this.deps.dataDir, "spaces", ".moved");
    mkdirSync(parking, { recursive: true });
    renameSync(from, join(parking, `${spaceId}-${Date.now()}`));
  }

  private async abortOnTarget(row: MoveRow): Promise<void> {
    try {
      await this.deps.links.fetchFrom(row.to_node, {
        method: "POST",
        path: `/bulk/abort?id=${encodeURIComponent(`${row.space_id}.${Date.parse(row.started_at)}`)}`,
      });
    } catch {
      // The target may be gone; its staging folder is cleaned up when it next starts.
    }
  }
}
