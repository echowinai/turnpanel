import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  ApiError,
  type AuditRecordInput,
  isWorkspaceAdmin,
  migrationTools,
  newId,
  type Principal,
  runsOnHost,
  type SpaceRole,
  type SpaceVmStatus,
  type WorkspaceRole,
} from "@turnpanel/api";
import { findHarness } from "@turnpanel/api/harnesses";
import { setEnabledInText } from "../../automations/definition.js";
import type { Layout } from "../../compose/layout.js";
import type { AuditRecorder, CallRequest } from "../../registry/registry.js";
import type { GuestAgentClient } from "../../runtime/types.js";
import { readApkPackages } from "../../secrets/space-env-file.js";
import type { Database } from "../../storage/database.js";
import { linuxUserFor } from "../linux-users.js";
import { defaultResources, type SpaceRecord, type SpaceStore } from "../space-store.js";
import { defaultRuntime } from "../tools.js";
import {
  homeExclusions,
  type Measure,
  measureHost,
  type Observed,
  observe,
  type PackRules,
  packHost,
  spaceExclusions,
  type UnpackCounts,
  unpackHost,
} from "./folders.js";
import {
  copyAppHomes,
  copyAppPersonStorage,
  copyDatabaseFile,
  copyIntegrations,
  copyProgramState,
  copySecrets,
  copySettings,
  copySkillRevisions,
  copyWebSettings,
} from "./rows.js";

type Plan = migrationTools.MigrationPlan;
type Row = migrationTools.MigrationRow;
type Warning = migrationTools.MigrationWarning;
type Input = migrationTools.MigrationInput;
type State = migrationTools.MigrationState;
type View = migrationTools.MigrationView;
type Runtime = "vm" | "container" | "host";

/**
 * Space migration (space-migration.md): copies what a space holds into a new space. The state of each migration is a
 * `space_migrations` row, so one in progress carries on from its state after a restart, as a move does. The old space
 * is paused while its files are packed and resumed in every case; nothing else in it changes, except that `handOver`
 * turns its automations and integrations off at the end and `archiveSource` (a switch) archives it after that.
 */

export const MIGRATED_FROM_KEY = "migrated_from";
export const MIGRATED_TO_KEY = "migrated_to";

const TERMINAL: readonly State[] = ["done", "failed", "cancelled"];
const ORDER: readonly State[] = [
  "planning",
  "creating",
  "pausing",
  "copying",
  "installing",
  "starting",
  "done",
];

export interface MigrationJobs {
  pause(): void;
  resume(): void;
  runningTurns(): number;
  interruptAll(): Promise<void>;
}

export interface MigrationAutomations {
  sync(): void;
  list(): { id: string; file: string; name: string; enabled: boolean; triggerKind: string | null }[];
  setEnabled(id: string, enabled: boolean, actor?: AuditRecordInput["actor"]): unknown;
}

export interface MigrationServiceDeps {
  cluster: Database;
  store: SpaceStore;
  nodeId: string;
  /** Tools are called as the admin who started the migration, through the broker, as they would be by hand. */
  call(req: CallRequest): Promise<unknown>;
  audit: AuditRecorder;
  layout: Layout;
  spaceDb(spaceId: string): Database;
  jobs(spaceId: string): MigrationJobs;
  status(spaceId: string): SpaceVmStatus;
  /** The guest agent of a VM or container space that is running. */
  agent(spaceId: string): GuestAgentClient | undefined;
  /** Deletes a space for good (a cancelled migration's new space). */
  destroy(space: SpaceRecord): Promise<void>;
  resetStaging(space: SpaceRecord): Promise<void>;
  /** `m-<shortid>` (guest-agent.md §4). */
  linuxUser(personId: string): string;
  personName(personId: string): string;
  workspaceRole(personId: string): WorkspaceRole | undefined;
  nodeName(nodeId: string): string;
  canRun(nodeId: string, sandbox: "vm" | "container"): boolean;
  canUseGpu(nodeId: string): boolean;
  /** False when the deployment closes the host (`host_access`): no migration makes a local space. Absent is open. */
  hostAccess?(): boolean;
  nodeKey(): Buffer;
  /** Where an app's own database is (`<space>/apps/<appId>.sqlite`). */
  appDatabasePath(spaceId: string, appId: string): string;
  folders: {
    list(spaceId: string): { hostPath: string; mountName: string; mode: "ro" | "rw" }[];
    add(
      spaceId: string,
      input: { hostPath: string; mountName: string; mode: "ro" | "rw" },
      by: string,
    ): Promise<unknown>;
  };
  automations(spaceId: string): MigrationAutomations;
  integrations: { setEnabled(spaceId: string, id: string, enabled: boolean): Promise<void> };
  /** Applies the space's environment file, as at any start. */
  envChanged(spaceId: string): void;
  /** Free bytes on the file system holding `path`, or null when unknown. */
  freeBytes(path: string): number | null;
  /** Why an extension's source can't be reached from here, or null when it can. */
  extensionProblem?(from: unknown): string | null;
  /** Runs `git worktree repair` in a repository of the new space; resolves to the exit code. */
  repairWorktrees?(spaceId: string, opts: { user: string; cwd: string; paths: string[] }): Promise<number>;
  clock?: () => Date;
  log?: (line: string) => void;
  /** How long the new space's sandbox may take to come up. */
  startTimeoutMs?: number;
}

interface MigrationRowDb {
  id: string;
  from_space: string;
  to_space: string | null;
  options: string;
  plan: string;
  state: State;
  progress: string;
  report: string | null;
  started_by: string;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

interface Progress {
  step?: string | null;
  /** The state a failed migration stopped in. */
  failedIn?: State;
  /** Whether the old space's jobs are paused by this migration. */
  paused?: boolean;
  stagingId?: string;
  cleanupFailed?: boolean;
  deleting?: boolean;
}

interface Stored {
  input: Input;
  plan: Plan;
}

const runtimeOf = (space: SpaceRecord): Runtime => (runsOnHost(space) ? "host" : space.sandbox);
const gib = (n: number) => n * 2 ** 30;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A folder of a space, wherever it is: on the host, or in a sandbox through its guest agent. */
interface FolderEnd {
  /** How the space's own processes see this folder (for links and worktrees). */
  seenAs: string;
  measure(rules: PackRules): Promise<Measure | null>;
  read(rules: PackRules, owner?: string, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  write(
    pieces: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
    onProgress?: (count: number) => void,
  ): Promise<UnpackCounts>;
}

function hostEnd(path: string): FolderEnd {
  return {
    seenAs: path,
    measure: async (rules) => (existsSync(path) ? measureHost(path, rules) : null),
    read: (rules, owner = "") => packHost(path, rules, () => owner),
    write: (pieces) => unpackHost(path, pieces),
  };
}

function guestEnd(agent: () => GuestAgentClient, path: string): FolderEnd {
  return {
    seenAs: path,
    measure: async (rules) => {
      try {
        return await agent().pack.measure({ root: path, ...rules });
      } catch (e) {
        if (e instanceof ApiError && e.code === "not_found") return null;
        throw e;
      }
    },
    read: (rules, _owner, signal) => agent().pack.read({ root: path, ...rules }, signal),
    write: (pieces, signal, onProgress) => agent().pack.write(path, pieces, signal, onProgress),
  };
}

export class MigrationService {
  private readonly active = new Map<string, Promise<void>>();
  private readonly transfers = new Map<string, AbortController>();
  private readonly cancelling = new Set<string>();
  private readonly clock: () => Date;

  constructor(private readonly d: MigrationServiceDeps) {
    this.clock = d.clock ?? (() => new Date());
  }

  // ---- reading --------------------------------------------------------------------------------------------

  private row(id: string): MigrationRowDb | undefined {
    return this.d.cluster.get<MigrationRowDb>("select * from space_migrations where id = ?", [id]);
  }

  private stored(r: MigrationRowDb): Stored {
    return {
      input: migrationTools.migrationInput.parse(JSON.parse(r.options)),
      plan: JSON.parse(r.plan) as Plan,
    };
  }

  private progress(r: MigrationRowDb): Progress {
    return JSON.parse(r.progress || "{}") as Progress;
  }

  view(r: MigrationRowDb): View {
    const { input, plan } = this.stored(r);
    return {
      id: r.id,
      sourceSpaceId: r.from_space,
      sourceName: plan.source.name,
      targetSpaceId: r.to_space,
      targetName: plan.target.name,
      state: r.state,
      step: this.progress(r).step ?? null,
      startedBy: r.started_by,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      error: r.error,
      options: input.options,
      report: r.report ? (JSON.parse(r.report) as migrationTools.MigrationReport) : null,
    };
  }

  get(id: string): View {
    const r = this.row(id);
    if (!r) throw new ApiError("not_found", "There is no migration with that id.");
    return this.view(r);
  }

  /** Unfinished migration controls belong to the starter, with cleanup
   * available to another admin when the starter loses access. */
  requireControl(id: string, principal: Principal): void {
    const row = this.row(id);
    if (
      !row ||
      principal.service ||
      (row.state !== "done" &&
        row.state !== "cancelled" &&
        principal.personId !== row.started_by &&
        isWorkspaceAdmin(this.d.workspaceRole(row.started_by)))
    )
      throw new ApiError("not_found", "There is no migration with that id.");
  }

  /** The unfinished migration making this space, for its "Migrating" chip. */
  makingSpace(spaceId: string): { migrationId: string; state: string; step: string | null } | null {
    const r = this.d.cluster.get<MigrationRowDb>(
      `select * from space_migrations where to_space = ? and state not in ('done', 'cancelled') order by started_at desc limit 1`,
      [spaceId],
    );
    return r ? { migrationId: r.id, state: r.state, step: this.progress(r).step ?? null } : null;
  }

  /** Resolves when the migration's current run ends (for tests). */
  async settled(id: string): Promise<View> {
    await this.active.get(id);
    return this.get(id);
  }

  // ---- planning (§3) ------------------------------------------------------------------------------------------

  /** The reasons a target can't be made, in the words `spaces.create` uses. */
  private checkTarget(source: SpaceRecord, input: Input, by: string): void {
    const t = input.target;
    const nodeId = t.nodeId ?? this.d.nodeId;
    if (source.homeNodeId !== this.d.nodeId)
      throw new ApiError(
        "unavailable",
        `${source.name} lives on ${this.d.nodeName(source.homeNodeId)}. Migrate it from there.`,
      );
    if (source.kind === "director")
      throw new ApiError(
        "conflict",
        "A Director space can't be migrated: it is its person's alone (director.md section 2).",
      );
    if (input.options.archiveSource && source.kind === "super")
      throw new ApiError(
        "conflict",
        "Computer can't be archived, so it can't be switched. Migrate it instead.",
      );
    if (t.runtime === "host" && this.d.hostAccess?.() === false)
      throw new ApiError(
        "forbidden",
        "This computer runs every space in a sandbox, so a local space can't be made here. Migrate into a container space instead.",
      );
    if (t.runtime === "host") {
      const role = this.d.workspaceRole(by);
      if (!(role && isWorkspaceAdmin(role)))
        throw new ApiError("forbidden", "Only organization admins can create a local space.");
    }
    if (nodeId !== this.d.nodeId)
      throw new ApiError(
        "conflict",
        `A migration makes its new space on the node the old one lives on (${this.d.nodeName(this.d.nodeId)}) for now. Migrate here, then move the new space to ${this.d.nodeName(nodeId)}.`,
      );
    if (t.runtime === "container" && !this.d.canRun(nodeId, "container"))
      throw new ApiError(
        "conflict",
        `${this.d.nodeName(nodeId)} can't run container spaces. They need a Linux node whose Machine page says containers are available.`,
      );
    if (t.runtime === "vm" && !this.d.canRun(nodeId, "vm"))
      throw new ApiError(
        "conflict",
        this.d.canRun(nodeId, "container")
          ? `${this.d.nodeName(nodeId)} can't run space VMs, but it can run containers. Migrate into a container space instead.`
          : `${this.d.nodeName(nodeId)} can't run space VMs. Choose a node that can, or migrate into a local space that runs on this computer without a sandbox.`,
      );
  }

  private sourceEnds(space: SpaceRecord): {
    space: FolderEnd;
    work: FolderEnd;
    home(user: string): FolderEnd;
    homeUsers(): Promise<string[]>;
  } {
    if (runsOnHost(space)) {
      const homes = join(this.d.layout.dir(space.id), "home");
      return {
        space: hostEnd(this.d.layout.folder(space.id)),
        work: hostEnd(this.d.layout.workdir(space.id, "/work")),
        home: (user) => hostEnd(this.d.layout.home(space.id, user)),
        homeUsers: async () =>
          existsSync(homes)
            ? readdirSync(homes, { withFileTypes: true })
                .filter((e) => e.isDirectory())
                .map((e) => e.name)
            : [],
      };
    }
    const agent = () => this.requireAgent(space);
    return {
      space: guestEnd(agent, "/space"),
      work: guestEnd(agent, "/work"),
      home: (user) => guestEnd(agent, `/home/${user}`),
      // The filtered measurement below already distinguishes a missing home.
      homeUsers: async () => this.d.store.members(space.id).map((m) => this.d.linuxUser(m.personId)),
    };
  }

  private targetEnds(space: SpaceRecord): {
    space: FolderEnd;
    work: FolderEnd;
    home(user: string): FolderEnd;
  } {
    if (runsOnHost(space))
      return {
        space: hostEnd(this.d.layout.folder(space.id)),
        work: hostEnd(this.d.layout.workdir(space.id, "/work")),
        home: (user) => hostEnd(this.d.layout.home(space.id, user)),
      };
    const agent = () => this.requireAgent(space);
    return {
      space: guestEnd(agent, "/space"),
      work: guestEnd(agent, "/work"),
      home: (user) => guestEnd(agent, `/home/${user}`),
    };
  }

  private requireAgent(space: SpaceRecord): GuestAgentClient {
    const agent = this.d.status(space.id) === "running" ? this.d.agent(space.id) : undefined;
    if (!agent)
      throw new ApiError(
        "space_offline",
        `${space.name} isn't running, so its files can't be read or written. Start it from its Runtime settings, then try again.`,
      );
    return agent;
  }

  /** The input with its target's runtime filled in as `spaces.create` would, so what is stored names one. */
  private withRuntime(input: Input): Input {
    if (input.target.runtime) return input;
    const runtime = defaultRuntime(
      (n, s) => this.d.canRun(n, s),
      input.target.nodeId ?? this.d.nodeId,
      input.target.resources?.gpu,
    );
    return { ...input, target: { ...input.target, runtime } };
  }

  async plan(sourceId: string, given: Input, by: string): Promise<Plan> {
    const input = this.withRuntime(given);
    const source = this.d.store.require(sourceId);
    this.checkTarget(source, input, by);
    const t = input.target;
    const o = input.options;
    const runtime = t.runtime as Runtime;
    const nodeId = t.nodeId ?? this.d.nodeId;
    const db = this.d.spaceDb(source.id);
    const ends = this.sourceEnds(source);
    const warnings: Warning[] = [];
    const comes: Row[] = [];
    const stays: Row[] = [];

    // Files (§1.1, first three rows)
    const spaceFiles = (await ends.space.measure({
      exclude: spaceExclusions(),
      leaveOutRebuildable: false,
    })) ?? {
      files: 0,
      bytes: 0,
      rebuildableBytes: 0,
      links: 0,
    };
    const workRules = { exclude: [], leaveOutRebuildable: o.leaveOutRebuildable };
    const work = (await ends.work.measure(workRules)) ?? {
      files: 0,
      bytes: 0,
      rebuildableBytes: 0,
      links: 0,
    };
    const people = this.d.store.members(source.id);
    const userToPerson = new Map(people.map((m) => [this.d.linuxUser(m.personId), m.personId]));
    const homes: Plan["homes"] = [];
    const homeMeasures = new Map<string, Measure>();
    for (const user of await ends.homeUsers()) {
      const personId = userToPerson.get(user);
      if (!personId) continue;
      const m = await ends
        .home(user)
        .measure({ exclude: homeExclusions(), leaveOutRebuildable: o.leaveOutRebuildable });
      if (!m) continue;
      homeMeasures.set(personId, m);
      homes.push({
        personId,
        name: this.d.personName(personId),
        bytes: m.bytes,
        included: o.homes ? o.homes.includes(personId) : true,
      });
    }
    const included = homes.filter((h) => h.included);
    const homeBytes = included.reduce((n, h) => n + h.bytes, 0);
    const homeRebuildable = included.reduce(
      (n, h) => n + (homeMeasures.get(h.personId)?.rebuildableBytes ?? 0),
      0,
    );

    comes.push({
      id: "space_files",
      label: "Space files",
      detail: `${plural(spaceFiles.files, "file")} (${formatBytes(spaceFiles.bytes)}) in /space: memory, skills and their revisions, automation files, app folders, instruction files and the rest. TurnPanel's own /space/.system stays; the memory and search indexes are rebuilt there.`,
      count: spaceFiles.files,
      bytes: spaceFiles.bytes,
      applies: true,
    });
    comes.push({
      id: "work",
      label: "Shared work",
      detail: o.work
        ? `${plural(work.files, "file")} (${formatBytes(work.bytes)}) in /work.${o.leaveOutRebuildable && work.rebuildableBytes > 0 ? ` Folders that can be rebuilt (${formatBytes(work.rebuildableBytes)}) stay behind.` : ""}`
        : "Left out: you chose not to bring /work.",
      count: o.work ? work.files : 0,
      bytes: o.work ? work.bytes : 0,
      applies: o.work,
    });
    comes.push({
      id: "homes",
      label: "Members' homes",
      detail:
        homes.length === 0
          ? "Nobody has a home folder in this space yet."
          : `${plural(included.length, "home")} of ${homes.length} (${formatBytes(homeBytes)}), without sign-in files, login homes, harness sessions or caches.`,
      count: included.length,
      bytes: homeBytes,
      applies: homes.length > 0,
    });

    // Settings and the environment file
    const settings = db.get<{ n: number }>("select count(*) as n from space_settings")?.n ?? 0;
    comes.push({
      id: "settings",
      label: "Settings",
      detail:
        "Description, default harness and model, sub-agents, idle timeout, concurrent job limit and instruction files.",
      count: settings,
      applies: true,
    });
    const envPath = this.d.layout.envFilePath(source.id);
    const envText = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
    const packages = readApkPackages(envText);
    const hasSetup = /^\s*\[setup\]|^\s*setup\s*=/m.test(envText);
    comes.push({
      id: "environment",
      label: "Environment file",
      detail: !envText
        ? "This space has no environment file."
        : runtime === "host"
          ? `space.env.toml is copied, but a local space has no image: its ${plural(packages.length, "package")}${hasSetup ? " and setup script are" : " are"} not applied.`
          : `space.env.toml with ${plural(packages.length, "package")}${hasSetup ? " and a setup script" : ""}, applied by the new space as at any start.`,
      count: packages.length,
      applies: Boolean(envText),
    });
    if (envText && runtime === "host" && (packages.length > 0 || hasSetup))
      warnings.push({
        kind: "not_applied",
        text: `The environment file's packages${hasSetup ? " and setup script" : ""} won't be applied: a local space has no image.`,
      });

    // Members
    const notMembers =
      runtime === "host"
        ? people
            .filter((m) => {
              const role = this.d.workspaceRole(m.personId);
              return !(role && isWorkspaceAdmin(role));
            })
            .map((m) => ({ personId: m.personId, name: this.d.personName(m.personId) }))
        : [];
    comes.push({
      id: "members",
      label: "Members and roles",
      detail:
        notMembers.length > 0
          ? `${plural(people.length - notMembers.length, "member")} with their roles. A local space takes organization admins only, so ${notMembers.map((p) => p.name).join(", ")} won't be in it.`
          : `${plural(people.length, "member")} with their roles, added once the migration is done.`,
      count: people.length - notMembers.length,
      applies: true,
    });
    for (const p of notMembers)
      warnings.push({
        kind: "not_member",
        text: `${p.name} won't be a member: a local space takes organization admins only.`,
      });

    // Secrets
    const secretCount = db.get<{ n: number }>("select count(*) as n from secrets")?.n ?? 0;
    const varCount = db.get<{ n: number }>("select count(*) as n from env_vars")?.n ?? 0;
    const orgSecrets = this.d.cluster
      .all<{ id: string; name: string; space_ids: string }>(
        "select id, name, space_ids from workspace_secrets order by name",
      )
      .filter((s) => (JSON.parse(s.space_ids) as string[]).includes(source.id))
      .map((s) => ({
        id: s.id,
        name: s.name,
        included: o.organizationSecrets ? o.organizationSecrets.includes(s.id) : true,
      }));
    comes.push({
      id: "secrets",
      label: "Secrets and variables",
      detail: `${plural(secretCount, "secret")} and ${plural(varCount, "variable")}, the space's and each person's, sealed again for the new space.${orgSecrets.length > 0 ? ` ${plural(orgSecrets.filter((s) => s.included).length, "organization secret")} made available to it too.` : ""}`,
      count: secretCount + varCount,
      applies: true,
    });

    // Harnesses, apps, program state, extensions
    const harnesses = db.all<{ harness: string; version: string }>(
      "select harness, version from harness_installs",
    );
    comes.push({
      id: "harnesses",
      label: "Harness installs",
      detail:
        harnesses.length === 0
          ? "Only the built-in harness; nothing to install."
          : `${harnesses.map((h) => `${findHarness(h.harness)?.label ?? h.harness} ${h.version}`).join(", ")}, installed again in the new space.`,
      count: harnesses.length,
      applies: harnesses.length > 0,
    });
    for (const h of harnesses)
      if (!findHarness(h.harness))
        warnings.push({
          kind: "not_installed",
          text: `${h.harness} isn't in this server's catalogue and won't be installed.`,
        });
    const apps = db.all<{ id: string }>("select id from apps");
    comes.push({
      id: "apps",
      label: "Apps",
      detail:
        apps.length === 0
          ? "No apps are installed."
          : `${plural(apps.length, "app")}, installed again with the same manifest, grants and state, each with its database and people's saved values.`,
      count: apps.length,
      applies: apps.length > 0,
    });
    const stateRows = db.get<{ n: number }>("select count(*) as n from program_state")?.n ?? 0;
    comes.push({
      id: "program_state",
      label: "Program state",
      detail: `${plural(stateRows, "value")} the space's apps and programs keep.`,
      count: stateRows,
      applies: stateRows > 0,
    });
    const extensions = db.all<{ extension_id: string; version: string; source: string }>(
      "select extension_id, version, source from extensions_installed",
    );
    const unreachable = extensions.flatMap((e) => {
      const from = (JSON.parse(e.source) as { from?: { kind?: string } }).from;
      const problem =
        from?.kind === "upload"
          ? "it was uploaded, and the package isn't kept"
          : (this.d.extensionProblem?.(from) ?? null);
      return problem ? [{ id: e.extension_id, problem }] : [];
    });
    comes.push({
      id: "extensions",
      label: "Extensions",
      detail:
        extensions.length === 0
          ? "No extensions are installed."
          : `${plural(extensions.length, "extension")}, installed again from where each came from, at the same version.`,
      count: extensions.length,
      applies: extensions.length > 0,
    });
    for (const u of unreachable)
      warnings.push({
        kind: "not_installed",
        text: `The extension ${u.id} won't be installed: ${u.problem}.`,
      });

    // Automations and integrations
    const automations = this.d.automations(source.id).list();
    comes.push({
      id: "automations",
      label: "Automations",
      detail:
        automations.length === 0
          ? "No automations."
          : o.handOver
            ? `${plural(automations.length, "automation")}, handed over: off in ${source.name} and on in the new space where they were on.`
            : `${plural(automations.length, "automation")}, copied turned off, so nothing runs in both spaces.`,
      count: automations.length,
      applies: automations.length > 0,
    });
    for (const a of automations.filter((a) => a.triggerKind === "webhook"))
      warnings.push({
        kind: "outside_work",
        text: `The webhook of ${a.name} gets a new address and secret in the new space. Point whatever calls it there.`,
      });
    const integrations = db.all<{ id: string; target: string; settings: string }>(
      "select id, target, settings from integrations",
    );
    comes.push({
      id: "integrations",
      label: "Integrations",
      detail:
        integrations.length === 0
          ? "No connections."
          : `${plural(integrations.length, "connection")} with their settings and secrets, ${o.handOver ? "handed over at the end" : "turned off"}.`,
      count: integrations.length,
      applies: integrations.length > 0,
    });
    for (const i of integrations) {
      const s = JSON.parse(i.settings) as { name?: string; spaceId?: string; oauth?: { clientId?: string } };
      const name = s.name ?? i.target;
      if (s.spaceId)
        warnings.push({
          kind: "link",
          text: `The link ${name} names ${source.name} in its key: link it again in the new space.`,
        });
      else if (s.oauth?.clientId)
        warnings.push({
          kind: "outside_work",
          text: `${name} signs in through its own OAuth client: add the new space's return address to it.`,
        });
    }

    // Network policy, resources, GPU, shared folders
    const folders = runsOnHost(source) ? [] : this.d.folders.list(source.id);
    const dropped: string[] = [];
    if (runtime === "host" && !runsOnHost(source)) dropped.push("network policy", "resources");
    if (runtime === "host" && folders.length > 0) dropped.push("shared folders");
    const gpu = source.sandbox !== "container" && !runsOnHost(source) && source.resources.gpu === true;
    if (gpu && runtime !== "vm") dropped.push("GPU");
    comes.push({
      id: "machine",
      label: "Network policy, resources, GPU, shared folders",
      detail:
        runtime === "host"
          ? `A local space runs on this computer and has no network policy, resources or shared folders of its own.${dropped.length > 0 ? ` Dropped: ${dropped.join(", ")}.` : ""}`
          : `${runsOnHost(source) ? "The defaults for the new space" : `Network policy (${source.networkPolicy.mode}) and resources`}${runtime === "container" && gpu ? "; a container has no GPU" : ""}${folders.length > 0 ? `; ${plural(folders.length, "shared folder")}, attached once the share check passes there` : ""}.`,
      applies: runtime !== "host" || dropped.length > 0,
    });
    for (const what of dropped)
      warnings.push({
        kind: "dropped",
        text: `The ${what} ${what.endsWith("s") ? "are" : "is"} dropped: the new space can't have ${what === "GPU" ? "one" : "them"}.`,
      });

    const webRows = db.get<{ n: number }>("select count(*) as n from web_settings")?.n ?? 0;
    comes.push({
      id: "browser_settings",
      label: "Browser and web search settings",
      detail: "The agent browser's settings and the web search provider, not the browser's data.",
      count: webRows,
      applies: true,
    });

    // §1.2, the rows with something in them
    const jobs = db.get<{ n: number }>("select count(*) as n from jobs")?.n ?? 0;
    if (jobs > 0) {
      stays.push({
        id: "jobs",
        label: "Jobs",
        detail: `${plural(jobs, "job")} stay in ${source.name}, readable there with their history.`,
        count: jobs,
        applies: true,
      });
      stays.push({
        id: "harness_sessions",
        label: "Harness sessions",
        detail: "The jobs' harness sessions stay with them; nothing could resume them elsewhere.",
        applies: true,
      });
    }
    const runs = db.get<{ n: number }>("select count(*) as n from automation_runs")?.n ?? 0;
    if (runs > 0)
      stays.push({
        id: "automation_runs",
        label: "Automation runs",
        detail: `${plural(runs, "run")} stay in ${source.name}.`,
        count: runs,
        applies: true,
      });
    const signIns =
      this.d.cluster.get<{ n: number }>(
        `select count(*) as n from harness_accounts where state = 'signed_in' and person_id in (select user_id from space_members where space_id = ?)`,
        [source.id],
      )?.n ?? 0;
    if (signIns > 0)
      stays.push({
        id: "harness_sign_ins",
        label: "Harness sign-ins",
        detail: "They are each person's, kept by TurnPanel, and reach the new space already.",
        count: signIns,
        applies: true,
      });
    if (db.get("select 1 as x from space_settings where key = 'browser.session'"))
      stays.push({
        id: "browser_data",
        label: "The agent browser's data",
        detail: "Cookies and site sign-ins stay; people sign in to outside sites again.",
        applies: true,
      });
    if (!runsOnHost(source))
      stays.push({
        id: "system_layer",
        label: "System packages and harness binaries",
        detail: "Rebuilt by the new space from its environment file and its installs.",
        applies: true,
      });
    stays.push({
      id: "audit",
      label: "Audit history",
      detail: `It stays where it was written. The migration is recorded in both spaces.`,
      applies: true,
    });
    const notes =
      this.d.cluster.get<{ n: number }>("select count(*) as n from notifications where space_id = ?", [
        source.id,
      ])?.n ?? 0;
    if (notes > 0)
      stays.push({
        id: "notifications",
        label: "Notifications and per-person state",
        detail: `${plural(notes, "notification")}, job pins and drafts stay, tied to ${source.name}'s jobs.`,
        count: notes,
        applies: true,
      });
    const keys = this.d.cluster
      .all<{ space_ids: string }>("select space_ids from api_key_scopes")
      .filter((k) => (JSON.parse(k.space_ids) as string[]).includes(source.id)).length;
    stays.push({
      id: "identity",
      label: "The space's identity",
      detail: `Its id, its address${keys > 0 ? `, ${plural(keys, "API key")} scoped to it` : ""} and links other spaces made to it keep reaching ${source.name}.`,
      count: keys,
      applies: true,
    });
    if (keys > 0)
      warnings.push({
        kind: "identity",
        text: `${plural(keys, "API key")} scoped to ${source.name} keep reaching it. Make new ones for the new space.`,
      });

    // Room on the target (§3)
    const resources = {
      ...defaultResources(),
      ...(runsOnHost(source) ? {} : source.resources),
      ...t.resources,
    };
    const appBytes = apps.reduce((n, a) => {
      try {
        const st = existsSync(this.d.appDatabasePath(source.id, a.id));
        return st ? n + readFileSync(this.d.appDatabasePath(source.id, a.id)).length : n;
      } catch {
        return n;
      }
    }, 0);
    const copy = spaceFiles.bytes + (o.work ? work.bytes : 0) + homeBytes + appBytes;
    const rebuildable = (o.work ? work.rebuildableBytes : 0) + homeRebuildable;
    const available =
      runtime === "vm"
        ? gib(resources.diskGiB)
        : this.d.freeBytes(this.d.layout.dir(source.id).replace(/[\\/][^\\/]+$/, ""));
    const fits = available === null || copy <= available;
    if (!fits)
      warnings.push({
        kind: "too_small",
        text: `The new space has room for ${formatBytes(available ?? 0)} but the copy needs ${formatBytes(copy)}.${runtime === "vm" ? " Give it a larger disk." : ""}`,
      });

    return {
      source: { id: source.id, name: source.name, runtime: runtimeOf(source) },
      target: { name: t.name, runtime, nodeId, nodeName: this.d.nodeName(nodeId) },
      comesAlong: comes,
      staysBehind: stays,
      bytes: { copy, rebuildable, available, fits },
      homes,
      organizationSecrets: orgSecrets,
      notMembers,
      warnings,
    };
  }

  // ---- starting, cancelling, retrying (§6) --------------------------------------------------------------------

  private assertAvailable(sourceId: string, retryId = ""): void {
    const source = this.d.store.require(sourceId);
    if (source.archivedAt || this.makingSpace(sourceId))
      throw new ApiError("conflict", "Choose a current, fully migrated source space.");
    const open = this.d.cluster.get<{ id: string }>(
      `select id from space_migrations where from_space=? and id<>? and state not in ('done','cancelled') and (state<>'failed' or (to_space in (select id from spaces) and json_extract(options,'$.options.archiveSource')=1))`,
      [sourceId, retryId],
    );
    if (open)
      throw new ApiError(
        "conflict",
        "A migration is already in progress. Wait for it to finish, or retry or delete the failed switch.",
      );
  }

  async start(
    sourceId: string,
    given: Input,
    principal: Principal,
  ): Promise<{ migrationId: string; spaceId: string | null }> {
    const input = this.withRuntime(given);
    const by = principal.personId as string;
    const source = this.d.store.require(sourceId);
    if (input.target.runtime === "host" && input.target.hostRisksAccepted !== true)
      throw new ApiError(
        "invalid_input",
        "A local space runs directly on the computer, with no sandbox: its jobs can read and change anything this computer's user account can, and files from the old space, scripts and git hooks included, will run there. Confirm that you understand (hostRisksAccepted) to migrate into one.",
      );
    this.assertAvailable(source.id);
    // The space may have changed since the plan was shown: it is made again and checked.
    const plan = await this.plan(source.id, input, by);
    if (!plan.bytes.fits)
      throw new ApiError(
        "conflict",
        `The new space is too small: the copy needs ${formatBytes(plan.bytes.copy)} and it has room for ${formatBytes(plan.bytes.available ?? 0)}.`,
      );
    const jobs = this.d.jobs(source.id).runningTurns();
    if (jobs > 0 && !input.options.stopRunningJobs)
      throw new ApiError(
        "conflict",
        `${plural(jobs, "job")} ${jobs === 1 ? "is" : "are"} running in ${source.name}. Wait for ${jobs === 1 ? "it" : "them"} to finish, or confirm that ${jobs === 1 ? "it" : "they"} may be stopped while its files are copied.`,
        { runningJobs: jobs },
      );
    // Planning yields to other starts. Recheck immediately before the synchronous insert.
    this.assertAvailable(source.id);
    const id = newId("migration");
    const now = this.clock().toISOString();
    this.d.cluster.run(
      `insert into space_migrations (id, from_space, options, plan, state, progress, started_by, started_at)
       values (?, ?, ?, ?, 'planning', ?, ?, ?)`,
      [
        id,
        source.id,
        JSON.stringify(input),
        JSON.stringify(plan),
        JSON.stringify({ step: "Planning" }),
        by,
        now,
      ],
    );
    this.record(id, "space.migration_started", "success");
    // The new space exists from `creating` on; making it is quick, so the answer can name it.
    const row = this.row(id) as MigrationRowDb;
    try {
      const creating = this.creating(row);
      this.active.set(id, creating);
      await creating;
    } catch (e) {
      await this.fail(this.row(id) as MigrationRowDb, e);
      throw e;
    } finally {
      this.active.delete(id);
    }
    this.checkCancel(id);
    this.run(id);
    return { migrationId: id, spaceId: this.row(id)?.to_space ?? null };
  }

  private staging(row: MigrationRowDb): SpaceRecord {
    const target = this.target(row);
    const bound = this.progress(row).stagingId;
    if (
      target.id === row.from_space ||
      target.createdBy !== row.started_by ||
      (bound && bound !== target.id) ||
      (!bound && (target.createdAt < row.started_at || target.name !== this.stored(row).input.target.name)) ||
      target.homeNodeId !== this.d.nodeId ||
      this.makingSpace(target.id)?.migrationId !== row.id ||
      this.d.cluster.get(
        "select 1 from space_migrations where (to_space=? and state='done') or from_space=?",
        [target.id, target.id],
      ) ||
      (!bound &&
        (this.d
          .spaceDb(target.id)
          .get("select 1 from space_settings where key in ('migrated_from','restored_from')") ||
          this.d.spaceDb(target.id).get("select 1 from jobs limit 1")))
    )
      throw new ApiError("conflict", "The staging space no longer belongs to this migration.");
    return target;
  }

  async cancel(id: string): Promise<View> {
    const r = this.row(id);
    if (!r) throw new ApiError("not_found", "There is no migration with that id.");
    if (r.state === "done" || r.state === "cancelled")
      throw new ApiError(
        "conflict",
        `That migration is ${r.state === "done" ? "done" : "already cancelled"}.`,
      );
    if (this.cancelling.has(id) || r.state === "starting")
      throw new ApiError("conflict", "The migration is already being removed or finishing.");
    this.update(id, {}, { deleting: true });
    this.cancelling.add(id);
    this.transfers.get(id)?.abort(new Cancelled());
    try {
      await this.active.get(id)?.catch(() => undefined);
      const current = this.row(id) as MigrationRowDb;
      if (current.state === "done") return this.view(current);
      await this.resumeSource(current);
      if (current.to_space) {
        const target = this.d.store.get(current.to_space);
        if (target) await this.d.destroy(this.staging(current));
      }
      this.update(
        id,
        { state: "cancelled", to_space: null, finished_at: this.clock().toISOString() },
        { step: null },
      );
      return this.get(id);
    } catch (e) {
      this.update(id, {}, { cleanupFailed: true, deleting: false });
      await this.fail(this.row(id) as MigrationRowDb, e);
      throw e;
    } finally {
      this.cancelling.delete(id);
    }
  }

  retry(id: string): View {
    const r = this.row(id);
    if (!r) throw new ApiError("not_found", "There is no migration with that id.");
    if (r.state !== "failed") throw new ApiError("conflict", "Only a failed migration can be retried.");
    if (this.progress(r).cleanupFailed)
      throw new ApiError("conflict", "Finish deleting the partial copy before starting again.");
    if (this.cancelling.has(id) || this.active.has(id))
      throw new ApiError("conflict", "The migration is still stopping.");
    if (!isWorkspaceAdmin(this.d.workspaceRole(r.started_by)))
      throw new ApiError(
        "conflict",
        "The administrator who started this migration no longer has access. Delete the partial copy and start again.",
      );
    this.assertAvailable(r.from_space, id);
    if (r.to_space) this.staging(r);
    const from = this.progress(r).failedIn ?? "creating";
    this.update(
      id,
      { state: from, error: null, finished_at: null },
      { failedIn: undefined, step: "Carrying on" },
    );
    this.run(id);
    return this.get(id);
  }

  /** Carries on with the migrations this node was running when it stopped. */
  resume(): void {
    for (const r of this.d.cluster.all<MigrationRowDb>(
      `select * from space_migrations where state not in ('done', 'failed', 'cancelled')`,
    )) {
      if (this.d.store.get(r.from_space)?.homeNodeId !== this.d.nodeId) continue;
      if (this.progress(r).deleting) {
        void this.cancel(r.id).catch((e) => this.d.log?.(String(e)));
        continue;
      }
      this.run(r.id);
    }
  }

  // ---- running ------------------------------------------------------------------------------------------------

  private update(id: string, cols: Partial<MigrationRowDb>, progress?: Partial<Progress>): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(cols)) {
      sets.push(`${k} = ?`);
      values.push(v as string | number | null);
    }
    if (progress) {
      const current = this.progress(this.row(id) as MigrationRowDb);
      sets.push("progress = ?");
      values.push(JSON.stringify({ ...current, ...progress }));
    }
    if (sets.length === 0) return;
    this.d.cluster.run(`update space_migrations set ${sets.join(", ")} where id = ?`, [...values, id]);
  }

  private step(id: string, step: string): void {
    this.update(id, {}, { step });
  }

  private run(id: string): void {
    if (this.active.has(id)) return;
    const p = this.drive(id)
      .catch((e) => this.d.log?.(`Migration ${id} stopped: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => this.active.delete(id));
    this.active.set(id, p);
  }

  private checkStarter(row: MigrationRowDb): void {
    if (!isWorkspaceAdmin(this.d.workspaceRole(row.started_by)))
      throw new ApiError(
        "forbidden",
        "The person who started the migration is no longer an organization admin.",
      );
  }

  private checkCancel(id: string): void {
    if (this.cancelling.has(id)) throw new Cancelled();
  }

  private async drive(id: string): Promise<void> {
    let row = this.row(id) as MigrationRowDb;
    const advance = (state: State) => {
      this.update(id, { state });
      row = this.row(id) as MigrationRowDb;
    };
    try {
      this.checkStarter(row);
      // A disconnected or legacy guest may still be writing after a timeout. Stop
      // the staging sandbox before replaying any part of a previous copy.
      if (row.state === "copying") {
        const target = this.staging(row);
        this.step(row.id, "Preparing a clean copy");
        await this.d.resetStaging(target);
        this.update(id, { report: null });
        this.checkCancel(id);
        await this.pausing(row);
        row = this.row(id) as MigrationRowDb;
      }
      if (row.state === "planning") {
        await this.creating(row);
        row = this.row(id) as MigrationRowDb;
      }
      if (row.state === "creating") {
        await this.creating(row);
        row = this.row(id) as MigrationRowDb;
      }
      this.checkCancel(id);
      if (row.state === "pausing") {
        await this.pausing(row);
        advance("copying");
      }
      this.checkCancel(id);
      if (row.state === "copying") {
        // A copy cut short by a restart starts again with the old space paused.
        if (!this.progress(row).paused) await this.pausing(row);
        await this.copying(row);
        await this.resumeSource(row);
        advance("installing");
      }
      this.checkCancel(id);
      if (row.state === "installing") {
        await this.installing(row);
        advance("starting");
      }
      this.checkCancel(id);
      if (row.state === "starting") {
        this.checkStarter(row);
        await this.starting(row);
        this.update(id, { state: "done", finished_at: this.clock().toISOString() }, { step: null });
        this.record(id, "space.migration_finished", "success");
      }
    } catch (e) {
      if (e instanceof Cancelled || this.cancelling.has(id)) return;
      // An audit sink failure after publication must never make a live target deletable.
      const latest = this.row(id) as MigrationRowDb;
      if (latest.state === "done") throw e;
      await this.fail(latest, e);
    }
  }

  private async fail(row: MigrationRowDb, e: unknown): Promise<void> {
    const error = e instanceof Error ? e.message : String(e);
    await this.resumeSource(row).catch(() => undefined);
    const failedIn = row.state === "failed" ? (this.progress(row).failedIn ?? "creating") : row.state;
    this.update(
      row.id,
      { state: "failed", error, finished_at: this.clock().toISOString() },
      {
        failedIn,
        step:
          !this.progress(row).cleanupFailed && failedIn === "copying"
            ? "Retry starts the copy over in this space."
            : null,
      },
    );
    this.record(row.id, "space.migration_failed", "failure", error);
  }

  private async resumeSource(row: MigrationRowDb): Promise<void> {
    const current = this.row(row.id) as MigrationRowDb;
    if (!this.progress(current).paused) return;
    if (this.d.store.get(row.from_space)) this.d.jobs(row.from_space).resume();
    this.update(row.id, {}, { paused: false });
  }

  /** `space.migration_*` in both spaces, with the plan's options (never file names or secret values). */
  private record(
    id: string,
    action: "space.migration_started" | "space.migration_finished" | "space.migration_failed",
    outcome: "success" | "failure",
    reason?: string,
  ): void {
    const r = this.row(id) as MigrationRowDb;
    const { input, plan } = this.stored(r);
    const details = {
      migration: id,
      from: r.from_space,
      to: r.to_space,
      runtime: input.target.runtime,
      work: input.options.work,
      homes: input.options.homes?.length ?? plan.homes.length,
      leaveOutRebuildable: input.options.leaveOutRebuildable,
      organizationSecrets: input.options.organizationSecrets?.length ?? plan.organizationSecrets.length,
      handOver: input.options.handOver,
      archiveSource: input.options.archiveSource === true,
    };
    for (const space of [r.from_space, r.to_space]) {
      if (!space) continue;
      this.d.audit.record({
        actor: { type: "person", id: r.started_by, via: "session" },
        action,
        outcome,
        ...(reason ? { reason } : {}),
        target: { type: "space", id: space, name: this.d.store.get(space)?.name, space },
        context: { space },
        details,
      });
    }
  }

  private principal(row: MigrationRowDb): Principal {
    return { caller: "session", personId: row.started_by, spaces: "all", origin: "internal" };
  }

  private async callAs<T>(row: MigrationRowDb, tool: string, input: unknown, space?: string): Promise<T> {
    return (await this.d.call({
      principal: this.principal(row),
      tool,
      ...(tool === "spaces.create"
        ? { onSpaceCreated: (id: string) => this.update(row.id, { to_space: id }, { stagingId: id }) }
        : {}),
      input,
      ...(space ? { space } : {}),
    })) as T;
  }

  private target(row: MigrationRowDb): SpaceRecord {
    const current = this.row(row.id) as MigrationRowDb;
    const target = current.to_space ? this.d.store.get(current.to_space) : undefined;
    if (!target) throw new ApiError("not_found", "The new space is gone. Start the migration again.");
    return target;
  }

  private async waitRunning(space: SpaceRecord, id: string): Promise<void> {
    if (runsOnHost(space)) return;
    const end = Date.now() + (this.d.startTimeoutMs ?? 120_000);
    while (Date.now() < end) {
      this.checkCancel(id);
      if (this.d.status(space.id) === "crashed")
        throw new ApiError("unavailable", "The new space failed to start. Retry to start it again.");
      if (this.d.status(space.id) === "running" && this.d.agent(space.id)?.connected) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new ApiError(
      "unavailable",
      `${space.name} didn't start in time. Check its Runtime settings, then retry.`,
    );
  }

  /** Makes the new space, as the New space dialog would. */
  private async creating(row: MigrationRowDb): Promise<void> {
    const { input } = this.stored(row);
    if (row.state === "planning")
      this.update(row.id, { state: "creating" }, { step: "Making the new space" });
    const current = this.row(row.id) as MigrationRowDb;
    if (!current.to_space) {
      const source = this.d.store.require(row.from_space);
      const t = input.target;
      const resources = runsOnHost(source)
        ? t.resources
        : {
            vcpus: source.resources.vcpus,
            memoryMiB: source.resources.memoryMiB,
            diskGiB: source.resources.diskGiB,
            ...(t.runtime === "vm" && source.sandbox === "vm" && source.resources.gpu !== undefined
              ? { gpu: source.resources.gpu }
              : {}),
            ...t.resources,
          };
      const created = await this.callAs<{ id: string }>(row, "spaces.create", {
        name: t.name,
        ...(t.icon ? { icon: t.icon } : {}),
        ...(t.nodeId ? { nodeId: t.nodeId } : {}),
        runtime: t.runtime,
        ...(t.runtime === "host" ? { hostRisksAccepted: true } : {}),
        ...(t.runtime === "host" ? {} : { resources }),
        ...(t.runtime !== "host" && !runsOnHost(source) ? { networkPolicy: source.networkPolicy } : {}),
      });
      if (this.row(row.id)?.to_space !== created.id)
        throw new ApiError("conflict", "The new space was not linked to the migration.");
    } else if (row.state === "creating" && this.d.status(current.to_space) !== "running") {
      await this.d.resetStaging(this.staging(current));
    }
    await this.waitRunning(this.target(row), row.id);
    this.update(row.id, { state: "pausing" }, { step: "Pausing the old space" });
  }

  /** New jobs wait; running ones finish, or are stopped when the admin said so (§4, "Consistency"). */
  private async pausing(row: MigrationRowDb): Promise<void> {
    const { input, plan } = this.stored(row);
    const jobs = this.d.jobs(row.from_space);
    jobs.pause();
    this.update(row.id, {}, { paused: true, step: `Pausing ${plan.source.name}` });
    if (jobs.runningTurns() > 0 && input.options.stopRunningJobs) await jobs.interruptAll();
    while (jobs.runningTurns() > 0) {
      this.checkCancel(row.id);
      this.step(row.id, `Waiting for ${plural(jobs.runningTurns(), "running job")} to finish`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /** Copies the space's rows and folders, the old space paused (§4). */
  private async copying(row: MigrationRowDb): Promise<void> {
    const { input, plan } = this.stored(row);
    const o = input.options;
    const id = row.id;
    const source = this.d.store.require(row.from_space);
    const target = this.target(row);
    await this.waitRunning(target, row.id);
    const from = this.d.spaceDb(source.id);
    const to = this.d.spaceDb(target.id);
    const report = this.report(row);

    this.step(row.id, "Copying settings and secrets");
    copySettings(from, to);
    copyWebSettings(from, to);
    const sealed = copySecrets(from, to, { from: source.id, to: target.id }, this.d.nodeKey());
    copySkillRevisions(from, to);
    const state = copyProgramState(from, to);
    copyIntegrations(from, to);
    report.set(
      "secrets",
      `${plural(sealed.secrets, "secret")} and ${plural(sealed.variables, "variable")} sealed again for the new space.`,
    );
    report.set("program_state", `${plural(state, "value")} copied.`);

    // Extensions write their resources into /space, so they go in before the old space's files land over them:
    // what the space changed in them comes with its files.
    this.step(row.id, "Installing extensions");
    await this.installExtensions(row, from, target, report);

    const sourceEnds = this.sourceEnds(source);
    const targetEnds = this.targetEnds(target);
    const observed: Observed = { worktrees: [], absoluteLinks: [] };
    const roots: CopiedRoot[] = [];
    const repos: { root: CopiedRoot; worktree: Observed["worktrees"][number] }[] = [];

    const transfer = async (label: string, a: FolderEnd, b: FolderEnd, rules: PackRules, owner = "") => {
      this.checkCancel(row.id);
      this.checkStarter(row);
      this.step(row.id, `Copying ${label}`);
      const root = { from: a.seenAs, to: b.seenAs, owner };
      roots.push(root);
      const seen: Observed = { worktrees: [], absoluteLinks: [] };
      const controller = new AbortController();
      this.transfers.set(id, controller);
      const { signal } = controller;
      const input = a.read(rules, owner, signal);
      // The two sandboxes have identical paths. No gitdir or symlink rewriting.
      const stream = runsOnHost(source) || runsOnHost(target) ? observe(input, seen) : input;
      const progress = (detail: string) => {
        this.checkStarter(row);
        this.step(id, detail);
      };
      async function* measured() {
        let bytes = 0,
          last = 0;
        for await (const piece of stream) {
          signal.throwIfAborted();
          bytes += piece.byteLength;
          yield piece;
          if (Date.now() - last >= 1000) {
            progress(`Copying ${label} (${formatBytes(bytes)} streamed)`);
            last = Date.now();
          }
        }
        progress(`Finishing ${label} (${formatBytes(bytes)} streamed)`);
      }
      let counts: UnpackCounts;
      try {
        counts = await b.write(measured(), signal, (count) =>
          progress(`Unpacking ${label} (${count} entries processed)`),
        );
        signal.throwIfAborted();
      } finally {
        this.transfers.delete(id);
      }
      observed.absoluteLinks.push(...seen.absoluteLinks);
      for (const worktree of seen.worktrees) repos.push({ root, worktree });
      return counts;
    };

    // Members' files keep their owners: their Linux users are made in the new space first (guest-agent.md §4).
    await this.ensureUsers(
      target,
      plan.homes.map((h) => h.personId).concat(this.d.store.members(source.id).map((m) => m.personId)),
    );

    const spaceCounts = await transfer("/space", sourceEnds.space, targetEnds.space, {
      exclude: spaceExclusions(),
      leaveOutRebuildable: false,
    });
    this.copyAutomationFiles(source, target);
    report.set(
      "space_files",
      `${plural(spaceCounts.files, "file")} copied; the indexes are rebuilt from them.`,
    );

    if (o.work) {
      const c = await transfer("/work", sourceEnds.work, targetEnds.work, {
        exclude: [],
        leaveOutRebuildable: o.leaveOutRebuildable,
      });
      report.set(
        "work",
        `${plural(c.files, "file")} copied.${o.leaveOutRebuildable && plan.bytes.rebuildable > 0 ? " Folders that can be rebuilt were left out: rebuild them (install dependencies again) in the new space." : ""}`,
      );
    }
    let homes = 0;
    for (const h of plan.homes.filter((h) => (o.homes ? o.homes.includes(h.personId) : true))) {
      const user = this.d.linuxUser(h.personId);
      await transfer(
        `${h.name}'s home`,
        sourceEnds.home(user),
        targetEnds.home(user),
        {
          exclude: homeExclusions(),
          leaveOutRebuildable: o.leaveOutRebuildable,
        },
        user,
      );
      homes += 1;
    }
    if (plan.homes.length > 0)
      report.set("homes", `${plural(homes, "home")} copied, without sign-ins, sessions or caches.`);

    this.step(row.id, "Repairing git worktrees");
    await this.repairWorktrees(target, roots, repos, report);
    const moved = roots.filter((r) => r.from !== r.to);
    const stale = observed.absoluteLinks.filter((l) =>
      moved.some((r) => l.target === r.from || l.target.startsWith(`${r.from}/`)),
    );
    for (const l of stale.slice(0, 20))
      report.warn({ kind: "link", text: `The link ${l.path} points into the old space (${l.target}).` });
    if (stale.length > 20)
      report.warn({ kind: "link", text: `${stale.length - 20} more links point into the old space.` });
    this.saveReport(row, report);
  }

  /** The automation files, each turned off: a schedule or webhook never runs in both spaces (§1.1). */
  private copyAutomationFiles(source: SpaceRecord, target: SpaceRecord): void {
    const from = join(this.d.layout.folder(source.id), "automations");
    if (!existsSync(from)) return;
    const to = join(this.d.layout.folder(target.id), "automations");
    mkdirSync(to, { recursive: true });
    for (const e of readdirSync(from, { withFileTypes: true })) {
      if (!e.isFile()) continue;
      const text = readFileSync(join(from, e.name), "utf8");
      const out = e.name.endsWith(".toml") ? setEnabledInText(text, false) : text;
      const tmp = join(to, `.${e.name}.migrating`);
      writeFileSync(tmp, out);
      renameSync(tmp, join(to, e.name));
    }
  }

  private async ensureUsers(target: SpaceRecord, people: string[]): Promise<void> {
    if (runsOnHost(target)) return;
    const agent = this.requireAgent(target);
    const db = this.d.spaceDb(target.id);
    for (const personId of new Set(people)) {
      const user = this.d.linuxUser(personId);
      const { uid } = linuxUserFor(db, personId, user);
      await agent.ensureUser({ user, uid, displayName: this.d.personName(personId) });
    }
  }

  /**
   * Where the path to `/work` (or a home) changed, worktrees keep the old absolute paths in `gitdir` files:
   * `git worktree repair` with each linked worktree's new path rewrites both sides (§4, "Paths").
   */
  private async repairWorktrees(
    target: SpaceRecord,
    roots: CopiedRoot[],
    repos: { root: CopiedRoot; worktree: Observed["worktrees"][number] }[],
    report: ReportBuilder,
  ): Promise<void> {
    const byRepo = new Map<string, { owner: string; paths: string[] }>();
    for (const { root: repoRoot, worktree: w } of repos) {
      // The gitdir names the linked worktree's old absolute path, in whichever copied folder it was.
      const linked = w.gitdir.replace(/[\\/]\.git$/, "");
      const root = roots.find((r) => linked === r.from || linked.startsWith(`${r.from}/`));
      if (!root || (root.from === root.to && repoRoot.from === repoRoot.to)) continue;
      const repoPath = w.repo ? posix.join(repoRoot.to, w.repo) : repoRoot.to;
      const entry = byRepo.get(repoPath) ?? { owner: w.owner || repoRoot.owner, paths: [] };
      entry.paths.push(root.to + linked.slice(root.from.length));
      byRepo.set(repoPath, entry);
    }
    if (byRepo.size === 0 || !this.d.repairWorktrees) return;
    let repaired = 0;
    for (const [repo, entry] of byRepo) {
      const code = await this.d
        .repairWorktrees(target.id, { user: entry.owner || "space-runner", cwd: repo, paths: entry.paths })
        .catch(() => -1);
      if (code === 0) repaired += 1;
      else
        report.warn({
          kind: "link",
          text: `The worktrees of ${repo} couldn't be repaired: run git worktree repair there.`,
        });
    }
    if (repaired > 0)
      report.note(
        "work",
        ` ${plural(repaired, "repository", "repositories")} with linked worktrees repaired.`,
      );
  }

  private async installExtensions(
    row: MigrationRowDb,
    from: Database,
    target: SpaceRecord,
    report: ReportBuilder,
  ): Promise<void> {
    const rows = from.all<{ extension_id: string; version: string; source: string }>(
      "select extension_id, version, source from extensions_installed",
    );
    if (rows.length === 0) return;
    const have = new Set(
      this.d
        .spaceDb(target.id)
        .all<{ extension_id: string }>("select extension_id from extensions_installed")
        .map((r) => r.extension_id),
    );
    let installed = 0;
    for (const r of rows) {
      if (have.has(r.extension_id)) {
        installed += 1;
        continue;
      }
      const origin = JSON.parse(r.source) as { from?: Record<string, unknown> };
      const fromSource = origin.from ?? {};
      const kind = fromSource.kind;
      const source =
        kind === "marketplace" || kind === "catalogue" ? { ...fromSource, version: r.version } : fromSource;
      const problem =
        kind === "upload"
          ? "it was uploaded, and the package isn't kept"
          : (this.d.extensionProblem?.(fromSource) ?? null);
      if (problem) {
        report.warn({
          kind: "not_installed",
          text: `The extension ${r.extension_id} wasn't installed: ${problem}.`,
        });
        continue;
      }
      try {
        await this.callAs(row, "extensions.install", { source }, target.id);
        installed += 1;
      } catch (e) {
        report.warn({
          kind: "not_installed",
          text: `The extension ${r.extension_id} wasn't installed: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    report.set("extensions", `${plural(installed, "extension")} of ${rows.length} installed again.`);
  }

  /** Harnesses, apps, connections, folders and the organization's secrets (§1.1). */
  private async installing(row: MigrationRowDb): Promise<void> {
    const { input, plan } = this.stored(row);
    const source = this.d.store.require(row.from_space);
    const target = this.target(row);
    await this.waitRunning(target, row.id);
    const from = this.d.spaceDb(source.id);
    const to = this.d.spaceDb(target.id);
    const report = this.report(row);

    // Harnesses: installed again, never copied (the new space may be another platform).
    const harnesses = from.all<{ harness: string; version: string }>(
      "select harness, version from harness_installs",
    );
    const installed = new Map(
      to
        .all<{ harness: string; version: string }>("select harness, version from harness_installs")
        .map((r) => [r.harness, r.version]),
    );
    let harnessCount = 0;
    for (const h of harnesses) {
      this.checkCancel(row.id);
      const entry = findHarness(h.harness);
      if (!entry) {
        report.warn({
          kind: "not_installed",
          text: `${h.harness} isn't in this server's catalogue and wasn't installed.`,
        });
        continue;
      }
      if (!installed.has(h.harness)) {
        this.step(row.id, `Installing ${entry.label}`);
        try {
          await this.callAs(row, "harnesses.install", { harness: h.harness }, target.id);
        } catch (e) {
          report.warn({
            kind: "not_installed",
            text: `${entry.label} wasn't installed: ${e instanceof Error ? e.message : String(e)}`,
          });
          continue;
        }
      }
      harnessCount += 1;
      const now = to.get<{ version: string }>("select version from harness_installs where harness = ?", [
        h.harness,
      ])?.version;
      if (now && now !== h.version)
        report.warn({
          kind: "not_installed",
          text: `${entry.label} is at ${now} in the new space: ${h.version}, the old space's version, is no longer what this server installs.`,
        });
    }
    if (harnesses.length > 0)
      report.set(
        "harnesses",
        `${plural(harnessCount, "harness", "harnesses")} of ${harnesses.length} installed again.`,
      );

    // Apps: the folders came with /space; each is installed again with its database and people's values.
    const apps = from.all<{ id: string; grants: string; enabled: number }>(
      "select id, grants, enabled from apps",
    );
    let appCount = 0;
    for (const app of apps) {
      this.checkCancel(row.id);
      this.step(row.id, `Installing the app ${app.id}`);
      try {
        const sourceDb = this.d.appDatabasePath(source.id, app.id);
        const targetDb = this.d.appDatabasePath(target.id, app.id);
        if (existsSync(sourceDb) && !existsSync(targetDb)) {
          mkdirSync(join(targetDb, ".."), { recursive: true });
          copyDatabaseFile(sourceDb, targetDb);
        }
        let answer = await this.callAs<{ status: string; manifestHash: string }>(
          row,
          "apps.install",
          { appId: app.id },
          target.id,
        );
        if (answer.status === "needs_approval")
          answer = await this.callAs(
            row,
            "apps.install",
            { appId: app.id, approvedHash: answer.manifestHash },
            target.id,
          );
        to.run("update apps set grants = ?, enabled = ? where id = ?", [app.grants, app.enabled, app.id]);
        copyAppPersonStorage(from, to, app.id);
        copyAppHomes(from, to, app.id);
        appCount += 1;
      } catch (e) {
        report.warn({
          kind: "not_installed",
          text: `The app ${app.id} wasn't installed: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    if (apps.length > 0) report.set("apps", `${plural(appCount, "app")} of ${apps.length} installed again.`);

    // Automations arrived turned off; the table follows the files.
    this.d.automations(target.id).sync();
    const automations = this.d.automations(source.id).list();
    if (automations.length > 0)
      report.set(
        "automations",
        input.options.handOver
          ? `${plural(automations.length, "automation")} copied, handed over at the end.`
          : `${plural(automations.length, "automation")} copied, turned off.`,
      );

    // Shared folders, once the share check passes here (space-runtime.md §5).
    if (!runsOnHost(source) && !runsOnHost(target)) {
      const have = new Set(this.d.folders.list(target.id).map((f) => f.hostPath));
      for (const f of this.d.folders.list(source.id)) {
        if (have.has(f.hostPath)) continue;
        this.step(row.id, `Sharing ${f.hostPath}`);
        try {
          await this.d.folders.add(
            target.id,
            { hostPath: f.hostPath, mountName: f.mountName, mode: f.mode },
            row.started_by,
          );
        } catch (e) {
          report.warn({
            kind: "dropped",
            text: `${f.hostPath} wasn't shared with the new space: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }
      await this.waitRunning(target, row.id);
    }

    // The organization's secrets the old space had, less the ones the admin unticked.
    const chosen = new Set(
      plan.organizationSecrets
        .filter((s) =>
          input.options.organizationSecrets ? input.options.organizationSecrets.includes(s.id) : true,
        )
        .map((s) => s.id),
    );
    for (const s of this.d.cluster.all<{ id: string; space_ids: string }>(
      "select id, space_ids from workspace_secrets",
    )) {
      if (!chosen.has(s.id)) continue;
      const ids = JSON.parse(s.space_ids) as string[];
      if (!ids.includes(target.id))
        this.d.cluster.run("update workspace_secrets set space_ids = ? where id = ?", [
          JSON.stringify([...ids, target.id]),
          s.id,
        ]);
    }
    this.saveReport(row, report);
  }

  /** Applies the environment, hands over if asked, adds the members and writes the record (§5, §6). */
  private async starting(row: MigrationRowDb): Promise<void> {
    const { input, plan } = this.stored(row);
    const source = this.d.store.require(row.from_space);
    const target = this.target(row);
    const report = this.report(row);
    this.step(row.id, "Starting the new space");
    this.d.envChanged(target.id);

    const integrations = this.d
      .spaceDb(source.id)
      .all<{ id: string; state: string }>("select id, state from integrations");
    const automations = this.d.automations(source.id).list();
    const rollback: (() => unknown)[] = [];
    try {
      if (input.options.handOver) {
        this.step(row.id, "Handing over automations and integrations");
        const actor = { type: "person" as const, id: row.started_by, via: "session" as const };
        const targetAutomations = new Map(
          this.d
            .automations(target.id)
            .list()
            .map((a) => [a.file, a]),
        );
        for (const a of automations) {
          if (!a.enabled) continue;
          const copy = targetAutomations.get(a.file);
          if (!copy) throw new ApiError("conflict", "An automation is missing in the new space.");
          rollback.push(() => this.d.automations(source.id).setEnabled(a.id, true, actor));
          this.d.automations(source.id).setEnabled(a.id, false, actor);
          rollback.push(() => this.d.automations(target.id).setEnabled(copy.id, false, actor));
          this.d.automations(target.id).setEnabled(copy.id, true, actor);
        }
        for (const i of integrations) {
          if (i.state === "disabled") continue;
          rollback.push(() => this.d.integrations.setEnabled(source.id, i.id, true));
          await this.d.integrations.setEnabled(source.id, i.id, false);
          rollback.push(() => this.d.integrations.setEnabled(target.id, i.id, false));
          await this.d.integrations.setEnabled(target.id, i.id, true);
        }
      }
      if (integrations.length > 0)
        report.set(
          "integrations",
          `${plural(integrations.length, "connection")} copied with their settings and secrets, ${input.options.handOver ? "handed over" : "turned off"}.`,
        );

      this.checkStarter(row);
      // Members: nobody else is added until now (§6). A local space takes organization admins only.
      this.step(row.id, "Adding the members");
      const notMembers = new Set(plan.notMembers.map((p) => p.personId));
      for (const m of this.d.store.members(source.id)) {
        if (notMembers.has(m.personId) || m.personId === row.started_by) continue;
        const role = this.d.workspaceRole(m.personId);
        if (role && isWorkspaceAdmin(role) && m.role === "admin") continue;
        try {
          if (target.kind === "local" && !(role && isWorkspaceAdmin(role))) continue;
          this.d.store.setMember(target.id, m.personId, m.role as SpaceRole, row.started_by);
        } catch (e) {
          report.warn({
            kind: "not_member",
            text: `${this.d.personName(m.personId)} wasn't added: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }
      const starter = this.d.store.members(source.id).find((m) => m.personId === row.started_by);
      if (starter && starter.role !== "admin") {
        // The admin who started it is an organization admin, an admin of every space anyway.
      }

      const at = this.clock().toISOString();
      const finalReport = report.build();
      const write = (db: Database, key: string, value: unknown) =>
        db.run(
          "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
          [key, JSON.stringify(value)],
        );
      write(this.d.spaceDb(target.id), MIGRATED_FROM_KEY, {
        spaceId: source.id,
        name: source.name,
        at,
        by: row.started_by,
        migrationId: row.id,
        report: finalReport,
      } satisfies migrationTools.MigratedFrom);
      write(this.d.spaceDb(source.id), MIGRATED_TO_KEY, {
        spaceId: target.id,
        name: target.name,
        at,
        migrationId: row.id,
      } satisfies migrationTools.MigratedTo);
      this.update(row.id, { report: JSON.stringify(finalReport) });
      if (input.options.archiveSource) await this.archiveSource(row, finalReport);
    } catch (error) {
      let incomplete = false;
      for (const undo of rollback.reverse()) {
        try {
          await undo();
        } catch {
          incomplete = true;
        }
      }
      if (incomplete)
        throw new ApiError(
          "conflict",
          "Handing over failed. Check automations and integrations in the original space before retrying.",
        );
      throw error;
    }
  }

  /**
   * The last step of a switch (`archiveSource`, space-migration.md §5.1): the old space is archived once everything
   * else is done, so a failure anywhere before leaves it running as it was. An archive that fails doesn't fail the
   * migration: the new space is ready, and the report says the old one is still there to archive by hand.
   */
  private async archiveSource(row: MigrationRowDb, report: migrationTools.MigrationReport): Promise<void> {
    const source = this.d.store.get(row.from_space);
    if (!source || source.archivedAt) return;
    this.step(row.id, `Archiving ${source.name}`);
    try {
      await this.callAs(row, "spaces.archive", {}, source.id);
    } catch (e) {
      const warned: migrationTools.MigrationReport = {
        ...report,
        warnings: [
          ...report.warnings,
          {
            kind: "not_applied",
            text: `${source.name} wasn't archived (${e instanceof Error ? e.message : String(e)}). It is still running: archive it from its settings when you are ready.`,
          },
        ],
      };
      this.update(row.id, { report: JSON.stringify(warned) });
      const db = this.d.spaceDb(this.target(row).id);
      const from = db.get<{ value: string }>("select value from space_settings where key = ?", [
        MIGRATED_FROM_KEY,
      ]);
      if (from) {
        const value = JSON.parse(from.value) as migrationTools.MigratedFrom;
        db.run("update space_settings set value = ? where key = ?", [
          JSON.stringify({ ...value, report: warned }),
          MIGRATED_FROM_KEY,
        ]);
      }
    }
  }

  // ---- the report (§6) ----------------------------------------------------------------------------------------

  private report(row: MigrationRowDb): ReportBuilder {
    const current = this.row(row.id) as MigrationRowDb;
    const saved = current.report ? (JSON.parse(current.report) as migrationTools.MigrationReport) : undefined;
    return new ReportBuilder(saved ?? this.stored(current).plan);
  }

  private saveReport(row: MigrationRowDb, report: ReportBuilder): void {
    this.update(row.id, { report: JSON.stringify(report.build()) });
  }
}

class Cancelled extends Error {}

/** A folder a migration copied: how the old and the new space see it, and whose it is ("" for the space). */
interface CopiedRoot {
  from: string;
  to: string;
  owner: string;
}

/** The plan's rows with what actually happened. */
class ReportBuilder {
  private readonly comes: Row[];
  private readonly stays: Row[];
  private readonly warnings: Warning[];

  constructor(from: { comesAlong: Row[]; staysBehind: Row[]; warnings: Warning[] }) {
    this.comes = from.comesAlong.map((r) => ({ ...r }));
    this.stays = from.staysBehind.map((r) => ({ ...r }));
    this.warnings = [...from.warnings];
  }

  set(id: Row["id"], detail: string): void {
    const row = this.comes.find((r) => r.id === id);
    if (row) row.detail = detail;
  }

  note(id: Row["id"], more: string): void {
    const row = this.comes.find((r) => r.id === id);
    if (row) row.detail += more;
  }

  warn(w: Warning): void {
    if (!this.warnings.some((x) => x.text === w.text)) this.warnings.push(w);
  }

  build(): migrationTools.MigrationReport {
    return { comesAlong: this.comes, staysBehind: this.stays, warnings: this.warnings };
  }
}

export { ORDER as MIGRATION_ORDER, TERMINAL as MIGRATION_TERMINAL };
