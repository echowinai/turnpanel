import { join } from "node:path";
import type { AuditRecordInput } from "@turnpanel/api";
import { appTools } from "@turnpanel/api";
import type { Hono } from "hono";
import type { ProgramState } from "../automations/state.js";
import type { Broker } from "../broker/broker.js";
import type { AppEnv } from "../http/app.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import { AppDatabases } from "./app-database.js";
import { AppBridge, type BridgeJob } from "./bridge.js";
import type { DependencyInstaller } from "./installer.js";
import { grantAllows } from "./manifest.js";
import { AppOwnTools, type AppProgramDeps, ownToolApp } from "./own-tools.js";
import { type AppRouteCluster, mountAppRoutes } from "./routes.js";
import { type AppRenderer, AppService, appsTopic } from "./service.js";
import { AppSessions } from "./sessions.js";
import { AppStorage } from "./storage.js";
import { type InstallRequests, registerAppTools } from "./tools.js";
import { AppTransfers } from "./transfer.js";

export interface CreateAppsOptions {
  /** The node's data folder; each space's apps live under `<data>/spaces/<id>/`. */
  dataDir: string;
  hub: Hub;
  registry: ToolRegistry;
  broker: Broker;
  audit: { record(input: AuditRecordInput): unknown };
  /** A space's database and its program state table. */
  space(spaceId: string): { db: Database; state: ProgramState };
  /** The folder holding a space's database, apps and folder; defaults to `<data>/spaces/<id>` (the Super Space differs). */
  dir?(spaceId: string): string;
  /** The host folder behind /space; defaults to `<dir>/folder`. */
  folder?(spaceId: string): string;
  /** 32 bytes, derived from the workspace key. */
  tokenKey: Uint8Array;
  displayName(personId: string): string;
  /** A job of the space, so an app can link to the jobs it started; without it every job is `missing`. */
  job?(spaceId: string, jobId: string): BridgeJob | undefined;
  /** Shows an app in a job; the surfaces module provides it. */
  showApp(input: {
    spaceId: string;
    jobId: string;
    appId: string;
    view?: string | undefined;
    props?: Record<string, unknown> | undefined;
  }): { surfaceId: string; seen: boolean };
  /** Where a job's install that needs approval is recorded as a request (the requests module). */
  requests?: InstallRequests;
  installer?: DependencyInstaller;
  renderer?: AppRenderer;
  /** What running an app's own tool programs needs; without it those tools answer `unavailable`. */
  programs?: AppProgramDeps;
  /** Admin-set size limits per app; defaults to 100 MB. */
  quotaBytes?(spaceId: string, appId: string): number | undefined;
  /**
   * Another space as this node holds it, for copying an app there: its name, and why an app can't go there (it is
   * archived, or another node keeps it). Without it apps stay in their space.
   */
  otherSpace?(spaceId: string): { name: string; problem?: string } | undefined;
  /** The names of a space's secrets and variables, to say which a copied app still needs there. */
  secretNames?(spaceId: string): readonly string[];
  /** How long one statement may run before it is stopped; tests on slow machines raise it, the product keeps the default. */
  statementTimeoutMs?: number;
}

/**
 * Builds the apps feature and says where it plugs in: `registerTools(registry)` for apps.*, storage.* and db.*,
 * `mountRoutes(app)` for the app page and bridge endpoints, `appService.mayAccessFiles` for `SpaceFiles`.
 */
export function createApps(options: CreateAppsOptions) {
  const dataDir = options.dir ?? ((spaceId: string) => join(options.dataDir, "spaces", spaceId));
  const folder = options.folder ?? ((spaceId: string) => join(dataDir(spaceId), "folder"));

  const databases = new AppDatabases((spaceId) => join(dataDir(spaceId), "apps"), {
    ...(options.quotaBytes ? { quotaBytes: options.quotaBytes } : {}),
    ...(options.statementTimeoutMs ? { statementTimeoutMs: options.statementTimeoutMs } : {}),
    onChange: (spaceId, appId, tables) =>
      options.hub.publish(appsTopic(spaceId), { appId, topic: "db.changed", data: { tables } }),
  });

  const appService = new AppService({
    space: options.space,
    folder,
    dataDir,
    hub: options.hub,
    databases,
    callableTools: () =>
      options.registry
        .visibleTo({ caller: "app", personId: "usr_catalogue", spaces: "all", origin: "internal" })
        .map((t) => t.name),
    ...(options.installer ? { installer: options.installer } : {}),
    ...(options.renderer ? { renderer: options.renderer } : {}),
  });

  const storage = new AppStorage(
    (spaceId) => ({
      db: options.space(spaceId).db,
      state: options.space(spaceId).state,
      appDatabase: (appId) => appService.appDatabase(spaceId, appId),
    }),
    (spaceId, change) =>
      options.hub.publish(appsTopic(spaceId), {
        appId: change.appId,
        topic: "storage.changed",
        data: { scope: change.scope, key: change.key },
        ...(change.personId ? { personId: change.personId } : {}),
      }),
  );

  const ownTools = new AppOwnTools(appService, options.programs);

  const transfers = new AppTransfers({
    apps: appService,
    space: (id) => options.otherSpace?.(id),
    mayInstall: (principal, spaceId) => options.broker.decide(principal, appTools.appsInstall, spaceId, {}),
    ...(options.secretNames ? { secretNames: options.secretNames } : {}),
  });

  // Narrow the caller's rights to the app's grants, from its page or from a tool program.
  // The app's own tools need no grant.
  options.broker.narrowApps((principal, spaceId, tool, input) => {
    const space =
      spaceId ??
      (Array.isArray(principal.spaces) && principal.spaces.length === 1 ? principal.spaces[0] : undefined);
    const app = space && principal.appId ? appService.store(space).get(principal.appId) : undefined;
    if (!app?.enabled) return { allowed: false, message: "This app was turned off or removed." };
    if (ownToolApp(tool.name) === app.id) return { allowed: true };
    const grant = grantAllows(app.grants.capabilities, tool.name, input);
    return grant.allowed
      ? { allowed: true }
      : { allowed: false, message: grant.message ?? `This app didn't declare ${tool.name}.` };
  });

  const sessions = new AppSessions(options.tokenKey);
  const bridge = new AppBridge({
    registry: options.registry,
    broker: options.broker,
    sessions,
    apps: appService,
    audit: options.audit,
    displayName: options.displayName,
    ...(options.job ? { job: options.job } : {}),
  });

  return {
    appService,
    storage,
    sessions,
    bridge,
    databases,
    ownTools,
    transfers,
    registerTools: (registry: ToolRegistry) => {
      registry.implementDynamic(ownTools);
      registerAppTools(registry, {
        apps: appService,
        storage,
        transfers,
        showApp: options.showApp,
        requests: options.requests,
      });
    },
    mountRoutes: (app: Hono<AppEnv>, cluster?: AppRouteCluster) =>
      mountAppRoutes(app, { apps: appService, bridge, broker: options.broker }, cluster),
  };
}
