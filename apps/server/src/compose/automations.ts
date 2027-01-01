import { existsSync, type FSWatcher, watch } from "node:fs";
import { join, relative, sep } from "node:path";
import { ApiError, type AuditRecordInput, type Job } from "@turnpanel/api";
import type { Hono } from "hono";
import { RunExecutor, readRunTurn } from "../automations/runner.js";
import { type AutomationNotice, AutomationService, type SpaceEvent } from "../automations/service.js";
import { AutomationStartup } from "../automations/startup.js";
import { ProgramState } from "../automations/state.js";
import { registerAutomationTools, registerStateTools } from "../automations/tools.js";
import { mountWebhooks } from "../automations/webhooks.js";
import { restorePaused } from "../backups/marks.js";
import type { Broker } from "../broker/broker.js";
import type { ProcessLauncher } from "../harnesses/types.js";
import type { AppEnv } from "../http/app.js";
import type { TokenIssuer } from "../identity/tokens.js";
import type { JobService } from "../jobs/job-service.js";
import type { NotificationService } from "../notifications/service.js";
import type { ToolRegistry } from "../registry/registry.js";
import { automationConsentRequests, consentDecidedFor, type RequestService } from "../requests/index.js";
import type { SpaceRuntime } from "../runtime/types.js";
import type { NodeKey } from "../secrets/cipher.js";
import { readSpaceSettings } from "../spaces/settings-tools.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import { watchPath } from "../storage/watch-path.js";
import type { Hub } from "../stream/hub.js";
import type { Layout } from "./layout.js";

export interface AutomationParts {
  /** One space's automations on this node, started the first time they are asked for. */
  forSpace(spaceId: string): AutomationService;
  approvalTimeoutMs(spaceId: string, job: Job): number | undefined;
  /** Stops one space's scheduler and folder watcher (a space being deleted). */
  forget(spaceId: string): Promise<void>;
  /**
   * Stops one space's automations and keeps them stopped (`forSpace` refuses) until `resume`: while a restore
   * closes the space's database and swaps its folder, nothing may open them again on the database being closed.
   */
  hold(spaceId: string): Promise<void>;
  /** Ends `hold`; the next `forSpace` starts them on the space's database as it is now. */
  resume(spaceId: string): void;
  held(spaceId: string): boolean;
  mountWebhooks(app: Hono<AppEnv>): void;
  stop(): Promise<void>;
}

/** Automations, their runs, webhooks and program state (automations.md). */
export function composeAutomations(o: {
  /** The whole organization's automations are off: it is moving or moved to another machine (migration.md). */
  paused?: () => boolean;
  runtime?: SpaceRuntime;
  ensureAutomationUser?(spaceId: string): Promise<void>;
  requests: RequestService;
  registry: ToolRegistry;
  broker: Broker;
  cluster: Database;
  hub: Hub;
  store: SpaceStore;
  layout: Layout;
  tokens: TokenIssuer;
  secretKey: NodeKey;
  nodeId: string;
  /** No VM (Computer, a local space): programs run on the host. */
  onHost(spaceId: string): boolean;
  /** A space nothing may run in (Computer or a local space where the deployment closes the host): no webhook starts its automations. */
  closed?(spaceId: string): boolean;
  space(spaceId: string): { db: Database; jobs: JobService };
  launcher(spaceId: string): ProcessLauncher;
  /** Where TurnPanel's API is from a process in the space. */
  apiUrl(spaceId: string): string;
  /** A program run's secrets, delivered as a job's are (RunnerDeps.prepare). */
  prepareRun?(
    spaceId: string,
    o: { runId: string; ownerId: string; user: string },
  ): Promise<{ env: Record<string, string>; redact: { name: string; value: string }[] }>;
  notifications: NotificationService;
  /** Hears each space event the automations do (Director's self-wakes). */
  onSpaceEvent?(spaceId: string, event: SpaceEvent): void;
  audit: { record(input: AuditRecordInput): unknown };
  log?(line: string): void;
}): AutomationParts {
  const services = new Map<string, AutomationService>();
  /** Each service's database: one whose database was closed under it is stale and is started again. */
  const databases = new Map<string, Database>();
  const holds = new Set<string>();
  const watchers = new Map<string, FSWatcher>();
  const startups = new Map<string, AutomationStartup>();

  const shortIdOf = (personId: string) =>
    o.cluster.get<{ short_id: string }>("select short_id from people where user_id = ?", [personId])
      ?.short_id;

  const build = (spaceId: string): AutomationService => {
    const { db, jobs } = o.space(spaceId);
    const folder = o.layout.folder(spaceId);
    const onHost = o.onHost(spaceId);
    // Computer and local spaces have no VM, so their paths are the host's own.
    const guestFolder = onHost ? folder : "/space";
    const startup =
      !onHost && o.runtime
        ? new AutomationStartup(
            o.runtime,
            spaceId,
            () => o.ensureAutomationUser?.(spaceId) ?? Promise.resolve(),
          )
        : undefined;
    if (startup) startups.set(spaceId, startup);
    let service: AutomationService | undefined;
    const executor = new RunExecutor({
      spaceId,
      hub: o.hub,
      jobs,
      tokens: o.tokens,
      // Looked up on each start: a VM that is down has no launcher, and automations wait for it.
      launcher: {
        start: (opts) => o.launcher(spaceId).start(opts),
        writeFile: (opts) => o.launcher(spaceId).writeFile(opts),
      },
      layout: {
        dataDir: o.layout.dir(spaceId),
        binHostDir: join(folder, "bin"),
        binGuestDir: join(guestFolder, "bin"),
        programCwd: onHost ? join(o.layout.dir(spaceId), "work") : "/work",
      },
      apiUrl: o.apiUrl(spaceId),
      ...(o.prepareRun
        ? {
            prepare: (run: { runId: string; ownerId: string; user: string }) =>
              o.prepareRun?.(spaceId, run) ?? Promise.resolve({ env: {}, redact: [] }),
          }
        : {}),
      onJob: (runId, jobId) => service?.store.updateRun(runId, { jobId }),
      onOutput: (runId, blobId) => service?.store.updateRun(runId, { outputBlobId: blobId }),
      runTurn: readRunTurn(db),
      clock: () => new Date(),
    });
    service = new AutomationService({
      spaceId,
      secretKey: o.secretKey,
      db,
      hub: o.hub,
      executor,
      audit: o.audit,
      automationsDir: join(folder, "automations"),
      folderDir: folder,
      guestFolder,
      dataDir: o.layout.dir(spaceId),
      members: {
        resolveShortId: (short) =>
          o.cluster.get<{ user_id: string }>(
            "select user_id from people where short_id = ? and removed_at is null",
            [short],
          )?.user_id,
        shortIdOf,
        isMember: (personId) => o.broker.effectiveSpaceRole(personId, spaceId) !== undefined,
        admins: () =>
          o.cluster
            .all<{ user_id: string }>(
              `select user_id from people where removed_at is null and (role in ('owner', 'admin')
                 or user_id in (select user_id from space_members where space_id = ? and role = 'admin'))`,
              [spaceId],
            )
            .map((r) => r.user_id),
        linuxUser: (personId) => `m-${shortIdOf(personId) ?? "unknown"}`,
        displayName: (personId) =>
          o.cluster.get<{ name: string }>(`select "name" from "user" where id = ?`, [personId])?.name ??
          "Someone",
      },
      defaultTimeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      consentDecided: consentDecidedFor(o.requests, spaceId),
      ...(o.log ? { log: o.log } : {}),
      observeEvent: (event) => o.onSpaceEvent?.(spaceId, event),
      notify: (n: AutomationNotice) => {
        // A consent a job asked for is answered on its card in that job (notifications.md).
        const asked =
          n.kind === "automation.consent"
            ? o.requests.latest(spaceId, "automation_consent", n.automationId)
            : undefined;
        o.notifications.send({
          to: n.to,
          kind: n.kind,
          spaceId,
          title: n.title,
          body: n.body,
          link: {
            route: asked
              ? `/spaces/${spaceId}/jobs/${asked.jobId}?request=${asked.requestId}`
              : `/spaces/${spaceId}/automations`,
          },
          source: { kind: "automation", id: n.automationId },
        });
      },
      // Archived, or restored from a backup and not started yet (backups.md section 7.3).
      // Moving or moved away (migration.md section 6.4): nothing ticks, and no run, skipped or queued, is written.
      isPaused: () => o.store.get(spaceId)?.archivedAt != null || restorePaused(db) || o.paused?.() === true,
      ...(startup ? { startup: startup.read } : {}),
      startupGraceSeconds: () => readSpaceSettings(db).automationStartupGraceSeconds,
    });
    service.start();
    databases.set(spaceId, db);
    watchFolder(spaceId, folder, service, db);
    return service;
  };

  /** New files in the space folder are `file.created` events (automations.md §3). */
  const watchFolder = (spaceId: string, folder: string, service: AutomationService, db: Database): void => {
    try {
      const w = watch(watchPath(folder), { recursive: true, persistent: false }, (event, name) => {
        if (event !== "rename" || !name) return;
        // A watcher can still deliver after it was closed (a restore swapping the folder): only the space's
        // current automations, on an open database, hear it.
        if (services.get(spaceId) !== service || !db.isOpen) return;
        const rel = relative(folder, join(folder, name.toString()));
        // Hidden folders hold TurnPanel's own files (run payloads, the CA bundle); automations' own folder is its definitions.
        if (rel.split(sep).some((part) => part.startsWith("."))) return;
        if (rel.startsWith(`automations${sep}`)) return;
        try {
          if (existsSync(join(folder, rel)))
            service.emit({ type: "file.created", path: rel.split(sep).join("/") });
        } catch (e) {
          // Thrown out of an event handler, this would end the whole server.
          o.log?.(`Automations of space ${spaceId}: a file event failed: ${(e as Error).message}`);
        }
      });
      w.on("error", () => {});
      watchers.set(spaceId, w);
    } catch {
      // Without a recursive watcher on this platform, file events don't fire; schedules and webhooks still work.
    }
  };

  /** Stops one space's automations and its watchers; synchronous up to the services' own stop. */
  const close = (spaceId: string): Promise<void> | undefined => {
    watchers.get(spaceId)?.close();
    watchers.delete(spaceId);
    startups.get(spaceId)?.stop();
    startups.delete(spaceId);
    const service = services.get(spaceId);
    services.delete(spaceId);
    databases.delete(spaceId);
    return service?.stop();
  };

  const forSpace = (spaceId: string): AutomationService => {
    if (holds.has(spaceId))
      throw new ApiError("unavailable", "This space is being restored. Try again in a moment.");
    let service = services.get(spaceId);
    // Its database was closed under it (the space was released): it starts again on the one open now.
    if (service && databases.get(spaceId)?.isOpen === false) {
      void close(spaceId);
      service = undefined;
    }
    if (!service) {
      service = build(spaceId);
      services.set(spaceId, service);
    }
    return service;
  };

  registerAutomationTools(o.registry, {
    space: forSpace,
    requests: automationConsentRequests(o.requests),
  });
  registerStateTools(o.registry, {
    space: (id) => ({
      state: new ProgramState(o.space(id).db),
      programOfRun: (runId) => forSpace(id).programOfRun(runId),
    }),
  });

  return {
    forSpace,
    approvalTimeoutMs: (spaceId, job) => forSpace(spaceId).approvalTimeoutMs(job),
    async forget(spaceId) {
      await close(spaceId);
    },
    async hold(spaceId) {
      holds.add(spaceId);
      await close(spaceId);
    },
    resume: (spaceId) => {
      holds.delete(spaceId);
    },
    held: (spaceId) => holds.has(spaceId),
    mountWebhooks: (app) =>
      mountWebhooks(app, {
        automations: (spaceId) => {
          const space = o.store.get(spaceId);
          return space && !space.archivedAt && space.homeNodeId === o.nodeId && !o.closed?.(spaceId)
            ? forSpace(spaceId)
            : undefined;
        },
        audit: o.audit,
      }),
    async stop() {
      for (const w of watchers.values()) w.close();
      watchers.clear();
      for (const startup of startups.values()) startup.stop();
      startups.clear();
      await Promise.all([...services.values()].map((s) => s.stop()));
      services.clear();
      databases.clear();
    },
  };
}
