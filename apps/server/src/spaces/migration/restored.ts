import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  ApiError,
  isWorkspaceAdmin,
  type NetworkPolicy,
  type Principal,
  runsOnHost,
  type SpaceRole,
  type SpaceVmStatus,
  type WorkspaceRole,
} from "@turnpanel/api";
import { findHarness } from "@turnpanel/api/harnesses";
import type { RestoredMark, SpaceArchiver, SpaceImporter } from "../../backups/restore.js";
import type { SnapshotSpace } from "../../backups/store.js";
import type { Layout } from "../../compose/layout.js";
import type { CallRequest } from "../../registry/registry.js";
import type { GuestAgentClient } from "../../runtime/types.js";
import { Database } from "../../storage/database.js";
import { defaultResources, type SpaceRecord, type SpaceStore } from "../space-store.js";
import {
  copyAppHomes,
  copyAppPersonStorage,
  copyIntegrations,
  copyProgramState,
  copySecrets,
  copySettings,
  copySkillRevisions,
  copyWebSettings,
} from "./rows.js";

/**
 * A space brought back from a restore point (backups.md section 7.3), with the space-migration import's rows
 * (space-migration.md section 1.1): settings, secrets sealed again for the space they land in, skill revisions,
 * program state, integrations (turned off), apps and harnesses installed again.
 *
 * - `importNew` makes a new space with a new id. The restore point's files take the place of its folders before it
 *   first starts (`/space`, a container's data folder or a VM's data disk, apps' databases, a local space's work and
 *   homes), its Linux users keep their uids so every file keeps its owner, and it is paused (`restored_from`)
 *   before anything in it can run. Jobs don't come along, as in a migration: they belong to the space they ran in.
 * - `setAside` moves the current space out of the way for a `replace`: a new archived space, "<name> (before
 *   restore)", gets its folder, its members and its secrets, and is deleted after `keepDays` by `sweep`.
 * - `importInPlace` then puts the restore point's whole part of the space in its place, database included, so it
 *   is that space as it was then, history and all, paused.
 * - `putBack` undoes `setAside` when the restore after it failed.
 */

/** `space_settings.restore_set_aside`: a space set aside by a `replace`, and when it goes. */
export const SET_ASIDE_KEY = "restore_set_aside";

export interface RestoredSpacesDeps {
  store: SpaceStore;
  layout: Layout;
  nodeId: string;
  /** The space's database, opened (and made) as any space's is. */
  spaceDb(spaceId: string): Database;
  /**
   * Closes a space's open state (its automations and watchers, terminals, jobs and database), so its folder can be
   * moved. Its automations stay stopped until `automationsSync` starts them on the database then in place.
   */
  release(spaceId: string): Promise<void>;
  bringUp(space: SpaceRecord): Promise<void>;
  takeDown(space: SpaceRecord): Promise<void>;
  /** Deletes a space for good. */
  destroy(space: SpaceRecord): Promise<void>;
  status(spaceId: string): SpaceVmStatus;
  agent(spaceId: string): GuestAgentClient | undefined;
  /** Tools are called as the person restoring, through the broker, as a migration calls them. */
  call(req: CallRequest): Promise<unknown>;
  automationsSync(spaceId: string): void;
  envChanged(spaceId: string): void;
  nodeKey(): Buffer;
  canRun(sandbox: "vm" | "container"): boolean;
  /** False when the deployment closes the host (`host_access`): nothing comes back as a local space. Absent is open. */
  hostAccess?(): boolean;
  workspaceRole(personId: string): WorkspaceRole | undefined;
  /** Removes a folder that may hold a container's subordinate-uid files (through the sandbox helper). */
  removeTree(path: string): Promise<void>;
  clock?: () => Date;
  /** How long a VM or container may take to come up before apps and harnesses are installed in it. */
  startTimeoutMs?: number;
  log?: (line: string) => void;
}

/** What `/spaces/<id>/` holds besides the database, moved into the new space's folder as they are. */
const PARTS = ["folder", "disks", "apps", "work", "home"] as const;

export class RestoredSpaces implements SpaceImporter, SpaceArchiver {
  constructor(private readonly d: RestoredSpacesDeps) {}

  private now(): Date {
    return this.d.clock?.() ?? new Date();
  }

  private principal(personId: string): Principal {
    return { caller: "session", personId, spaces: "all", origin: "local" };
  }

  async importNew(o: {
    from: string;
    source: SnapshotSpace;
    name: string;
    by: string;
    mark: RestoredMark;
  }): Promise<{ spaceId: string }> {
    const live = this.d.store.get(o.source.id);
    const { kind, sandbox } = this.runtimeFor(o.source, o.by);
    const space = this.d.store.create({
      name: o.name.slice(0, 80),
      ...((o.source.icon ?? live?.icon) ? { icon: (o.source.icon ?? live?.icon) as string } : {}),
      homeNodeId: this.d.nodeId,
      createdBy: o.by,
      resources: kind === "local" ? defaultResources() : (live?.resources ?? defaultResources()),
      networkPolicy: live?.networkPolicy ?? ({ mode: "open", extraPorts: [] } satisfies NetworkPolicy),
      kind,
      sandbox,
    });
    try {
      // The restore point's folders, before the space's database or VM exist.
      const dir = this.d.layout.dir(space.id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const part of PARTS) {
        // Computer's /srv/turnpanel isn't a local space's; a VM's homes are on its data disk.
        if (existsSync(join(o.from, part))) renameSync(join(o.from, part), join(dir, part));
      }
      await this.copyRows(join(o.from, "space.db"), space, o.source.id, o.mark);
      // The members the space has now, when it still exists; organization admins reach it anyway.
      if (live)
        for (const m of this.d.store.members(live.id)) {
          if (m.personId === o.by) continue;
          const role = this.d.workspaceRole(m.personId);
          if (kind === "local" && !(role && isWorkspaceAdmin(role))) continue;
          this.d.store.setMember(space.id, m.personId, m.role as SpaceRole, o.by);
        }
      this.d.automationsSync(space.id);
      await this.d.bringUp(space);
      await this.waitRunning(space);
      await this.install(join(o.from, "space.db"), space, o.by);
      this.d.envChanged(space.id);
      return { spaceId: space.id };
    } catch (e) {
      // Half a space helps nobody: it goes, and the restore can be started again.
      await this.d.destroy(this.d.store.require(space.id)).catch(() => undefined);
      throw e;
    }
  }

  async setAside(
    spaceId: string,
    o: { name: string; keepDays: number; by: string },
  ): Promise<{ spaceId: string }> {
    const current = this.d.store.require(spaceId);
    await this.d.takeDown(current);
    await this.d.release(spaceId);
    const aside = this.d.store.create({
      name: o.name,
      ...(current.icon ? { icon: current.icon } : {}),
      homeNodeId: current.homeNodeId,
      createdBy: o.by,
      resources: current.resources,
      networkPolicy: current.networkPolicy,
      kind: current.kind === "local" ? "local" : "regular",
      sandbox: current.sandbox,
    });
    for (const m of this.d.store.members(spaceId))
      if (m.personId !== o.by) this.d.store.setMember(aside.id, m.personId, m.role, o.by);
    this.d.store.setArchived(aside.id, true);
    const from = this.d.layout.dir(spaceId);
    if (existsSync(from)) renameSync(from, this.d.layout.dir(aside.id));
    const db = this.d.spaceDb(aside.id);
    copySecrets(db, db, { from: spaceId, to: aside.id }, this.d.nodeKey());
    const until = new Date(this.now().getTime() + o.keepDays * 86_400_000).toISOString();
    setSetting(db, SET_ASIDE_KEY, { spaceId, until });
    return { spaceId: aside.id };
  }

  async importInPlace(o: {
    from: string;
    source: SnapshotSpace;
    spaceId: string;
    by: string;
    mark: RestoredMark;
  }): Promise<void> {
    const space = this.d.store.require(o.spaceId);
    await this.d.release(space.id);
    const dir = this.d.layout.dir(space.id);
    if (existsSync(dir)) await this.d.removeTree(dir);
    // The whole part, database and all: it is this space as it was, so its secrets are sealed for this id already.
    renameSync(o.from, dir);
    // File observers may have reacquired the old context while removeTree awaited filesystem work.
    // Close that connection before opening the restored database at the same path.
    await this.d.release(space.id);
    const db = this.d.spaceDb(space.id);
    for (const key of ["migrated_to", SET_ASIDE_KEY, "browser.session"])
      db.run("delete from space_settings where key = ?", [key]);
    setSetting(db, "restored_from", o.mark);
    this.d.automationsSync(space.id);
    await this.d.bringUp(space);
    this.d.envChanged(space.id);
  }

  async putBack(asideId: string, spaceId: string): Promise<void> {
    const space = this.d.store.require(spaceId);
    await this.d.takeDown(space).catch(() => undefined);
    await this.d.release(spaceId);
    await this.d.release(asideId);
    const dir = this.d.layout.dir(spaceId);
    if (existsSync(dir)) await this.d.removeTree(dir);
    const asideDir = this.d.layout.dir(asideId);
    if (existsSync(asideDir)) renameSync(asideDir, dir);
    const db = this.d.spaceDb(spaceId);
    copySecrets(db, db, { from: asideId, to: spaceId }, this.d.nodeKey());
    db.run("delete from space_settings where key = ?", [SET_ASIDE_KEY]);
    this.d.store.remove(asideId);
    // Its automations were stopped when it was set aside; they watch its folder again, as before.
    this.d.automationsSync(spaceId);
    await this.d.bringUp(space);
  }

  /** Deletes the spaces `replace` set aside whose days are over (backups.md section 7.3). */
  async sweep(): Promise<string[]> {
    const gone: string[] = [];
    const now = this.now().toISOString();
    for (const s of this.d.store.all({ includeArchived: true })) {
      if (!s.archivedAt || s.homeNodeId !== this.d.nodeId) continue;
      let until: string | undefined;
      try {
        const row = this.d
          .spaceDb(s.id)
          .get<{ value: string }>("select value from space_settings where key = ?", [SET_ASIDE_KEY]);
        until = row ? (JSON.parse(row.value) as { until?: string }).until : undefined;
      } catch {
        continue;
      }
      if (!until || until > now) continue;
      await this.d.destroy(s);
      gone.push(s.id);
      this.d.log?.(`Deleted ${s.name} (${s.id}), set aside by a restore until ${until}`);
    }
    return gone;
  }

  /** What the restored space runs in: the restore point's sandbox, where this node can run it. */
  private runtimeFor(
    source: SnapshotSpace,
    by: string,
  ): { kind: "regular" | "local"; sandbox: "vm" | "container" } {
    if (source.kind === "super" || source.kind === "local" || source.kind === "director") {
      if (this.d.hostAccess?.() === false)
        throw new ApiError(
          "conflict",
          "This restore point's space ran on the computer itself, and this computer runs every space in a sandbox, so it can't come back as a new space here.",
        );
      // Computer is one per node; its restore point comes back as a local space, which only organization admins have.
      const role = this.d.workspaceRole(by);
      if (!(role && isWorkspaceAdmin(role)))
        throw new ApiError(
          "forbidden",
          "This restore point's space ran on the computer itself, so it comes back as a local space, which only organization admins can make.",
        );
      return { kind: "local", sandbox: "vm" };
    }
    const sandbox = source.sandbox === "container" ? "container" : "vm";
    if (!this.d.canRun(sandbox))
      throw new ApiError(
        "conflict",
        sandbox === "container"
          ? "This space ran in a container, and this machine can't run container spaces. Restore it on a Linux node that can."
          : "This space ran in a VM, and this machine can't run space VMs. Restore it on a node that can.",
      );
    return { kind: "regular", sandbox };
  }

  /** The import's rows, from the restore point's copy of the database into the new space's. */
  private async copyRows(path: string, space: SpaceRecord, oldId: string, mark: RestoredMark): Promise<void> {
    const from = Database.open(path, { kind: "space" });
    try {
      const to = this.d.spaceDb(space.id);
      copySettings(from, to);
      copyWebSettings(from, to);
      copySecrets(from, to, { from: oldId, to: space.id }, this.d.nodeKey());
      copySkillRevisions(from, to);
      copyProgramState(from, to);
      copyIntegrations(from, to);
      // The restored files carry their owners' uids, so each person keeps the uid they had.
      const users = from.all<{ user_id: string; uid: number; username: string }>(
        "select user_id, uid, username from linux_users",
      );
      to.transaction(() => {
        to.run("delete from linux_users");
        for (const u of users)
          to.run("insert into linux_users (user_id, uid, username) values (?, ?, ?)", [
            u.user_id,
            u.uid,
            u.username,
          ]);
      });
      setSetting(to, "restored_from", mark);
    } finally {
      from.close();
    }
  }

  /** Harnesses and apps installed again, as a migration installs them (space-migration.md section 1.1). */
  private async install(path: string, space: SpaceRecord, by: string): Promise<void> {
    const from = Database.open(path, { kind: "space" });
    const to = this.d.spaceDb(space.id);
    const call = (tool: string, input: unknown) =>
      this.d.call({ principal: this.principal(by), tool, input, space: space.id });
    try {
      for (const h of from.all<{ harness: string }>("select harness from harness_installs")) {
        if (!findHarness(h.harness)) continue;
        await call("harnesses.install", { harness: h.harness }).catch((e: unknown) =>
          this.d.log?.(`${h.harness} wasn't installed in ${space.name}: ${ApiError.from(e).message}`),
        );
      }
      for (const app of from.all<{ id: string; grants: string; enabled: number }>(
        "select id, grants, enabled from apps",
      )) {
        try {
          let answer = (await call("apps.install", { appId: app.id })) as {
            status: string;
            manifestHash: string;
          };
          if (answer.status === "needs_approval")
            answer = (await call("apps.install", {
              appId: app.id,
              approvedHash: answer.manifestHash,
            })) as typeof answer;
          to.run("update apps set grants = ?, enabled = ? where id = ?", [app.grants, app.enabled, app.id]);
          copyAppPersonStorage(from, to, app.id);
          copyAppHomes(from, to, app.id);
        } catch (e) {
          this.d.log?.(`The app ${app.id} wasn't installed in ${space.name}: ${ApiError.from(e).message}`);
        }
      }
    } finally {
      from.close();
    }
  }

  private async waitRunning(space: SpaceRecord): Promise<void> {
    if (runsOnHost(space)) return;
    const end = Date.now() + (this.d.startTimeoutMs ?? 120_000);
    while (Date.now() < end) {
      if (this.d.status(space.id) === "running" && this.d.agent(space.id)?.connected) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new ApiError("unavailable", `${space.name} didn't start in time. Check its Runtime settings.`);
  }
}

function setSetting(db: Database, key: string, value: unknown): void {
  db.run(
    "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
    [key, JSON.stringify(value)],
  );
}
