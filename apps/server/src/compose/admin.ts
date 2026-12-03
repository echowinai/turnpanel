import type { KeyObject } from "node:crypto";
import { ApiError, type AuditAction, type settingsTools } from "@turnpanel/api";
import type { Settings } from "@turnpanel/config";
import type { AccountConnection } from "../account/account-connection.js";
import { buildHostCommands } from "../admin/commands.js";
import { AdminServer } from "../admin/socket.js";
import type { AuditLog } from "../audit/log.js";
import type { BackupService } from "../backups/service.js";
import type { ClusterService } from "../cluster/index.js";
import { readLogs } from "../health/logger.js";
import type { HealthService } from "../health/service.js";
import { createPasswordLink } from "../identity/password-link.js";
import { createOwner, createSigninLink, type IdentityContext } from "../identity/people.js";
import { passwordsOff, turnpanelOnly } from "../identity/sign-in-methods.js";
import { revokeTurnpanelSessions, unlinkTurnpanelUser } from "../identity/turnpanel-admin.js";
import type { BaseImageReadiness } from "../machine/base-images.js";
import type { MoveSource } from "../move/source.js";
import type { MoveTarget } from "../move/target.js";
import type { KeySource } from "../secrets/node-key.js";
import { cannotRotate, type NodeKeyStore } from "../secrets/node-key-store.js";
import { rotateNodeKey } from "../secrets/rotation.js";
import { SecretStore } from "../secrets/store.js";
import type { SpaceContexts } from "../spaces/space-contexts.js";
import type { SpaceManager } from "../spaces/space-manager.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
export interface Rotation {
  /** Rotates the node key, or finishes a rotation that was cut short. */
  rotate(): Promise<{
    lines: string[];
    resumed: boolean;
  }>;
  /** Finishes a rotation that was cut short, before anything reads a secret. Returns what it did, if anything. */
  resume(): Promise<string | undefined>;
}

/** Rotation of the node secret key over the stores that hold secrets (secrets/rotation.ts). */
export function composeRotation(o: {
  node: {
    id: string;
  };
  db: Database;
  store: SpaceStore;
  contexts: () => SpaceContexts;
  nodeKey: {
    get(): Buffer;
    set(key: Buffer): void;
  };
  keySource: KeySource | undefined;
  keyStore: NodeKeyStore | undefined;
  record: (details: Record<string, unknown>) => void;
}): Rotation {
  const rotate = async (): Promise<{
    lines: string[];
    resumed: boolean;
  }> => {
    if (!o.keyStore) throw new ApiError("unavailable", cannotRotate(o.keySource));
    const result = await rotateNodeKey({
      keyStore: o.keyStore,
      holder: o.nodeKey,
      nodeId: o.node.id,
      cluster: o.db,
      spaces: () =>
        o.store
          .all({
            includeArchived: true,
          })
          .filter((s) => s.homeNodeId === o.node.id)
          .map((s) => {
            const db = o.contexts().get(s.id).db;
            return {
              spaceId: s.id,
              db,
              rekeySecrets: (from, to) => new SecretStore(s.id, db, to).rekey(from, to),
            };
          }),
      audit: o.record,
    });
    return {
      resumed: result.resumed,
      lines: [
        `${result.resumed ? "Finished the interrupted rotation" : "Rotated the node key"}: ${result.spaceSecrets} space secrets, ${result.webhookSecrets} webhook secrets${result.dataKeyWrapped ? " and this node's copy of the organization key" : ""} are under the new key now, and the old key is gone.`,
        "Restart TurnPanel when convenient. Sign-in cookies and job tokens are derived from the key, so people sign in again and running jobs start new tokens after the restart.",
      ],
    };
  };
  return {
    rotate,
    async resume() {
      if (!o.keyStore || (await o.keyStore.pending()) === undefined) return undefined;
      return (await rotate()).lines[0];
    },
  };
}
export interface AdminParts {
  server: AdminServer;
}

/** The local admin socket and the host commands behind it (docs/specs/cli.md section 3). */
export function composeAdmin(o: {
  dataDir: string;
  version: string;
  node: {
    id: string;
    name: string;
  };
  cluster: ClusterService;
  db: Database;
  health: HealthService;
  audit: AuditLog;
  auditPublicKey: KeyObject;
  store: SpaceStore;
  manager: SpaceManager;
  contexts: () => SpaceContexts;
  identity: IdentityContext;
  account: AccountConnection;
  /** The key that signs password links; the same one the link page verifies with. */
  linkKey: Buffer;
  nodeKey: {
    get(): Buffer;
  };
  dataKey: {
    get(): Buffer;
  };
  rotation: Rotation;
  directUrl: () => string;
  publicUrl: () => string;
  publicSource: () => "domain" | "tunnel" | "local";
  setupLink: () => string | null;
  /** The tunnel manager's readout, for `status --json`. */
  tunnel?: () => settingsTools.TunnelStatus | undefined;
  /** Whether the base image spaces boot is here, for `status --json`'s `ready`. */
  baseImage?: () => BaseImageReadiness;
  logsDir: string;
  log: (line: string) => void;
  /** The organization's `sign_in_methods`, so `users reset` says when there are no passwords. */
  methods?: () => Pick<Settings, "signInMethods">;
  /** The backup engine, for `backup paths`, `backups run` and `status --json`. */
  backups?: BackupService;
  /** The move (migration.md section 10), read when a `move` command runs. */
  move?: () => { source: MoveSource; target: MoveTarget };
}): AdminParts {
  const recordAudit = (action: AuditAction, details: Record<string, unknown>): void => {
    o.audit.record({
      actor: {
        type: "system",
        id: "system",
        via: "cli",
      },
      action,
      outcome: "success",
      details,
    });
  };
  const commands = buildHostCommands({
    version: o.version,
    node: o.node,
    dataDir: o.dataDir,
    cluster: o.cluster,
    db: o.db,
    health: o.health,
    audit: o.audit,
    auditPublicKey: o.auditPublicKey,
    spaces: () =>
      o.store.all({
        includeArchived: true,
      }),
    vmStatus: (id) => o.manager.status(id),
    directUrl: o.directUrl,
    publicUrl: o.publicUrl,
    publicSource: o.publicSource,
    setupLink: o.setupLink,
    tunnel: o.tunnel,
    ...(o.baseImage ? { baseImage: o.baseImage } : {}),
    account: o.account,
    createOwner: (input) => createOwner(o.identity, input),
    ownerExists: () => Boolean(o.db.get("select 1 as x from people where role = 'owner'")),
    setOrganizationName: (name) => {
      const old =
        o.db.get<{
          name: string;
        }>("select name from workspace limit 1")?.name ?? null;
      if (old === name) return;
      o.db.run("update workspace set name = ?", [name]);
      o.audit.record({
        actor: {
          type: "system",
          id: "system",
          via: "cli",
        },
        action: "workspace.setting_changed",
        outcome: "success",
        target: {
          type: "setting",
          name: "name",
        },
        details: {
          key: "name",
          old,
          new: name,
          source: "cli",
        },
      });
    },
    setComputerName: (name) => {
      const computer = o.store
        .all({
          includeArchived: true,
        })
        .find((s) => s.kind === "super" && s.homeNodeId === o.node.id);
      if (!computer || computer.name === name) return;
      o.store.update(computer.id, {
        name,
      });
      o.audit.record({
        actor: {
          type: "system",
          id: "system",
          via: "cli",
        },
        action: "space.updated",
        outcome: "success",
        target: {
          type: "space",
          id: computer.id,
          name,
        },
        details: {
          old: computer.name,
          new: name,
          source: "cli",
        },
      });
    },
    signinLink: (personId) => createSigninLink(o.identity, personId).token,
    passwordLink: (personId) => createPasswordLink(o.identity, o.linkKey, personId),
    passwordsOff: () => (o.methods ? passwordsOff(o.methods()) : undefined),
    webSetupOff: () =>
      o.methods && turnpanelOnly(o.methods())
        ? "This organization signs in only with TurnPanel, so there is no setup link: its owner is made on the server with `turnpanel setup`."
        : undefined,
    revokeTurnpanelSessions: (userId) => revokeTurnpanelSessions(o.identity, userId),
    unlinkTurnpanelUser: (userId) => unlinkTurnpanelUser(o.identity, userId),
    nodeKey: () => o.nodeKey.get(),
    dataKey: () => o.dataKey.get(),
    rotateKey: o.rotation.rotate,
    recordAudit,
    ...(o.backups
      ? {
          backups: o.backups,
        }
      : {}),
    ...(o.move ? { move: o.move } : {}),
    logsDir: o.logsDir,
    readLogs: (q) =>
      readLogs({
        dir: o.logsDir,
        level: "debug",
        limit: q.limit,
        ...(q.space
          ? {
              space: q.space,
            }
          : {}),
        ...(q.since
          ? {
              since: q.since,
            }
          : {}),
      }),
  });
  return {
    server: new AdminServer({
      dataDir: o.dataDir,
      commands,
      version: o.version,
      log: o.log,
    }),
  };
}
