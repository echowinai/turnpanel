import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { ApiError, newId, portTools, type serviceTools } from "@turnpanel/api";
import type { HarnessProcess, ProcessSignal } from "../harnesses/types.js";
import { createRedactor } from "../secrets/redact.js";
import type { Database } from "../storage/database.js";
import {
  applyChanges,
  backoffMs,
  commandArgv,
  dependencyLoop,
  expandEnv,
  needsRestart,
  parseDefinition,
} from "./definition.js";
import { ServiceLogs } from "./logs.js";
import { type ServiceRow, ServiceStore } from "./store.js";

type ServiceDefinition = serviceTools.ServiceDefinition;
type ServiceStatus = serviceTools.ServiceStatus;
type ServiceView = serviceTools.ServiceView;
type ServiceActor = serviceTools.ServiceActor;
type PendingUpdate = {
  id: string;
  base: string;
  by: Omit<ServiceActor, "name">;
  definition: ServiceDefinition;
  proposedAt: string;
};
type HealthCheck = serviceTools.ServiceHealthCheck;
type LogLine = serviceTools.ServiceLogLine;
type Exit = { code: number | null; signal: string | null };

/** The label every service process carries in the guest agent, so a later server finds it (`service:<id>:<launchId>`). */
export const SERVICE_LABEL = "service:";
/** How long a service waits for one it depends on to be running (and healthy). */
const DEPENDENCY_WAIT_MS = 90_000;
/** How long a stop waits past SIGKILL before it gives the process up as gone. */
const KILL_WAIT_MS = 10_000;
/** Log lines are sent to open log views at most this often. */
const LOG_PUBLISH_MS = 200;
const MEMBERSHIP_CHECK_MS = 30_000;

/** Where a space's service processes run (the space's launcher), and what a later server can find of them. */
export interface ServiceProcesses {
  start(opts: {
    user: string;
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    label: string;
    /** Its secret files and proxy bindings go with it, as a job's do with the job's processes. */
    key: string;
  }): Promise<HarnessProcess>;
  /**
   * Service processes still running that an earlier server started: a VM keeps them across a server restart. Absent
   * where processes go with the server (the host).
   */
  running?(): Promise<{ procId: string; label: string; pid: number; startedAt: string }[]>;
  attach?(procId: string): Promise<HarnessProcess>;
}

/** One health check: true when it passed. It may throw, which is a failed check. */
export type HealthProbe = (
  check: HealthCheck,
  o: { user: string; cwd: string; env: Record<string, string>; timeoutMs: number },
) => Promise<boolean>;

export interface ServiceNotice {
  to: string[];
  serviceId: string;
  title: string;
  body: string;
}

export interface SupervisorDeps {
  spaceId: string;
  db: Database;
  hub: { publish(topic: `space:${string}:services`, event: unknown): void };
  /** Looked up at each use: a VM that is down has no launcher (it throws). */
  processes(): ServiceProcesses;
  /** Whether processes can run in the space now: its VM is running, or it runs on the host. */
  online(): boolean;
  /** The space's variables and secrets for a process of `user`, delivered as a program run's are (secrets.md §1). */
  prepare(o: { key: string; user: string }): Promise<{
    env: Record<string, string>;
    redact: { name: string; value: string }[];
  }>;
  /** The internal API URL and credential for a particular service launch. */
  mayActAs?(personId: string): boolean;
  personForRunAs?(shortId: string): string | undefined;
  apiEnv?(
    serviceId: string,
    launchId: string,
    personId: string | null,
  ): { TURNPANEL_URL: string; TURNPANEL_TOKEN: string };
  /** The secret values to hide in the output of a process an earlier server started. */
  redactions?(): { name: string; value: string }[];
  /** The Linux user for `runAs`: `space` or a member's short id. */
  linuxUser(runAs: string): string;
  /** Where a service starts when it doesn't say (`/work` in a VM). */
  defaultCwd: string;
  /** A folder as the space names it, as the process sees it: on the host `/work` is a folder of the space's. */
  mapPath?(path: string): string;
  /** Host folder for the services' log files. */
  logDir: string;
  probe: HealthProbe;
  notify?(n: ServiceNotice): void;
  /** A name to show for who made or changed a service. */
  actorName?(actor: Omit<ServiceActor, "name">): string | null;
  clock?: () => Date;
  /** Runs `fn` after `ms`; answers a cancel. Tests drive time with their own. */
  after?(ms: number, fn: () => void): () => void;
  log?(line: string): void;
}

interface Live {
  /** Bumped by every start, stop and delete: a callback from an older one does nothing. */
  gen: number;
  apiLaunch?: { id: string; gen: number; personId: string | null };
  proc?: HarnessProcess;
  /** When the current process started. */
  startedMs?: number;
  cancelRestart?: () => void;
  nextRestartAt?: string;
  cancelHealth?: () => void;
  cancelMembership?: () => void;
  healthFails: number;
  health: "unknown" | "healthy" | "unhealthy" | null;
  /** The process is being ended because its health check failed. */
  unhealthy?: boolean;
  /** A start in progress, which `start` waits on, and the `gen` it started under. */
  launching?: Promise<void>;
  launchingGen?: number;
}

const defaultAfter = (ms: number, fn: () => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  after: SupervisorDeps["after"] & {},
): Promise<T | "timeout"> {
  return new Promise((resolve, reject) => {
    const cancel = after(ms, () => resolve("timeout"));
    p.then(
      (v) => {
        cancel();
        resolve(v);
      },
      (e) => {
        cancel();
        reject(e);
      },
    );
  });
}

function describeExit(exit: Exit & { error?: string }): string {
  if (exit.error) return `It couldn't be started: ${exit.error}`;
  if (exit.signal) return `It was ended by ${exit.signal}.`;
  return `It exited with code ${exit.code ?? "unknown"}.`;
}

/**
 * One space's services (services.md): starts them, restarts them by their policy with backoff, checks their health,
 * starts them when the space starts, takes over the ones a VM kept running across a server restart, and stops their
 * whole process tree. Jobs never own them, so they outlive the job that made them.
 */
export class ServiceSupervisor {
  readonly store: ServiceStore;
  readonly logs: ServiceLogs;
  private readonly live = new Map<string, Live>();
  private readonly events = new EventEmitter();
  private readonly after: NonNullable<SupervisorDeps["after"]>;
  private readonly clock: () => Date;
  private booting: Promise<void> | undefined;
  private closed = false;
  private readonly pendingLines = new Map<string, LogLine[]>();
  private publishTimer: (() => void) | undefined;

  constructor(private readonly deps: SupervisorDeps) {
    this.store = new ServiceStore(deps.db);
    this.clock = deps.clock ?? (() => new Date());
    this.logs = new ServiceLogs(deps.logDir, this.clock);
    this.after = deps.after ?? defaultAfter;
    this.events.setMaxListeners(0);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Reading

  list(): ServiceView[] {
    return this.store.all().map((row) => this.view(row));
  }

  get(ref: string): ServiceView {
    return this.view(this.require(ref));
  }

  require(ref: string): ServiceRow {
    const row = this.store.get(ref) ?? this.store.byName(ref);
    if (!row) throw new ApiError("not_found", `There is no service called ${ref} in this space.`);
    return row;
  }

  private state(id: string): Live {
    let l = this.live.get(id);
    if (!l) {
      l = { gen: 0, healthFails: 0, health: null };
      this.live.set(id, l);
    }
    return l;
  }

  private authorizationRevision(row: ServiceRow): string {
    return createHash("sha256")
      .update(JSON.stringify([row.id, row.definition, row.authorization]))
      .digest("hex");
  }

  private mayLaunch(row: ServiceRow): boolean {
    return (
      row.authorization === null ||
      (row.authorization !== "pending" && this.deps.mayActAs?.(row.authorization) === true)
    );
  }

  view(row: ServiceRow): ServiceView {
    const def = parseDefinition(JSON.parse(row.definition));
    const l = this.live.get(row.id);
    const now = this.clock().getTime();
    const running = row.status === "running" && row.started_at;
    const actor = (json: string | null): ServiceActor | null => {
      if (!json) return null;
      const a = JSON.parse(json) as Omit<ServiceActor, "name">;
      return { ...a, name: this.deps.actorName?.(a) ?? null };
    };
    return {
      id: row.id,
      name: row.name,
      description: def.description ?? null,
      status: row.status,
      statusReason: row.status_reason,
      desired: row.desired,
      health: def.healthCheck ? (l?.health ?? (row.status === "running" ? "unknown" : null)) : null,
      pid: row.pid,
      startedAt: row.started_at,
      uptimeSeconds: running
        ? Math.max(0, Math.round((now - Date.parse(row.started_at as string)) / 1000))
        : null,
      restartCount: row.restart_count,
      retriesInARow: row.retries_in_a_row,
      nextRestartAt: row.status === "restarting" ? (l?.nextRestartAt ?? null) : null,
      lastExitCode: row.last_exit_code,
      lastExitSignal: row.last_exit_signal,
      lastExitAt: row.last_exit_at,
      port: def.port ?? null,
      previewPath: def.port !== undefined ? portTools.portPreviewPath(this.deps.spaceId, def.port) : null,
      user: this.deps.linuxUser(def.runAs ?? "space"),
      runAs: def.runAs ?? "space",
      authorization: {
        state: row.authorization === null ? "space" : row.authorization === "pending" ? "pending" : "member",
        personId:
          row.authorization === "pending"
            ? (this.deps.personForRunAs?.(def.runAs ?? "") ?? null)
            : row.authorization,
        revision: this.authorizationRevision(row),
      },
      createdBy: actor(row.created_by) as ServiceActor,
      createdAt: row.created_at,
      updatedBy: actor(row.updated_by),
      updatedAt: row.updated_at,
      definition: def,
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Changing

  /** Checks a definition against the space's other services: a free name, no dependency loop. */
  private checkAgainstOthers(def: ServiceDefinition, selfId: string | undefined): void {
    const others = this.store.all().filter((r) => r.id !== selfId);
    if (others.some((r) => r.name === def.name))
      throw new ApiError("conflict", `There is already a service called ${def.name} in this space.`);
    const graph = new Map(
      others.map((r) => [r.name, (JSON.parse(r.definition) as ServiceDefinition).dependsOn ?? []] as const),
    );
    const loop = dependencyLoop(def.name, def.dependsOn, graph);
    if (loop)
      throw new ApiError(
        "invalid_input",
        `Those dependencies would go round in a loop: ${loop.join(" → ")}.`,
      );
  }

  async create(
    input: unknown,
    by: Omit<ServiceActor, "name">,
    opts: { start: boolean; needsConsent?: boolean },
  ): Promise<ServiceView> {
    const def = parseDefinition(input);
    this.checkAgainstOthers(def, undefined);
    const now = this.clock().toISOString();
    const id = newId("service");
    this.store.insert({
      id,
      name: def.name,
      definition: JSON.stringify(def),
      pending_update: null,
      authorization: opts.needsConsent ? "pending" : null,
      desired: opts.start ? "running" : "stopped",
      status: "stopped",
      status_reason: opts.needsConsent
        ? "Waiting for member approval."
        : opts.start
          ? null
          : "Not started yet.",
      proc_id: null,
      pid: null,
      started_at: null,
      restart_count: 0,
      retries_in_a_row: 0,
      last_exit_code: null,
      last_exit_signal: null,
      last_exit_at: null,
      created_by: JSON.stringify(by),
      created_at: now,
      updated_by: null,
      updated_at: now,
    });
    this.changed(id);
    if (opts.start && !opts.needsConsent) await this.start(id);
    return this.get(id);
  }

  async update(
    ref: string,
    changes: Record<string, unknown>,
    by: Omit<ServiceActor, "name">,
  ): Promise<{ service: ServiceView; restarted: boolean; proposalId?: string }> {
    const row = this.require(ref);
    const before = parseDefinition(JSON.parse(row.definition));
    const after = applyChanges(before, changes);
    const member = row.authorization !== null && row.authorization !== "pending";
    if ((by.type === "director" || by.type === "job") && before.runAs !== after.runAs)
      throw new ApiError("forbidden", "An agent cannot change the service identity.");
    if ((member && by.type === "job") || (by.type === "director" && row.authorization !== "pending")) {
      if (
        !by.personId ||
        (member && by.personId !== row.authorization) ||
        !by.id ||
        by.id === "unknown" ||
        !this.deps.mayActAs?.(by.personId)
      )
        throw new ApiError(
          "forbidden",
          "Only an agent of the authorizing member can propose changes under the same identity.",
        );
      if (JSON.stringify(before) === JSON.stringify(after))
        return { service: this.get(row.id), restarted: false };
      if (row.pending_update) throw new ApiError("conflict", "A service update is already awaiting review.");
      this.validateUpdate(row, before, after);
      if (
        by.type === "director" &&
        Object.keys(changes).every((key) => ["name", "description", "restart"].includes(key))
      )
        return this.applyUpdate(row, before, after, by, row.authorization);
      const proposal: PendingUpdate = {
        id: randomUUID(),
        base: this.authorizationRevision(row),
        by,
        definition: after,
        proposedAt: this.clock().toISOString(),
      };
      this.store.update(row.id, { pending_update: JSON.stringify(proposal) });
      this.changed(row.id);
      return { service: this.get(row.id), restarted: false, proposalId: proposal.id };
    }
    if (member && (by.type !== "person" || by.personId !== row.authorization)) {
      throw new ApiError("forbidden", "Only the member who authorized this service can change its settings.");
    }
    const identityChanged = before.runAs !== after.runAs;
    const consentInvalidated = member && needsRestart(before, after);
    const authorization =
      after.runAs === "space" ? null : identityChanged || consentInvalidated ? "pending" : row.authorization;
    this.validateUpdate(row, before, after);
    return this.applyUpdate(row, before, after, by, authorization);
  }

  pendingUpdate(ref: string, personId: string): serviceTools.ServiceProposal | undefined {
    const row = this.require(ref);
    if (
      !row.pending_update ||
      (row.authorization !== null && row.authorization !== personId) ||
      !this.deps.mayActAs?.(personId)
    )
      return;
    const { base, by, definition, ...proposal } = JSON.parse(row.pending_update) as PendingUpdate;
    if (base !== this.authorizationRevision(row) || by.personId !== personId) return;
    return {
      ...proposal,
      definition,
      by: { ...by, name: this.deps.actorName?.(by) ?? null },
      requiresRestart: needsRestart(parseDefinition(JSON.parse(row.definition)), definition),
    };
  }

  async reviewUpdate(
    ref: string,
    personId: string,
    shortId: string,
    proposalId: string,
    approve: boolean,
    record: (row: ServiceRow, by: ServiceActor) => void,
  ) {
    const row = this.require(ref);
    if ((row.authorization !== null && row.authorization !== personId) || !this.deps.mayActAs?.(personId))
      throw new ApiError("forbidden", "Only the authorizing member can review this update.");
    const proposal = this.pendingUpdate(row.id, personId);
    if (!proposal || proposal.id !== proposalId)
      throw new ApiError("conflict", "This proposal is no longer current. Refresh the service.");
    if (!approve) {
      this.store.update(row.id, { pending_update: null });
      record(row, proposal.by);
      this.changed(row.id);
      return { service: this.get(row.id), restarted: false };
    }
    const before = parseDefinition(JSON.parse(row.definition));
    const after = parseDefinition(proposal.definition);
    if (
      before.runAs !== after.runAs ||
      (before.runAs ?? "space") !== (row.authorization === null ? "space" : shortId)
    )
      throw new ApiError("forbidden", "A proposal cannot change the service identity.");
    this.validateUpdate(row, before, after);
    return this.applyUpdate(
      row,
      before,
      after,
      { type: "person", id: personId, personId },
      row.authorization,
      () => record(row, proposal.by),
    );
  }

  private validateUpdate(row: ServiceRow, before: ServiceDefinition, after: ServiceDefinition) {
    this.checkAgainstOthers(after, row.id);
    if (after.name !== before.name) {
      const dependents = this.store
        .all()
        .filter((r) => (JSON.parse(r.definition) as ServiceDefinition).dependsOn?.includes(before.name));
      if (dependents.length > 0)
        throw new ApiError(
          "conflict",
          `${dependents.map((r) => r.name).join(", ")} depend on ${before.name}, so it can't be renamed. Change their dependsOn first.`,
        );
    }
  }

  private async applyUpdate(
    row: ServiceRow,
    before: ServiceDefinition,
    after: ServiceDefinition,
    by: Omit<ServiceActor, "name">,
    authorization: string | null,
    committed?: () => void,
  ) {
    this.store.update(row.id, {
      name: after.name,
      definition: JSON.stringify(after),
      authorization,
      updated_by: JSON.stringify(by),
      updated_at: this.clock().toISOString(),
    });
    committed?.();
    this.logs.system(row.id, "Its settings were changed.", after.logs);
    const live = this.live.get(row.id);
    const running = live?.proc !== undefined || ["starting", "restarting", "waiting"].includes(row.status);
    let restarted = false;
    if (authorization === "pending") {
      await this.halt(row.id, "Waiting for member approval.");
    } else if (running && needsRestart(before, after)) {
      await this.restart(row.id);
      restarted = true;
    } else this.changed(row.id);
    return { service: this.get(row.id), restarted };
  }

  async consent(
    ref: string,
    personId: string,
    shortId: string,
    grant: boolean,
    revision?: string,
  ): Promise<ServiceView> {
    const row = this.require(ref);
    if (!grant) {
      if (row.authorization !== personId)
        throw new ApiError("forbidden", "Only the member who authorized this service can withdraw consent.");
      this.store.update(row.id, { authorization: "pending", desired: "stopped" });
      await this.halt(row.id, "Member authorization was withdrawn.");
      return this.get(row.id);
    }
    if (!this.deps.mayActAs?.(personId))
      throw new ApiError("forbidden", "You need Manage access in this space to authorize a service.");
    if (revision !== this.authorizationRevision(row))
      throw new ApiError("conflict", "The service settings changed. Review them and try again.");
    const def = parseDefinition(JSON.parse(row.definition));
    if (
      (def.runAs && def.runAs !== "space" && def.runAs !== shortId) ||
      (row.authorization && row.authorization !== "pending" && row.authorization !== personId)
    )
      throw new ApiError("forbidden", "This service is assigned to another member.");
    this.store.update(row.id, {
      definition: JSON.stringify({ ...def, runAs: shortId }),
      authorization: personId,
    });
    if (row.desired === "running") return this.restart(row.id);
    this.setStatus(row.id, "stopped", "Member authorization granted.");
    return this.get(row.id);
  }

  /**
   * Starts a service (its dependencies first) and waits until its process started or the start failed. A failed
   * service starts again with its retries counted from zero.
   */
  async start(ref: string): Promise<ServiceView> {
    const row = this.require(ref);
    if (!this.mayLaunch(row))
      throw new ApiError("forbidden", "This service needs member approval before it can start.");
    const l = this.state(row.id);
    this.store.update(row.id, { desired: "running" });
    if (l.proc) return this.get(row.id);
    if (l.launching && l.launchingGen === l.gen) {
      await l.launching;
      return this.get(row.id);
    }
    l.cancelRestart?.();
    l.cancelRestart = undefined;
    this.store.update(row.id, { retries_in_a_row: 0 });
    await this.launchNow(row.id);
    return this.get(row.id);
  }

  async stop(ref: string): Promise<ServiceView> {
    const row = this.require(ref);
    this.store.update(row.id, { desired: "stopped" });
    await this.halt(row.id, "Stopped.");
    return this.get(row.id);
  }

  async restart(ref: string): Promise<ServiceView> {
    const row = this.require(ref);
    if (!this.mayLaunch(row))
      throw new ApiError("forbidden", "This service needs member approval before it can restart.");
    await this.halt(row.id, "Restarting.");
    this.store.update(row.id, { desired: "running", retries_in_a_row: 0 });
    const def = this.definitionOf(row.id);
    if (def) this.logs.system(row.id, "Restarted by request.", def.logs);
    await this.launchNow(row.id);
    return this.get(row.id);
  }

  async delete(ref: string): Promise<void> {
    const row = this.require(ref);
    const dependents = this.store
      .all()
      .filter(
        (r) =>
          r.id !== row.id && (JSON.parse(r.definition) as ServiceDefinition).dependsOn?.includes(row.name),
      );
    if (dependents.length > 0)
      throw new ApiError(
        "conflict",
        `${dependents.map((r) => r.name).join(", ")} depend on ${row.name}. Delete them or change their dependsOn first.`,
      );
    await this.halt(row.id, "Deleted.");
    this.store.delete(row.id);
    this.live.delete(row.id);
    this.logs.remove(row.id);
    this.deps.hub.publish(`space:${this.deps.spaceId}:services`, {
      type: "service.changed",
      serviceId: row.id,
    });
  }

  /** Recent log lines. */
  tail(ref: string, lines: number, grep?: string): { lines: LogLine[]; truncated: boolean } {
    return this.logs.tail(this.require(ref).id, lines, grep);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The space starting and stopping

  /**
   * The space is running: take over the service processes it still runs (a server restart), end any nobody wants,
   * and start what should run. `boot` is a start of the space itself (or of TurnPanel, where processes run on the
   * host): every service with startOnBoot that nobody stopped starts. Otherwise (this server took over a VM that kept
   * running) a service meant to be running that isn't any more is started again whatever its startOnBoot.
   */
  reconcile(mode: "boot" | "adopt"): Promise<void> {
    const run = async () => {
      if (this.closed || !this.deps.online()) return;
      const adopted = await this.adoptSurvivors();
      for (const row of this.store.all()) {
        const l = this.state(row.id);
        if (adopted.has(row.id) || l.proc || (l.launching && l.launchingGen === l.gen) || l.cancelRestart)
          continue;
        const def = this.definitionOf(row.id);
        if (!def) continue;
        // Asked to start while the space was down, or meant to be up when the last server stopped watching it.
        const pending = ["waiting", "starting"].includes(row.status);
        const wasUp = ["running", "restarting", "stopping"].includes(row.status);
        const wanted = row.desired === "running" && (pending || (mode === "boot" ? def.startOnBoot : wasUp));
        if (wanted) {
          this.store.update(row.id, { retries_in_a_row: 0 });
          void this.launchNow(row.id).catch((e) =>
            this.deps.log?.(`Service ${row.name}: ${(e as Error).message}`),
          );
        } else if (row.status !== "stopped" && row.status !== "failed") {
          this.setStatus(
            row.id,
            "stopped",
            def.startOnBoot ? "Stopped." : "It doesn't start with the space.",
            {
              pid: null,
              proc_id: null,
              started_at: null,
            },
          );
        }
      }
    };
    const previous = this.booting ?? Promise.resolve();
    const next = previous.then(run, run);
    this.booting = next.catch(() => undefined);
    return next;
  }

  private async adoptSurvivors(): Promise<Set<string>> {
    const adopted = new Set<string>();
    let processes: ServiceProcesses;
    try {
      processes = this.deps.processes();
    } catch {
      return adopted;
    }
    if (!processes.running || !processes.attach) return adopted;
    let survivors: Awaited<ReturnType<NonNullable<ServiceProcesses["running"]>>> = [];
    try {
      survivors = await processes.running();
    } catch (e) {
      this.deps.log?.(`Couldn't list the services still running: ${(e as Error).message}`);
      return adopted;
    }
    for (const s of survivors) {
      if (!s.label.startsWith(SERVICE_LABEL)) continue;
      const [id, launchId, personId = null] = s.label.slice(SERVICE_LABEL.length).split(":");
      if (!id) continue;
      const row = this.store.get(id);
      const l = row ? this.state(id) : undefined;
      if (l?.proc) {
        adopted.add(id);
        continue;
      }
      try {
        const proc = await processes.attach(s.procId);
        if (
          !row ||
          row.desired === "stopped" ||
          !l ||
          !this.mayLaunch(row) ||
          row.authorization !== personId
        ) {
          // Deleted or stopped while this server was away: nothing may be left of it.
          await proc.signal("SIGKILL").catch(() => {});
          continue;
        }
        const def = this.definitionOf(id);
        if (!def) continue;
        l.gen++;
        l.proc = proc;
        const apiEnv = launchId && this.deps.apiEnv?.(id, launchId, row.authorization);
        if (apiEnv && launchId) l.apiLaunch = { id: launchId, gen: l.gen, personId: row.authorization };
        const startedAt = row.started_at ?? s.startedAt;
        l.startedMs = Date.parse(startedAt) || this.clock().getTime();
        l.healthFails = 0;
        l.health = def.healthCheck ? "unknown" : null;
        this.setStatus(id, "running", null, { pid: s.pid, proc_id: s.procId, started_at: startedAt });
        this.logs.system(id, "TurnPanel took it over again after restarting.", def.logs);
        const redact = [...(this.deps.redactions?.() ?? [])];
        if (apiEnv) redact.push({ name: "TURNPANEL_TOKEN", value: apiEnv.TURNPANEL_TOKEN });
        this.monitor(id, l.gen, proc, def, redact, {
          user: this.deps.linuxUser(def.runAs ?? "space"),
          cwd: this.cwdOf(def),
          env: apiEnv || {},
        });
        adopted.add(id);
      } catch (e) {
        this.deps.log?.(`Couldn't take over service ${row?.name ?? id}: ${(e as Error).message}`);
      }
    }
    return adopted;
  }

  /** Whether a request belongs to the current launch, including requests made while it starts. */
  apiLaunchIdentity(serviceId: string, launchId: string): string | null | false {
    const live = this.live.get(serviceId);
    if (
      !(
        !this.closed &&
        live?.apiLaunch?.id === launchId &&
        live.apiLaunch.gen === live.gen &&
        this.deps.online()
      )
    )
      return false;
    const row = this.store.get(serviceId);
    return row && row.authorization === live.apiLaunch.personId && this.mayLaunch(row)
      ? row.authorization
      : false;
  }

  /** The space stopped (or is restarting): what ran in it is gone, and starts again with it. */
  spaceStopped(): void {
    for (const row of this.store.all()) {
      const l = this.state(row.id);
      l.gen++;
      l.cancelRestart?.();
      l.cancelRestart = undefined;
      l.cancelMembership?.();
      l.cancelHealth?.();
      l.cancelHealth = undefined;
      const had = l.proc !== undefined || !["stopped", "failed"].includes(row.status);
      l.proc = undefined;
      l.health = null;
      if (had) this.spaceGone(row.id);
    }
  }

  /**
   * Stops supervising. `stopProcesses` ends every service's process tree too (processes on the host, which don't
   * outlive the server); otherwise a VM keeps them running for the next server to take over.
   */
  async close(opts: { stopProcesses: boolean }): Promise<void> {
    this.closed = true;
    this.publishTimer?.();
    this.flushLines();
    const halts: Promise<void>[] = [];
    for (const [id, l] of this.live) {
      l.cancelRestart?.();
      l.cancelMembership?.();
      l.cancelHealth?.();
      if (opts.stopProcesses && l.proc) halts.push(this.halt(id, "TurnPanel stopped."));
      else l.gen++;
    }
    await Promise.all(halts);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Running one

  private cwdOf(def: ServiceDefinition): string {
    const cwd = def.cwd ?? this.deps.defaultCwd;
    return this.deps.mapPath ? this.deps.mapPath(cwd) : cwd;
  }

  private definitionOf(id: string): ServiceDefinition | undefined {
    const row = this.store.get(id);
    if (!row) return undefined;
    try {
      return parseDefinition(JSON.parse(row.definition));
    } catch {
      return undefined;
    }
  }

  /** What ran in the space went with it: a service that starts on boot waits for it, the rest are stopped. */
  private spaceGone(id: string): void {
    const row = this.store.get(id);
    const def = this.definitionOf(id);
    if (!row || !def) return;
    const waits = row.desired === "running" && def.startOnBoot;
    this.setStatus(
      id,
      waits ? "waiting" : "stopped",
      waits ? "Waiting for the space to start." : "The space stopped, and it doesn't start with the space.",
      { pid: null, proc_id: null, started_at: null },
    );
  }

  private changed(id: string): void {
    this.events.emit("changed", id);
    this.deps.hub.publish(`space:${this.deps.spaceId}:services`, { type: "service.changed", serviceId: id });
  }

  private setStatus(
    id: string,
    status: ServiceStatus,
    reason: string | null,
    extra: Partial<Omit<ServiceRow, "id" | "status" | "status_reason">> = {},
  ): void {
    this.store.update(id, { status, status_reason: reason, ...extra });
    this.changed(id);
  }

  private systemLine(id: string, text: string): void {
    const def = this.definitionOf(id);
    if (!def) return;
    this.queueLines(id, [this.logs.system(id, text, def.logs)]);
  }

  private queueLines(id: string, lines: LogLine[]): void {
    if (lines.length === 0 || this.closed) return;
    const list = this.pendingLines.get(id) ?? [];
    list.push(...lines);
    this.pendingLines.set(id, list);
    if (!this.publishTimer)
      this.publishTimer = this.after(LOG_PUBLISH_MS, () => {
        this.publishTimer = undefined;
        this.flushLines();
      });
  }

  private flushLines(): void {
    for (const [id, lines] of this.pendingLines)
      this.deps.hub.publish(`space:${this.deps.spaceId}:services`, {
        type: "service.log",
        serviceId: id,
        lines: lines.slice(-500),
      });
    this.pendingLines.clear();
  }

  /** Starts a launch now and waits for it; a launch already going is waited on instead. */
  private launchNow(id: string): Promise<void> {
    const l = this.state(id);
    if (l.launching && l.launchingGen === l.gen) return l.launching;
    l.gen++;
    const gen = l.gen;
    const launching = this.launch(id, gen).finally(() => {
      if (l.launching === launching) l.launching = undefined;
    });
    l.launching = launching;
    l.launchingGen = gen;
    return launching;
  }

  private async waitReady(id: string, timeoutMs: number): Promise<boolean> {
    const ready = (): boolean | undefined => {
      const row = this.store.get(id);
      if (!row) return false;
      if (row.status === "failed" || (row.status === "stopped" && row.desired === "stopped")) return false;
      if (row.status !== "running") return undefined;
      const def = this.definitionOf(id);
      if (!def?.healthCheck) return true;
      const health = this.live.get(id)?.health;
      return health === "healthy" ? true : undefined;
    };
    const now = ready();
    if (now !== undefined) return now;
    return new Promise<boolean>((resolve) => {
      const done = (v: boolean) => {
        this.events.off("changed", onChange);
        cancel();
        resolve(v);
      };
      const onChange = (changed: string) => {
        if (changed !== id) return;
        const v = ready();
        if (v !== undefined) done(v);
      };
      const cancel = this.after(timeoutMs, () => done(false));
      this.events.on("changed", onChange);
    });
  }

  private async launch(id: string, gen: number): Promise<void> {
    const l = this.state(id);
    const stale = () => this.closed || l.gen !== gen || !this.store.get(id);
    const def = this.definitionOf(id);
    const row = this.store.get(id);
    if (!def || !row || stale()) return;
    if (!this.mayLaunch(row)) {
      this.store.update(id, { desired: "stopped" });
      this.setStatus(id, "stopped", "Waiting for member approval.");
      return;
    }
    l.cancelRestart = undefined;
    l.nextRestartAt = undefined;
    if (!this.deps.online()) {
      this.setStatus(id, "waiting", "Waiting for the space to start.");
      return;
    }
    for (const dep of def.dependsOn) {
      const other = this.store.byName(dep);
      if (!other) {
        this.setStatus(id, "failed", `It depends on ${dep}, and there is no service called that.`);
        return;
      }
      const o = this.state(other.id);
      if (!o.proc && !o.launching && other.status !== "restarting") {
        this.store.update(other.id, { desired: "running", retries_in_a_row: 0 });
        void this.launchNow(other.id).catch(() => {});
      }
      this.setStatus(id, "waiting", `Waiting for ${dep} to be running.`);
      const ok = await this.waitReady(other.id, DEPENDENCY_WAIT_MS);
      if (stale()) return;
      if (!ok) {
        this.setStatus(id, "failed", `${dep} isn't running, so this didn't start. Start ${dep}, then this.`);
        this.systemLine(id, `Not started: ${dep} isn't running.`);
        return;
      }
    }
    this.setStatus(id, "starting", null);
    const user = this.deps.linuxUser(def.runAs ?? "space");
    const cwd = this.cwdOf(def);
    const launchId = randomUUID();
    const key = `${id}.${launchId}`;
    const startedMs = this.clock().getTime();
    let proc: HarnessProcess;
    let redact: { name: string; value: string }[] = [];
    let env: Record<string, string> = {};
    try {
      const prepared = await this.deps.prepare({ key, user });
      redact = prepared.redact;
      if (stale()) return;
      if (!this.mayLaunch(row)) throw new ApiError("forbidden", "Member authorization ended.");
      const apiEnv = this.deps.apiEnv?.(id, launchId, row.authorization);
      const defaults = { ...prepared.env, ...apiEnv };
      env = { ...defaults, ...expandEnv(def.env, defaults), TURNPANEL_SERVICE: def.name, ...apiEnv };
      if (apiEnv) {
        redact = [...redact, { name: "TURNPANEL_TOKEN", value: apiEnv.TURNPANEL_TOKEN }];
        l.apiLaunch = { id: launchId, gen, personId: row.authorization };
      }
      proc = await this.deps.processes().start({
        user,
        argv: commandArgv(def),
        cwd,
        env,
        label: `${SERVICE_LABEL}${id}:${launchId}${row.authorization ? `:${row.authorization}` : ""}`,
        key,
      });
    } catch (e) {
      if (l.apiLaunch?.id === launchId) l.apiLaunch = undefined;
      if (stale()) return;
      const message = e instanceof Error ? e.message : String(e);
      this.systemLine(id, `Couldn't start it: ${message}`);
      // The space went away under the start: it starts again with the space.
      if (!this.deps.online()) {
        this.setStatus(id, "waiting", "Waiting for the space to start.");
        return;
      }
      this.exited(id, gen, { code: null, signal: null, error: message }, def, startedMs);
      return;
    }
    if (stale()) {
      // Stopped or deleted while it started: it doesn't get to run.
      await proc.signal("SIGKILL").catch(() => {});
      return;
    }
    l.proc = proc;
    l.startedMs = startedMs;
    l.healthFails = 0;
    l.unhealthy = false;
    l.health = def.healthCheck ? "unknown" : null;
    this.setStatus(id, "running", null, {
      pid: proc.pid ?? null,
      proc_id: proc.procId ?? null,
      started_at: new Date(startedMs).toISOString(),
    });
    this.systemLine(id, `Started${proc.pid ? ` (PID ${proc.pid})` : ""}.`);
    this.monitor(id, gen, proc, def, redact, { user, cwd, env });
  }

  /** Reads the process's output into its log and watches its health until it exits. */
  private monitor(
    id: string,
    gen: number,
    proc: HarnessProcess,
    def: ServiceDefinition,
    redact: { name: string; value: string }[],
    probeAs: { user: string; cwd: string; env: Record<string, string> },
  ): void {
    const l = this.state(id);
    const drain = async (stream: AsyncIterable<Uint8Array>, name: "stdout" | "stderr") => {
      const decoder = new TextDecoder();
      const redactor = redact.length > 0 ? createRedactor(redact) : undefined;
      const hide = redactor ? (line: string) => redactor.redactText(line).text : undefined;
      const take = (text: string, flush = false) => {
        const retention = this.definitionOf(id)?.logs ?? def.logs;
        this.queueLines(id, this.logs.write(id, name, text, retention, flush, hide));
      };
      try {
        for await (const chunk of stream) take(decoder.decode(chunk, { stream: true }));
      } catch {
        // The output ended with the connection; the exit says what happened.
      }
      take(decoder.decode(), true);
    };
    if (def.healthCheck) this.watchHealth(id, gen, def, def.healthCheck, probeAs);
    const personId = l.apiLaunch?.personId;
    if (personId) {
      const checkMembership = () => {
        if (this.closed || l.gen !== gen || l.proc !== proc) return;
        if (this.deps.mayActAs?.(personId)) {
          l.cancelMembership = this.after(MEMBERSHIP_CHECK_MS, checkMembership);
          return;
        }
        this.store.update(id, { authorization: "pending", desired: "stopped" });
        void this.halt(id, "The member no longer has Manage access in the space.").catch((e) =>
          this.deps.log?.(`Service ${def.name}: ${(e as Error).message}`),
        );
      };
      l.cancelMembership = this.after(MEMBERSHIP_CHECK_MS, checkMembership);
    }
    void (async () => {
      const [exit] = await Promise.all([
        proc.exited.finally(() => {
          if (l.apiLaunch?.gen === gen) l.apiLaunch = undefined;
        }),
        drain(proc.stdout, "stdout"),
        drain(proc.stderr, "stderr"),
      ]);
      if (l.proc === proc) l.proc = undefined;
      if (l.gen !== gen || this.closed) return;
      this.exited(id, gen, exit, this.definitionOf(id) ?? def, l.startedMs ?? this.clock().getTime());
    })().catch((e) => this.deps.log?.(`Service ${def.name}: ${(e as Error).message}`));
  }

  private watchHealth(
    id: string,
    gen: number,
    def: ServiceDefinition,
    check: HealthCheck,
    as: { user: string; cwd: string; env: Record<string, string> },
  ): void {
    const l = this.state(id);
    const schedule = (ms: number) => {
      l.cancelHealth = this.after(ms, () => {
        void run().catch((e) =>
          this.deps.log?.(`Service ${def.name}: health check: ${(e as Error).message}`),
        );
      });
    };
    const run = async () => {
      if (l.gen !== gen || !l.proc || this.closed) return;
      let ok = false;
      try {
        const result = await withTimeout(
          this.deps.probe(check, { ...as, timeoutMs: check.timeoutSeconds * 1000 }),
          check.timeoutSeconds * 1000 + 1000,
          this.after,
        );
        ok = result === true;
      } catch {
        ok = false;
      }
      if (l.gen !== gen || !l.proc || this.closed) return;
      if (ok) {
        l.healthFails = 0;
        if (l.health !== "healthy") {
          l.health = "healthy";
          this.systemLine(id, "The health check passed.");
          this.changed(id);
        }
        schedule(check.intervalSeconds * 1000);
        return;
      }
      l.healthFails++;
      this.systemLine(id, `The health check failed (${l.healthFails} of ${check.failures}).`);
      if (l.healthFails < check.failures) {
        schedule(check.intervalSeconds * 1000);
        return;
      }
      l.health = "unhealthy";
      this.changed(id);
      if (def.restart.policy === "never") {
        schedule(check.intervalSeconds * 1000);
        return;
      }
      this.systemLine(id, "It is unhealthy, so it is being restarted.");
      l.unhealthy = true;
      const proc = l.proc;
      await this.endTree(proc, def);
    };
    schedule(check.startSeconds * 1000);
  }

  /** The stop signal to the whole process tree, then SIGKILL after the stop timeout; resolves once it has ended. */
  private async endTree(proc: HarnessProcess, def: ServiceDefinition): Promise<void> {
    let ended = false;
    void proc.exited.then(() => {
      ended = true;
    });
    await proc.signal(def.stop.signal as ProcessSignal).catch(() => {});
    const graceful = await withTimeout(proc.exited, def.stop.timeoutSeconds * 1000, this.after);
    if (graceful !== "timeout" || ended) return;
    await proc.signal("SIGKILL").catch(() => {});
    await withTimeout(proc.exited, KILL_WAIT_MS, this.after);
  }

  /**
   * Stops whatever the service is doing (its process, a restart waiting, a start waiting for a dependency) and
   * records it stopped with `reason`.
   */
  private async halt(id: string, reason: string): Promise<void> {
    const l = this.state(id);
    l.gen++;
    l.cancelRestart?.();
    l.cancelRestart = undefined;
    l.nextRestartAt = undefined;
    l.cancelMembership?.();
    l.cancelMembership = undefined;
    l.cancelHealth?.();
    l.cancelHealth = undefined;
    const proc = l.proc;
    const def = this.definitionOf(id);
    if (proc && def) {
      this.setStatus(id, "stopping", null);
      this.systemLine(id, `Stopping it with ${def.stop.signal}.`);
      await this.endTree(proc, def);
      const exit = await withTimeout(proc.exited, 1, this.after);
      if (exit !== "timeout")
        this.store.update(id, {
          last_exit_code: exit.code,
          last_exit_signal: exit.signal,
          last_exit_at: this.clock().toISOString(),
        });
      if (l.proc === proc) l.proc = undefined;
      this.systemLine(id, "Stopped.");
    }
    l.health = null;
    if (!this.store.get(id)) return;
    this.setStatus(id, "stopped", reason, { pid: null, proc_id: null, started_at: null });
  }

  /** The process ended on its own (or couldn't start): restart it by its policy, or record why not. */
  private exited(
    id: string,
    gen: number,
    exit: Exit & { error?: string },
    def: ServiceDefinition,
    startedMs: number,
  ): void {
    const l = this.state(id);
    l.cancelMembership?.();
    l.cancelMembership = undefined;
    l.cancelHealth?.();
    l.cancelHealth = undefined;
    const row = this.store.get(id);
    if (!row || l.gen !== gen) return;
    const now = this.clock();
    this.store.update(id, {
      last_exit_code: exit.code,
      last_exit_signal: exit.signal,
      last_exit_at: now.toISOString(),
      pid: null,
      proc_id: null,
      started_at: null,
    });
    if (exit.signal === "connection_lost") {
      // The VM went away under it; it starts again with the space when it starts on boot.
      l.health = null;
      this.spaceGone(id);
      return;
    }
    const unhealthy = l.unhealthy === true;
    l.unhealthy = false;
    const failure = unhealthy || exit.error !== undefined || exit.code !== 0 || exit.signal !== null;
    const what = unhealthy ? "It was restarted because its health check kept failing." : describeExit(exit);
    if (!exit.error) this.systemLine(id, what);
    const policy = def.restart.policy;
    if (policy === "never" || (policy === "on_failure" && !failure)) {
      l.health = null;
      this.setStatus(id, failure ? "failed" : "stopped", what);
      if (failure) this.notifyFailed(row, def, what);
      return;
    }
    let retries = row.retries_in_a_row;
    if (now.getTime() - startedMs >= def.restart.resetAfterSeconds * 1000) retries = 0;
    if (retries >= def.restart.maxRetries) {
      l.health = null;
      const reason =
        def.restart.maxRetries === 0
          ? `${what} Its restart policy allows no retries, so it wasn't restarted.`
          : `${what} It was restarted ${retries} times in a row without staying up, so TurnPanel stopped restarting it.`;
      this.setStatus(id, "failed", reason, { retries_in_a_row: retries });
      this.systemLine(id, "TurnPanel stopped restarting it.");
      this.notifyFailed(row, def, reason);
      return;
    }
    retries++;
    const delay = backoffMs(def, retries);
    l.nextRestartAt = new Date(now.getTime() + delay).toISOString();
    this.setStatus(
      id,
      "restarting",
      `${what} Restarting in ${Math.round(delay / 1000)}s (try ${retries} of ${def.restart.maxRetries}).`,
      {
        retries_in_a_row: retries,
        restart_count: row.restart_count + 1,
      },
    );
    l.cancelRestart = this.after(delay, () => {
      l.cancelRestart = undefined;
      if (l.gen !== gen || this.closed) return;
      void this.launchNow(id).catch((e) => this.deps.log?.(`Service ${def.name}: ${(e as Error).message}`));
    });
  }

  private notifyFailed(row: ServiceRow, def: ServiceDefinition, reason: string): void {
    const by = JSON.parse(row.created_by) as Omit<ServiceActor, "name">;
    const to = by.personId ? [by.personId] : [];
    try {
      this.deps.notify?.({ to, serviceId: row.id, title: `Service ${def.name} stopped`, body: reason });
    } catch (e) {
      this.deps.log?.(`Couldn't tell anyone service ${def.name} failed: ${(e as Error).message}`);
    }
  }
}
