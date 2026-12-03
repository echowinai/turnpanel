import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { Readable } from "node:stream";
import { ApiError, backupRestoreTools, type Principal } from "@turnpanel/api";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { mediaType } from "../files/raw-route.js";
import type { AppEnv } from "../http/app.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { SnapshotBrowser } from "./browse.js";
import {
  listRestorePoints,
  markStagingReady,
  type RepositorySecret,
  repositorySecret,
  restoreEverything,
  type SetupRestoreDeps,
  type SetupTarget,
  setupTarget,
  stagingFolder,
} from "./setup-restore.js";

/** Types a browser shows in the app from the same route (`inline=1`): text, images and PDFs (backups.md section 7.1). */
export function previewable(type: string): boolean {
  return (
    type.startsWith("text/") ||
    type.startsWith("image/") ||
    type === "application/pdf" ||
    type === "application/json"
  );
}

/** The headers of a download: inline only for what previews, and never run (a space's HTML can't script this origin). */
export function downloadHeaders(o: {
  name: string;
  as: "file" | "zip" | "tar";
  size?: number;
  inline: boolean;
}): Record<string, string> {
  const type = o.as === "zip" ? "application/zip" : o.as === "tar" ? "application/x-tar" : mediaType(o.name);
  const inline = o.inline && o.as === "file" && previewable(type);
  return {
    "content-type": type,
    ...(o.size !== undefined ? { "content-length": String(o.size) } : {}),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(o.name)}`,
  };
}

/**
 * `GET /api/v1/backups/snapshots/<id>/download?space=<spaceId>&path=<path>[&inline=1]` (backups.md section 7.1). The
 * internal tool `backups.snapshot.download` decides and records it, through the registry as every call is; then the
 * file is streamed from `restic dump` (a folder as a zip), without ranges.
 */
export function mountBackupDownload(
  app: Hono<AppEnv>,
  deps: { registry: ToolRegistry; browser: SnapshotBrowser },
): void {
  app.get("/api/v1/backups/snapshots/:id/download", async (c) => {
    const principal = c.get("principal") as Principal | null;
    if (!principal) throw new ApiError("unauthenticated", "Sign in, or send an API key as a Bearer token.");
    const snapshotId = c.req.param("id");
    const spaceId = c.req.query("space");
    const path = c.req.query("path");
    if (!spaceId || !path)
      throw new ApiError("invalid_input", "Say which space and file with ?space=<spaceId>&path=<path>.");
    const decided = (await deps.registry.call({
      principal,
      tool: backupRestoreTools.backupsSnapshotDownload.name,
      input: { snapshotId, spaceId, path },
      requestId: c.get("requestId"),
    })) as { name: string; as: "file" | "zip" | "tar"; size?: number };
    const opened = await deps.browser.open(snapshotId, spaceId, path);
    const headers = downloadHeaders({
      name: decided.name,
      as: opened.as,
      ...(opened.size !== undefined && opened.as === "file" ? { size: opened.size } : {}),
      inline: c.req.query("inline") === "1",
    });
    if (opened.as === "file" && opened.size === 0) {
      opened.body.destroy();
      return new Response(null, { status: 200, headers });
    }
    return new Response(Readable.toWeb(opened.body) as ReadableStream<Uint8Array>, { status: 200, headers });
  });
}

// -- setup: "Restore from a backup" ---------------------------------------------------------------------------------

export interface SetupRestoreRouteDeps extends SetupRestoreDeps {
  dataDir: string;
  /**
   * The organization holds nothing worth keeping: no owner and no space but Computer, or on Personal the one person
   * its Welcome page makes and no space (backups.md section 7.4).
   */
  fresh(): boolean;
  /** A setup link's token that is valid now (not used up: the restore doesn't make an owner). */
  validSetupToken(token: string): boolean;
  nodeSecretKey(): Buffer;
  /** Ends the server so its service starts it again, which puts the restore in place (main.ts). */
  restart(): void;
  /** After a restore: the restore point's time and the organization's name (`workspace.settings.restored_from_backup`). */
  restoredFrom(): { at: string; organizationName: string } | undefined;
  log?(line: string): void;
  clock?: () => Date;
}

const keys = {
  recoveryKey: z.string().optional(),
  password: z.string().optional(),
  setupToken: z.string().optional(),
};
const openBody = setupTarget.extend(keys);
const startBody = z.object({
  openId: z.string().min(1),
  organizationId: z.string().min(1),
  snapshotId: z.string().min(1).default("latest"),
  setupToken: z.string().optional(),
});

/** `GET /api/v1/setup/restore`, as `backupRestoreTools.setupRestoreStatus` (the UI reads the same). */
export type SetupRestoreStatus = backupRestoreTools.SetupRestoreStatus;

const IDLE: SetupRestoreStatus = {
  state: "idle",
  phase: null,
  filesDone: 0,
  bytesDone: 0,
  bytesTotal: null,
  error: null,
  restoredFrom: null,
  organizationName: null,
};

/** An opened repository is kept for an hour, so the keys are sent once (`openId`). */
const OPEN_FOR_MS = 60 * 60 * 1000;

/**
 * The setup wizard's "Restore from a backup" (backups.md section 7.4, screens.md section 3): only while the
 * organization is fresh, from this machine or with the setup link, as owner setup is (identity.md section 6).
 *
 * - `POST /api/v1/setup/restore/open` `{ endpoint, region?, bucket, prefix?, pathStyle?, accessKeyId, secretAccessKey,
 *   recoveryKey | password }` answers `{ openId, organizations: [{ id, name, restorePoints }] }`.
 * - `POST /api/v1/setup/restore/start` `{ openId, organizationId, snapshotId }` starts the restore into
 *   `<data>/.restore-staging/`; when it is done the server restarts, and at start puts it in place of the fresh one.
 * - `GET /api/v1/setup/restore` says how it is going, and after the restart keeps answering `done` with
 *   `restoredFrom`, which the app's banner reads.
 */
export function mountSetupRestore(app: Hono<AppEnv>, deps: SetupRestoreRouteDeps): void {
  let current: SetupRestoreStatus | undefined;
  const opened = new Map<
    string,
    { target: SetupTarget; secret: RepositorySecret; until: number; names: Map<string, string> }
  >();
  const now = () => (deps.clock?.() ?? new Date()).getTime();

  const guard = (c: Context<AppEnv>, token: string | undefined) => {
    if (!deps.fresh()) {
      throw new ApiError(
        "conflict",
        "This organization is already set up, and a restore never overwrites one. Restore into a new installation, or restore spaces from Settings > Backups.",
      );
    }
    const { origin } = c.get("origin");
    if (origin === "internal") throw new ApiError("not_found", "Setup can't be done from inside a space.");
    if (origin !== "local" && !(token && deps.validSetupToken(token))) {
      throw new ApiError(
        "forbidden",
        "Restoring from another machine needs the setup link the server printed. Run `turnpanel setup-link` on the server for a fresh one.",
      );
    }
  };

  app.post("/api/v1/setup/restore/open", async (c) => {
    const parsed = openBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success)
      throw new ApiError("invalid_input", "Give the bucket's address, its name and the keys.");
    guard(c, parsed.data.setupToken);
    const { recoveryKey, password, setupToken: _t, ...target } = parsed.data;
    const s = repositorySecret.safeParse({
      recoveryKey: recoveryKey || undefined,
      password: password || undefined,
    });
    if (!s.success) throw new ApiError("invalid_input", "Give the recovery key or the repository password.");
    const organizations = await listRestorePoints(deps, target, s.data);
    for (const [id, o] of opened) if (o.until < now()) opened.delete(id);
    const openId = `opn_${randomBytes(12).toString("hex")}`;
    opened.set(openId, {
      target,
      secret: s.data,
      until: now() + OPEN_FOR_MS,
      names: new Map(organizations.map((o) => [o.id, o.name])),
    });
    return c.json({ openId, organizations });
  });

  app.get("/api/v1/setup/restore", (c) => {
    if (current) return c.json(current);
    const done = deps.restoredFrom();
    return c.json(
      done
        ? { ...IDLE, state: "done", restoredFrom: done.at, organizationName: done.organizationName }
        : IDLE,
    );
  });

  app.post("/api/v1/setup/restore/start", async (c) => {
    const parsed = startBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success)
      throw new ApiError("invalid_input", "Say which opened repository, organization and restore point.");
    guard(c, parsed.data.setupToken);
    const open = opened.get(parsed.data.openId);
    if (!open || open.until < now()) {
      throw new ApiError(
        "not_found",
        "That repository was opened too long ago. Open it again with its keys.",
      );
    }
    if (current?.state === "running")
      throw new ApiError("conflict", "A restore is already running. Wait for it to finish.");
    const into = stagingFolder(deps.dataDir);
    const organizationName = open.names.get(parsed.data.organizationId) ?? null;
    const status = (patch: Partial<SetupRestoreStatus>): SetupRestoreStatus => {
      current = { ...(current ?? IDLE), organizationName, ...patch };
      return current;
    };
    status({ state: "running", phase: "Starting", error: null });
    void (async () => {
      try {
        // What a cut-short attempt left is thrown away; a restore always starts from an empty folder.
        rmSync(into, { recursive: true, force: true });
        const result = await restoreEverything(deps, {
          target: open.target,
          secret: open.secret,
          organizationId: parsed.data.organizationId,
          snapshot: parsed.data.snapshotId,
          into,
          nodeSecretKey: deps.nodeSecretKey(),
          progress: (phase) => void status({ phase }),
        });
        markStagingReady(deps.dataDir, result);
        opened.delete(parsed.data.openId);
        status({
          phase: "Starting the restored organization",
          restoredFrom: result.at,
          filesDone: result.spaces.length,
        });
        deps.log?.(`Restored the backup of ${result.at}; restarting to start it.`);
        deps.restart();
      } catch (e) {
        const err = ApiError.from(e);
        status({ state: "failed", phase: null, error: err.message });
        deps.log?.(`Restoring from a backup failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return c.json(current, 202);
  });
}
