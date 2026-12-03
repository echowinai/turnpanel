import { existsSync, readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import type { ServerConfig } from "@turnpanel/config";
import type { Context, Next } from "hono";
import type { ResticRepository } from "../backups/restic.js";
import type { BackupService } from "../backups/service.js";
import type { AppEnv } from "../http/app.js";
import { MoveSource, type MoveSourceDeps, type ServerMode } from "../move/source.js";
import { MoveTarget, type MoveTargetDeps } from "../move/target.js";
import type { Database } from "../storage/database.js";

/**
 * Moving the organization to another machine (migration.md): the source and the target from the server's parts, and
 * the server's moving and moved modes (sections 6.1 and 6.4).
 */

export interface MoveComposeDeps {
  /** How long the target's health gate lets a just-started organization settle (target.ts). */
  gateSettleMs?: number;
  config: ServerConfig;
  cluster: Database;
  dataDir: string;
  nodeId: string;
  version: string;
  backups: BackupService;
  secrets: MoveSourceDeps["secrets"];
  organization(): { id: string; name: string };
  sourceUrls(): string[];
  spaces(): { id: string; name: string; sandbox: string; bytes: number }[];
  otherNodes(): { id: string; name: string }[];
  criticalChecks?(): Promise<string[]>;
  quiesce(moveId: string): Promise<void>;
  resume(): Promise<void>;
  tunnel: { stop(): Promise<void>; start(): Promise<void> };
  fresh(): boolean;
  nodeSecretKey(): Buffer;
  sandbox(): { containers: boolean; vms: boolean };
  restart(): void;
  health?: MoveTargetDeps["health"];
  stopOrganization?(): Promise<void>;
  audit(action: string, details: Record<string, unknown>, actor?: string): void;
  log?: { info(msg: string): void; warn(msg: string): void };
  fetch?: typeof fetch;
}

/** What `move_repository_file` names (section 4.4): the repository TurnPanel Cloud gives the move. */
function cloudRepository(config: ServerConfig): { repo: ResticRepository; moveId?: string } | undefined {
  const file = config.values.moveRepositoryFile as string | undefined;
  if (!file || !existsSync(file)) return undefined;
  try {
    const m = JSON.parse(readFileSync(file, "utf8")) as {
      moveId?: string;
      repository: string;
      regionHint?: string;
      credentialsFile: string;
    };
    const c = JSON.parse(readFileSync(m.credentialsFile, "utf8")) as {
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
    };
    return {
      repo: {
        repository: m.repository,
        s3: {
          accessKeyId: c.accessKeyId,
          secretAccessKey: c.secretAccessKey,
          ...(c.sessionToken ? { sessionToken: c.sessionToken } : {}),
          region: m.regionHint || "auto",
        },
      },
      ...(m.moveId ? { moveId: m.moveId } : {}),
    };
  } catch {
    return undefined;
  }
}

export function composeMove(d: MoveComposeDeps) {
  let mode: ServerMode = { mode: "normal" };
  const source = new MoveSource({
    db: d.cluster,
    dataDir: d.dataDir,
    nodeId: d.nodeId,
    version: d.version,
    secrets: d.secrets,
    organization: d.organization,
    sourceUrls: d.sourceUrls,
    restic: (repo) => d.backups.resticFor(repo),
    snapshot: async (o) => {
      const s = await d.backups.snapshot({ ...o, scope: "all" });
      return { resticId: s.summary.snapshotId, bytes: s.summary.totalBytes, partial: s.partial };
    },
    backupRepository: (targetId) => ({ repo: d.backups.repositoryOf(targetId), endpoint: "" }),
    cloudRepository: () => cloudRepository(d.config),
    spaces: d.spaces,
    otherNodes: d.otherNodes,
    ...(d.criticalChecks ? { criticalChecks: d.criticalChecks } : {}),
    airGapped: () => d.config.values.airGap === true,
    quiesce: d.quiesce,
    resume: d.resume,
    tunnel: d.tunnel,
    licenceFromConfig: () => Boolean(d.config.values.tunnelLicenceFile),
    setMode: (m) => {
      mode = m;
    },
    audit: d.audit,
    ...(d.log ? { log: d.log } : {}),
  });
  // Now, before the server starts any space: one that moved away stays stopped (source.ts restoreMode). First, on a
  // machine the organization moved to, the source's moves that came with it go.
  source.forgetCopiedMoves(
    d.cluster.get<{ at: string | null }>(
      "select json_extract(settings, '$.moved_from.at') as at from workspace limit 1",
    )?.at,
  );
  source.restoreMode();
  const target: MoveTarget = new MoveTarget({
    cloudRepository: () => cloudRepository(d.config),
    dataDir: d.dataDir,
    version: d.version,
    fresh: d.fresh,
    personal: () => d.config.values.variant === "personal",
    nodeSecretKey: d.nodeSecretKey,
    restic: (repo) => d.backups.resticFor(repo),
    sandbox: d.sandbox,
    publicAddresses: () => d.sourceUrls(),
    restart: d.restart,
    ...(d.health ? { health: d.health } : {}),
    ...(d.gateSettleMs !== undefined ? { gateSettleMs: d.gateSettleMs } : {}),
    startTunnel: () => d.tunnel.start(),
    // An undo or a rollback after the switch (section 7): this copy stops and points at the source again.
    stopOrganization:
      d.stopOrganization ??
      (async () => {
        await d.quiesce("undo").catch(() => undefined);
        await d.tunnel.stop().catch(() => undefined);
        const st = target.status();
        mode = { mode: "moved", moveId: st.moveId ?? "", to: st.source ?? "", at: new Date().toISOString() };
      }),
    ...(d.fetch ? { fetch: d.fetch } : {}),
    ...(d.log ? { log: d.log } : {}),
  });

  /** The paths a moving or moved server still answers: the move's own, sign-in, health and the move tools. */
  const open = (path: string) =>
    path.startsWith("/api/v1/move/") ||
    path.startsWith("/api/v1/setup/move") ||
    path === "/api/v1/health" ||
    path.startsWith("/api/auth/") ||
    path.startsWith("/api/v1/tools/move.") ||
    path === "/api/v1/me";

  /** Sections 6.1 and 6.4: everything else answers 503 while moving and 410 once moved. */
  const middleware = async (c: Context<AppEnv>, next: Next) => {
    const receiving = ["waiting_confirmation", "seeding", "ready", "switching"].includes(
      target.status().state,
    );
    if (
      mode.mode === "normal" &&
      receiving &&
      c.req.path.startsWith("/api/") &&
      c.req.method !== "GET" &&
      !c.req.path.startsWith("/api/v1/setup/move") &&
      !c.req.path.startsWith("/api/auth/") &&
      c.req.path !== "/api/v1/personal/session"
    ) {
      return c.json(
        {
          error: {
            code: "conflict",
            message: "This installation is receiving a move. Finish or cancel it before making changes.",
          },
        },
        409,
      );
    }
    if (mode.mode === "normal" || open(c.req.path)) return next();
    const api = c.req.path.startsWith("/api/");
    if (mode.mode === "moving") {
      return api
        ? c.json(
            {
              error: {
                code: "unavailable",
                message: "This organization is moving to another machine. It will be back in a few minutes.",
                details: { reason: "moving", moveId: mode.moveId },
              },
            },
            503,
          )
        : c.html(
            page(
              "Moving to another machine",
              "This organization is moving to another machine. It will be back in a few minutes.",
            ),
            503,
          );
    }
    const to = mode.to;
    return api
      ? c.json(
          {
            error: {
              code: "gone",
              message: `This organization moved to ${to}.`,
              details: { reason: "moved", to, moveId: mode.moveId },
            },
          },
          410,
        )
      : c.html(
          page(
            "This organization moved",
            `This organization moved to <a href="${escapeHtml(to)}">${escapeHtml(to)}</a> on ${escapeHtml(mode.at.slice(0, 10))}.`,
          ),
          410,
        );
  };

  let timer: NodeJS.Timeout | undefined;
  return {
    source,
    target,
    middleware,
    mode: () => mode,
    start() {
      source.restoreMode();
      void target.resume();
      timer = setInterval(() => void source.tick(), 15_000);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      target.stop();
    },
    platform: { platform: platform(), arch: arch() },
  };
}

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string,
  );

function page(title: string, html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:20vh auto;padding:0 1rem;color:#1d2433}h1{font-size:1.5rem}@media(prefers-color-scheme:dark){body{background:#12161f;color:#e6e9ef}a{color:#8fb3ff}}</style>
</head><body><h1>${escapeHtml(title)}</h1><p>${html}</p></body></html>`;
}
