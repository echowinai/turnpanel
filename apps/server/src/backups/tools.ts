import { ApiError, backupRestoreTools, type SpaceRole, backupTools as t } from "@turnpanel/api";
import type { CallContext, ToolRegistry } from "../registry/registry.js";
import type { SnapshotBrowser } from "./browse.js";
import type { RestoreAudit, RestoreService } from "./restore.js";
import type { BackupService } from "./service.js";
/**
 * The backups.* tools of the engine (backups.md section 10). Every one is `workspace_admin` but
 * `backups.snapshots.list` with a `spaceId` and `backups.shares.*`, which a space's admins may call for their space;
 * the broker decides that from each definition's `accessFor` and `spaceFrom`, so handlers don't check roles.
 * Browsing and restoring are registered by their own module.
 */
export function registerBackupTools(registry: ToolRegistry, service: BackupService): void {
  registry.implement(t.backupsTargetsList, () => ({ items: service.listTargets() }));

  registry.implement(t.backupsTargetsAdd, async (input, ctx) => {
    const added = await service.addTarget(input, ctx.principal.personId ?? null);
    ctx.audit({
      action: "backup.target_added",
      outcome: "success",
      target: { type: "backup_target", id: added.target.id },
      details: { name: input.name, bucket: input.bucket, joined: added.joined },
    });
    return { target: added.target, recoveryKey: added.recoveryKey, checks: added.checks };
  });

  registry.implement(t.backupsTargetsUpdate, async (input, ctx) => {
    const target = await service.updateTarget(input, ctx.principal.personId ?? null);
    ctx.audit({
      action: "backup.target_changed",
      outcome: "success",
      target: { type: "backup_target", id: target.id },
      details: {
        fields: Object.keys(input).filter((k) => k !== "targetId" && k !== "secretAccessKey"),
        keysReplaced: input.secretAccessKey !== undefined,
      },
    });
    return target;
  });

  registry.implement(t.backupsTargetsRemove, (input, ctx) => {
    const name = service.targets.require(input.targetId).name;
    service.removeTarget(input.targetId, input.confirmName);
    ctx.audit({
      action: "backup.target_removed",
      outcome: "success",
      target: { type: "backup_target", id: input.targetId },
      details: { name },
    });
    return { removed: true as const };
  });

  registry.implement(t.backupsTargetsTest, async (input) => {
    const result = await service.testTarget(input.targetId);
    return { ...result, target: service.targetView(service.targets.require(input.targetId)) };
  });

  registry.implement(t.backupsRecoveryKeyReplace, async (input, ctx) => {
    const recoveryKey = await service.replaceRecoveryKey(input.targetId);
    ctx.audit({
      action: "backup.recovery_key_replaced",
      outcome: "success",
      target: { type: "backup_target", id: input.targetId },
    });
    return { recoveryKey };
  });

  registry.implement(t.backupsPlanGet, (input) => service.planView(input.targetId));

  registry.implement(t.backupsPlanSet, (input, ctx) => {
    const plan = service.setPlan(input, ctx.principal.personId ?? null);
    ctx.audit({
      action: "backup.plan_changed",
      outcome: "success",
      target: { type: "backup_target", id: input.targetId },
      details: {
        enabled: plan.enabled,
        schedule: plan.schedule,
        retention: plan.retention,
        spaces: plan.scope.spaces === "all" ? "all" : plan.scope.spaces.length,
      },
    });
    return plan;
  });

  registry.implement(t.backupsRun, (input, ctx) => {
    const { run } = service.startRun(input.targetId, "manual");
    ctx.audit({
      action: "backup.run_started",
      outcome: "success",
      target: { type: "backup_target", id: input.targetId },
      details: { runId: run.id },
    });
    return run;
  });

  registry.implement(t.backupsRunsList, (input) => ({
    items: service.listRuns({ targetId: input.targetId, limit: input.limit }),
  }));

  registry.implement(t.backupsRunsCancel, (input, ctx) => {
    const run = service.cancelRun(input.runId);
    ctx.audit({
      action: "backup.run_cancelled",
      outcome: "success",
      target: { type: "backup_target", id: run.targetId },
      details: { runId: run.id },
    });
    return run;
  });

  registry.implement(t.backupsSnapshotsList, (input) => ({
    items: service.listSnapshots({ targetId: input.targetId, spaceId: input.spaceId }),
  }));

  registry.implement(t.backupsSnapshotPin, async (input, ctx) => {
    const point = await service.pinSnapshot(input.snapshotId, input.pinned);
    ctx.audit({
      action: "backup.snapshot_pinned",
      outcome: "success",
      target: { type: "restore_point", id: input.snapshotId },
      details: { pinned: input.pinned },
    });
    return point;
  });

  registry.implement(t.backupsSharesList, (input) => ({ items: service.listShares(input.spaceId) }));

  registry.implement(t.backupsSharesSet, (input) =>
    service.setShare(input.spaceId, input.shareId, input.backup),
  );
}

const r = backupRestoreTools;

/** The broker's answers about a person (broker.isWorkspaceAdmin, broker.effectiveSpaceRole). */
export interface BackupRoles {
  isOrgAdmin(personId: string): boolean;
  spaceRole(personId: string, spaceId: string): SpaceRole | undefined;
  /**
   * Computer or a local space where the deployment closes the host (`host_access`, space-runtime.md section 8): its
   * restore points are no one's, organization admins included, as the space itself is.
   */
  closed?(spaceId: string): boolean;
}

export interface BackupRestoreToolsDeps {
  browser: SnapshotBrowser;
  restore: RestoreService;
  roles: BackupRoles;
}

/**
 * Who may see a space's part of a restore point (backups.md section 7): organization admins every space, a space's
 * admins their space, members nothing. Asked of the broker by person, so a space that is gone is still an
 * organization admin's to restore.
 */
export function reach(ctx: CallContext, spaceId: string, roles: BackupRoles): "org" | "space" {
  const { principal } = ctx;
  const personId = principal.personId;
  if (!personId)
    throw new ApiError(
      "forbidden",
      "Restore points are for people: an admin of the organization or the space.",
    );
  if (principal.spaces !== "all" && !principal.spaces.includes(spaceId)) {
    throw new ApiError("forbidden", "This credential doesn't cover that space.");
  }
  if (roles.closed?.(spaceId)) throw new ApiError("not_found", "That space doesn't exist.");
  if (roles.isOrgAdmin(personId)) return "org";
  if (roles.spaceRole(personId, spaceId) === "admin") return "space";
  throw new ApiError(
    "forbidden",
    "Only organization admins and this space's admins can see its restore points. Ask one of them to restore what you need.",
  );
}

function restoreAudit(ctx: CallContext): RestoreAudit {
  return (e) => ctx.audit({ ...e, context: { request: ctx.requestId } });
}

export function registerBackupRestoreTools(registry: ToolRegistry, deps: BackupRestoreToolsDeps): void {
  registry.implement(r.backupsSnapshotBrowse, async (input, ctx) => {
    reach(ctx, input.spaceId, deps.roles);
    const listed = await deps.browser.browse(input.snapshotId, input.spaceId, input.path);
    ctx.audit({
      action: "backup.browsed",
      outcome: "success",
      target: { type: "space", id: input.spaceId, space: input.spaceId },
      details: { snapshotId: input.snapshotId, path: listed.path },
    });
    return listed;
  });

  registry.implement(r.backupsSnapshotDownload, async (input, ctx) => {
    reach(ctx, input.spaceId, deps.roles);
    const entry = await deps.browser.stat(input.snapshotId, input.spaceId, input.path);
    if (entry.type !== "file" && entry.type !== "dir") {
      throw new ApiError(
        "invalid_input",
        `${entry.spacePath} is a link or a special file, which can't be downloaded.`,
      );
    }
    const as: "file" | "zip" | "tar" =
      entry.type === "file"
        ? "file"
        : deps.browser.folderFormat(input.snapshotId, input.spaceId, entry.spacePath);
    ctx.audit({
      action: "backup.downloaded",
      outcome: "success",
      target: { type: "file", name: entry.spacePath, space: input.spaceId },
      details: { snapshotId: input.snapshotId, as },
    });
    return {
      name: as === "file" ? entry.name : `${entry.name}.${as}`,
      as,
      ...(as === "file" ? { size: entry.size } : {}),
    };
  });

  registry.implement(r.backupsRestoreFiles, (input, ctx) => {
    reach(ctx, input.spaceId, deps.roles);
    return deps.restore.restoreFiles(
      {
        snapshotId: input.snapshotId,
        spaceId: input.spaceId,
        paths: input.paths,
        personId: ctx.principal.personId as string,
      },
      restoreAudit(ctx),
    );
  });

  registry.implement(r.backupsRestoreSpace, (input, ctx) => {
    // `replace` was decided by the broker (organization admins only); `new` is the space's admins' too.
    reach(ctx, input.spaceId, deps.roles);
    return deps.restore.restoreSpace(
      {
        snapshotId: input.snapshotId,
        spaceId: input.spaceId,
        mode: input.mode,
        ...(input.name ? { name: input.name } : {}),
        personId: ctx.principal.personId as string,
      },
      restoreAudit(ctx),
    );
  });

  registry.implement(r.backupsRestoreStatus, (input, ctx) => {
    const personId = ctx.principal.personId;
    if (!personId) throw new ApiError("not_found", "There is no such restore.");
    return deps.restore.status(input.restoreId, personId, deps.roles.isOrgAdmin(personId));
  });

  registry.implement(r.backupsRestoreResume, (input, ctx) => {
    // With a space the broker checked its admin; without one, organization admins only.
    const resumed = input.spaceId ? deps.restore.resume([input.spaceId]) : deps.restore.resumeAll();
    for (const spaceId of resumed) {
      ctx.audit({
        action: "backup.restore_resumed",
        outcome: "success",
        target: { type: "space", id: spaceId, space: spaceId },
      });
    }
    return { resumed };
  });
}
