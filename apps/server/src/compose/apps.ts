import { join } from "node:path";
import { ApiError, type AuditRecordInput, type Principal } from "@turnpanel/api";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import type { Hono } from "hono";
import { ChromiumAppRenderer, createApps, createPnpmInstaller } from "../apps/index.js";
import type { AppProgramDeps } from "../apps/own-tools.js";
import type { AppService } from "../apps/service.js";
import { ProgramState } from "../automations/state.js";
import type { Broker } from "../broker/broker.js";
import type { HostChromium } from "../browser/host-chromium.js";
import type { ProcessLauncher } from "../harnesses/types.js";
import type { AppEnv } from "../http/app.js";
import type { TokenIssuer } from "../identity/tokens.js";
import type { JobEventStore } from "../jobs/event-store.js";
import type { JobService } from "../jobs/job-service.js";
import type { ToolRegistry } from "../registry/registry.js";
import { appInstallRequests, type RequestService } from "../requests/index.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import { SurfaceService } from "../surfaces/surface-service.js";
import { registerSurfaceTools } from "../surfaces/tools.js";
import { derive } from "./keys.js";
import type { Layout } from "./layout.js";

export interface AppsParts {
  service: AppService;
  mountRoutes(app: Hono<AppEnv>): void;
  mayAccessFiles(principal: Principal, spaceId: string, path: string, mode: "read" | "write"): boolean;
}

/** Apps and the surfaces that show them in a job (apps.md, surfaces.md). */
export function composeApps(o: {
  requests: RequestService;
  registry: ToolRegistry;
  broker: Broker;
  hub: Hub;
  config: ServerConfig;
  dataDir: string;
  layout: Layout;
  /** The Chromium that renders app tests: Computer's (browser.md section 1). */
  hostChromium: HostChromium;
  secretKey: Buffer;
  audit: { record(input: AuditRecordInput): unknown };
  space(spaceId: string): { db: Database; jobs: JobService; events: JobEventStore };
  displayName(personId: string): string;
  /** The job a program run belongs to, when it has one. */
  jobOfRun(spaceId: string, runId: string): string | undefined;
  /** For running an app's own tools as programs in the space (apps.md section 6). */
  tokens: TokenIssuer;
  launcher(spaceId: string): ProcessLauncher;
  apiUrl(spaceId: string): string;
  /** No VM (Computer, a local space): its paths are the host's own. */
  onHost(spaceId: string): boolean;
  /** A tool program's run gets the space's variables and secrets (AppProgramDeps.prepare). */
  prepareProgram?: AppProgramDeps["prepare"];
  /** Another space an app may be copied or moved to (apps.md section 3b). */
  otherSpace?(spaceId: string): { name: string; problem?: string } | undefined;
  /** The names of a space's secrets and variables. */
  secretNames?(spaceId: string): readonly string[];
}): AppsParts {
  const surfaces = new SurfaceService({
    space: (id) => o.space(id),
    watchers: (jobId) => o.hub.subscriberCount(`job:${jobId}`),
  });
  registerSurfaceTools(o.registry, { surfaces, jobOfRun: o.jobOfRun });

  // The browser that Computer uses (browser.md section 1) renders app tests too; with none to be had, apps.test says so.
  const apps = createApps({
    dataDir: o.dataDir,
    dir: o.layout.dir,
    folder: o.layout.folder,
    hub: o.hub,
    registry: o.registry,
    broker: o.broker,
    audit: o.audit,
    space: (id) => ({ db: o.space(id).db, state: new ProgramState(o.space(id).db) }),
    tokenKey: derive(o.secretKey, "app-sessions"),
    displayName: o.displayName,
    job: (spaceId, jobId) => {
      try {
        return o.space(spaceId).jobs.get(jobId);
      } catch (error) {
        if (error instanceof ApiError && error.code === "not_found") return undefined;
        throw error;
      }
    },
    programs: {
      tokens: o.tokens,
      // Looked up on each call: a VM that is down has no launcher.
      launcher: (spaceId) => ({
        start: (opts) => o.launcher(spaceId).start(opts),
        writeFile: (opts) => o.launcher(spaceId).writeFile(opts),
      }),
      apiUrl: o.apiUrl,
      ...(o.prepareProgram ? { prepare: o.prepareProgram } : {}),
      // Computer and local spaces have no VM, so their paths are the host's own.
      guestDir: (spaceId, appId) =>
        o.onHost(spaceId) ? join(o.layout.folder(spaceId), "apps", appId) : `/space/apps/${appId}`,
    },
    showApp: (i) => surfaces.showApp(i.spaceId, i.jobId, i),
    requests: appInstallRequests(o.requests),
    ...(o.otherSpace ? { otherSpace: o.otherSpace } : {}),
    ...(o.secretNames ? { secretNames: o.secretNames } : {}),
    renderer: new ChromiumAppRenderer({ executable: (progress) => o.hostChromium.executable(progress) }),
    installer: createPnpmInstaller({
      registry: () => {
        const answer = endpoint("npmRegistry", o.config);
        return "url" in answer ? answer : { off: answer.off };
      },
    }),
  });
  apps.registerTools(o.registry);
  return {
    service: apps.appService,
    mountRoutes: apps.mountRoutes,
    mayAccessFiles: (p, s, path, mode) => apps.appService.mayAccessFiles(p, s, path, mode),
  };
}
