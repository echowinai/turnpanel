import { ApiError, appTools, type Principal, type RequestSubject } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { SqlParams } from "./app-database.js";
import type { AppService } from "./service.js";
import type { AppStorage } from "./storage.js";
import type { AppTransfers } from "./transfer.js";

/** How a job's install that needs approval becomes a request on the job, and how an install closes it. */
export interface InstallRequests {
  open(spaceId: string, jobId: string, request: Extract<RequestSubject, { kind: "app_install" }>): void;
  installed(spaceId: string, appId: string, personId: string | undefined): Promise<void>;
}

export interface AppToolsDeps {
  apps: AppService;
  /** The requests module; without it a job's needs_approval is only the call's result. */
  requests?: InstallRequests | undefined;
  storage: AppStorage;
  /** Copying and moving apps to other spaces (apps.md section 3b). */
  transfers: AppTransfers;
  /** Shows an installed app inline in a job (the surfaces module owns job events). */
  showApp(input: {
    spaceId: string;
    jobId: string;
    appId: string;
    view?: string | undefined;
    props?: Record<string, unknown> | undefined;
  }): { surfaceId: string; seen: boolean };
}

function personOf(principal: Principal): string {
  if (!principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return principal.personId;
}

function appOf(principal: Principal): string {
  if (!principal.appId)
    throw new ApiError("forbidden", "This tool is for running apps. Open the app and call it from there.");
  return principal.appId;
}

/**
 * apps.* and the app-only storage.* and db.* tools (api.md §7). The broker has already decided access from the
 * tool definitions; what is left here is each tool's work. Install and uninstall add the audit events that
 * say what changed (audit.md §3).
 */
export function registerAppTools(registry: ToolRegistry, deps: AppToolsDeps): void {
  const { apps, storage } = deps;
  const space = (id: string | undefined) => id as string;

  registry.implement(appTools.appsList, (_input, ctx) => ({ items: apps.list(space(ctx.spaceId)) }));

  registry.implement(appTools.appsCreate, (input, ctx) =>
    apps.projects.create(space(ctx.spaceId), input.template, input.name, input.description),
  );

  registry.implement(appTools.appsWrite, (input, ctx) => {
    if (
      !apps.projects.exists(space(ctx.spaceId), input.appId) &&
      !input.files.some((f) => f.path === "manifest.json")
    ) {
      throw new ApiError("not_found", `There is no app folder ${input.appId}. Create one with apps.create.`);
    }
    return apps.write(space(ctx.spaceId), input.appId, input.files, input.delete);
  });

  registry.implement(appTools.appsTest, (input, ctx) =>
    apps.test(space(ctx.spaceId), input.appId, {
      theme: input.theme,
      ...(input.steps ? { steps: input.steps } : {}),
    }),
  );

  registry.implement(appTools.appsLogs, (input, ctx) =>
    apps.logs.list(space(ctx.spaceId), input.appId, {
      since: input.since,
      level: input.level,
      limit: input.limit,
    }),
  );

  registry.implement(appTools.appsInspect, (input, ctx) => apps.inspect(space(ctx.spaceId), input.appId));

  registry.implement(appTools.appsQuery, (input, ctx) =>
    apps.query(space(ctx.spaceId), input.appId, input.sql, input.params as SqlParams),
  );

  registry.implement(appTools.appsInstall, async (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const before = apps.store(spaceId).get(input.appId);
    const result = await apps.install(spaceId, input.appId, {
      principal: ctx.principal,
      approvedHash: input.approvedHash,
      confirmedDirectly: ctx.confirmedDirectly,
    });
    if (result.status === "needs_approval" && ctx.principal.caller === "job" && ctx.principal.jobId) {
      // The job's chat shows the approval where the call is, so nobody has to find the app's page.
      const read = apps.projects.readManifest(spaceId, input.appId);
      if (read.ok) {
        deps.requests?.open(spaceId, ctx.principal.jobId, {
          kind: "app_install",
          appId: input.appId,
          name: read.manifest.name,
          ...(apps.iconUrl(spaceId, read.manifest)
            ? { iconUrl: apps.iconUrl(spaceId, read.manifest) as string }
            : {}),
          version: result.version,
          updated: result.updated,
          manifestHash: result.manifestHash,
          capabilities: result.capabilities,
        });
      }
    }
    if (result.status === "installed") {
      await deps.requests?.installed(spaceId, input.appId, ctx.principal.personId);
      const target = { type: "app", id: input.appId, name: before?.manifest.name, space: spaceId };
      const base = { outcome: "success" as const, target };
      if (before) {
        ctx.audit({
          action: "app.updated",
          ...base,
          details: {
            from: before.version,
            to: result.version,
            added: result.diff.added,
            removed: result.diff.removed,
          },
        });
      } else {
        ctx.audit({
          action: "app.installed",
          ...base,
          details: { version: result.version, capabilities: result.capabilities.map((c) => c.capability) },
        });
      }
      for (const capability of result.diff.added.filter((c) => c !== "storage")) {
        ctx.audit({
          action: "app.permission_granted",
          ...base,
          details: { capability, by: ctx.principal.personId },
        });
      }
    }
    return {
      status: result.status,
      appId: result.appId,
      version: result.version,
      manifestHash: result.manifestHash,
      updated: result.updated,
      capabilities: result.capabilities,
    };
  });

  registry.implement(appTools.appsUninstall, async (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const app = apps.installed(spaceId, input.appId);
    await apps.uninstall(spaceId, input.appId, { removeFiles: input.removeFiles });
    ctx.audit({
      action: "app.uninstalled",
      outcome: "success",
      target: { type: "app", id: input.appId, name: app.manifest.name, space: spaceId },
      details: { removeFiles: input.removeFiles },
    });
    return { ok: true as const };
  });

  registry.implement(appTools.appsTransferPlan, (input, ctx) =>
    deps.transfers.planWithRows({ ...input, from: space(ctx.spaceId), principal: ctx.principal }),
  );

  for (const [tool, mode] of [
    [appTools.appsCopy, "copy"],
    [appTools.appsMove, "move"],
  ] as const) {
    registry.implement(tool, async (input, ctx) => {
      const from = space(ctx.spaceId);
      const result = await deps.transfers.run({ ...input, mode, from, principal: ctx.principal });
      if (result.status === "copied" || result.status === "moved") {
        const action = mode === "copy" ? ("app.copied" as const) : ("app.moved" as const);
        const details = { withData: input.withData, from: { space: from, appId: input.appId } };
        const to = { space: result.spaceId, appId: result.appId };
        ctx.audit({
          action,
          outcome: "success",
          target: { type: "app", id: result.appId ?? undefined, name: result.name, space: result.spaceId },
          details,
        });
        ctx.audit({
          action,
          outcome: "success",
          target: { type: "app", id: input.appId, space: from },
          details: { withData: input.withData, to },
        });
      }
      return result;
    });
  }

  registry.implement(appTools.appsTransferCancel, (input, ctx) => ({
    cancelled: deps.transfers.cancel(input.transferId, ctx.principal),
  }));

  // A Home app is a person's own view of the space, so anyone who reads the space may choose one.
  registry.implement(appTools.appsHome, (_input, ctx) => ({
    appId: apps.home(space(ctx.spaceId), personOf(ctx.principal)),
  }));

  registry.implement(appTools.appsSetHome, (input, ctx) => ({
    appId: apps.setHome(space(ctx.spaceId), personOf(ctx.principal), input.appId),
  }));

  registry.implement(appTools.appsOpen, (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const app = apps.installed(spaceId, input.appId);
    if (!app.enabled)
      throw new ApiError(
        "conflict",
        `${app.manifest.name} is turned off. Turn it on from the Apps page first.`,
      );
    if (input.view && !app.manifest.views.some((v) => v.id === input.view)) {
      const known = app.manifest.views.map((v) => v.id).join(", ") || "none declared";
      throw new ApiError(
        "invalid_input",
        `${app.manifest.name} has no view called ${input.view}. Its views: ${known}.`,
      );
    }
    if (!ctx.principal.jobId)
      throw new ApiError("forbidden", "apps.open shows an app in a job, so a job has to call it.");
    return deps.showApp({
      spaceId,
      jobId: ctx.principal.jobId,
      appId: input.appId,
      view: input.view,
      props: input.props,
    });
  });

  // What a running app calls. The app is the credential's, never the input's.

  registry.implement(appTools.storageGet, async (input, ctx) =>
    storage.get(space(ctx.spaceId), ctx.principal, input.scope, input.key),
  );
  registry.implement(appTools.storageSet, async (input, ctx) =>
    storage.set(space(ctx.spaceId), ctx.principal, input.scope, input.key, input.value),
  );
  registry.implement(appTools.storageDelete, async (input, ctx) =>
    storage.delete(space(ctx.spaceId), ctx.principal, input.scope, input.key),
  );
  registry.implement(appTools.storageList, async (input, ctx) =>
    storage.list(space(ctx.spaceId), ctx.principal, input.scope, input.prefix, input.limit),
  );

  const database = (spaceId: string | undefined, principal: Principal) => {
    const appId = appOf(principal);
    const app = apps.installed(space(spaceId), appId);
    if (!app.enabled) throw new ApiError("conflict", `${app.manifest.name} is turned off.`);
    return apps.appDatabase(space(spaceId), appId);
  };

  registry.implement(appTools.dbQuery, async (input, ctx) =>
    database(ctx.spaceId, ctx.principal).query(input.sql, input.params as SqlParams),
  );
  registry.implement(appTools.dbExec, async (input, ctx) =>
    database(ctx.spaceId, ctx.principal).exec(input.sql, input.params as SqlParams),
  );
  registry.implement(appTools.dbBatch, async (input, ctx) => ({
    results: await database(ctx.spaceId, ctx.principal).batch(
      input.statements.map((s) => ({ sql: s.sql, params: s.params as SqlParams })),
    ),
  }));
}
