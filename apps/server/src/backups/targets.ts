import { readFileSync } from "node:fs";
import { ApiError, backupTools } from "@turnpanel/api";
import { z } from "zod";
import { type Database, readJson, writeJson } from "../storage/database.js";
import type { ResticRepository } from "./restic.js";

/**
 * Backup targets and their plans in the cluster database (backups.md sections 3 and 5). Secrets never sit in these
 * rows: an S3 target's secret access key is the organization secret `backup.target.<id>.secret_key` and every
 * repository password is `backup.repo.<id>.password`, both sealed under the organization data key (secrets.md).
 * A managed target's credentials and password stay in the files its managed target file names, read for each use.
 */

/** The organization secrets backups keep (put, reveal, delete), as `WorkspaceSecrets` offers them. */
export interface BackupSecretStore {
  put(input: { name: string; value: string; by: string | null }): unknown;
  reveal(name: string): string | undefined;
  delete(name: string): boolean;
}

export const secretKeyName = (targetId: string) => `backup.target.${targetId}.secret_key`;
export const passwordName = (targetId: string) => `backup.repo.${targetId}.password`;

/** The managed target file (backups.md section 3), written by whoever runs the machine. */
export const managedTargetFile = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "letters, digits, _ and -"),
  name: z.string().min(1).max(80),
  /** restic's repository address, `s3:https://<host>/<bucket>/<prefix>`. */
  repository: z.string().min(1),
  regionHint: z.string().optional(),
  credentialsFile: z.string().min(1),
  passwordFile: z.string().min(1),
  locked: z.literal(true).default(true),
  note: z.string().max(400).optional(),
  pathStyle: z.boolean().optional(),
  planEditable: z.boolean().default(false),
  /** The plan when it isn't editable here (TurnPanel Cloud: daily in the computer's window and zone). */
  plan: z
    .object({
      schedule: backupTools.backupSchedule,
      retention: backupTools.backupRetention,
      scope: backupTools.backupScope.optional(),
    })
    .optional(),
});
export type ManagedTargetFile = z.infer<typeof managedTargetFile>;

export const managedCredentials = z.object({
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  sessionToken: z.string().optional(),
  expiresAt: z.string().optional(),
});

/** What `backup_targets.managed` keeps of the file: everything but secrets. */
const managedColumn = managedTargetFile.omit({ plan: true });

export interface TargetRecord {
  id: string;
  name: string;
  kind: "s3" | "managed";
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  prefix: string;
  pathStyle: boolean;
  accessKeyId: string | null;
  managed: z.infer<typeof managedColumn> | null;
  recoveryKeyId: string | null;
  bytesUsed: number | null;
  createdBy: string | null;
  createdAt: string;
  lastOkAt: string | null;
  lastError: string | null;
  lastCheckAt: string | null;
  checkSlice: number;
  lastPruneAt: string | null;
  lastVerifyAt: string | null;
}

interface TargetRow {
  id: string;
  name: string;
  kind: "s3" | "managed";
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  prefix: string;
  path_style: number;
  access_key_id: string | null;
  managed: string | null;
  recovery_key_id: string | null;
  bytes_used: number | null;
  created_by: string | null;
  created_at: string;
  last_ok_at: string | null;
  last_error: string | null;
  last_check_at: string | null;
  check_slice: number;
  last_prune_at: string | null;
  last_verify_at: string | null;
}

function toRecord(r: TargetRow): TargetRecord {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    endpoint: r.endpoint,
    region: r.region,
    bucket: r.bucket,
    prefix: r.prefix,
    pathStyle: r.path_style === 1,
    accessKeyId: r.access_key_id,
    managed: r.managed ? readJson(managedColumn, r.managed, "backup_targets.managed") : null,
    recoveryKeyId: r.recovery_key_id,
    bytesUsed: r.bytes_used,
    createdBy: r.created_by,
    createdAt: r.created_at,
    lastOkAt: r.last_ok_at,
    lastError: r.last_error,
    lastCheckAt: r.last_check_at,
    checkSlice: r.check_slice,
    lastPruneAt: r.last_prune_at,
    lastVerifyAt: r.last_verify_at,
  };
}

export interface PlanRecord {
  targetId: string;
  enabled: boolean;
  schedule: backupTools.BackupSchedule;
  retention: backupTools.BackupRetention;
  scope: backupTools.BackupScope;
  updatedBy: string | null;
  updatedAt: string;
}

/** `s3:<endpoint>/<bucket>/<prefix>/turnpanel/<organizationId>` (backups.md section 1). */
export function s3Repository(
  o: { endpoint: string; bucket: string; prefix: string },
  organizationId: string,
): string {
  const prefix = o.prefix.replace(/^\/+|\/+$/g, "");
  return `s3:${o.endpoint.replace(/\/+$/, "")}/${o.bucket}/${prefix ? `${prefix}/` : ""}turnpanel/${organizationId}`;
}

/** The key prefix of the repository in the bucket, for the connection check. */
export function repositoryPrefix(prefix: string, organizationId: string): string {
  const p = prefix.replace(/^\/+|\/+$/g, "");
  return `${p ? `${p}/` : ""}turnpanel/${organizationId}`;
}

export class TargetStore {
  constructor(
    private readonly db: Database,
    private readonly secrets: BackupSecretStore,
    private readonly organizationId: () => string,
    private readonly clock: () => Date,
  ) {}

  list(): TargetRecord[] {
    return this.db.all<TargetRow>("select * from backup_targets order by created_at, id").map(toRecord);
  }

  get(id: string): TargetRecord | undefined {
    const r = this.db.get<TargetRow>("select * from backup_targets where id = ?", [id]);
    return r ? toRecord(r) : undefined;
  }

  require(id: string): TargetRecord {
    const t = this.get(id);
    if (!t) throw new ApiError("not_found", "There is no such backup target.", { targetId: id });
    return t;
  }

  requireEditable(id: string): TargetRecord {
    const t = this.require(id);
    if (t.kind === "managed")
      throw new ApiError(
        "forbidden",
        `"${t.name}" is managed by whoever runs this machine${t.managed?.note ? ` (${t.managed.note})` : ""}, so it can't be changed here.`,
        { reason: "managed" },
      );
    return t;
  }

  /** Where the repository is, without credentials, as it is shown. */
  repositoryOf(t: TargetRecord): string {
    if (t.kind === "managed") return t.managed?.repository ?? "";
    return s3Repository(
      { endpoint: t.endpoint ?? "", bucket: t.bucket ?? "", prefix: t.prefix },
      this.organizationId(),
    );
  }

  /** The repository with what opens it, read fresh (a managed target's credentials are refreshed outside). */
  open(t: TargetRecord, password?: string): ResticRepository {
    if (t.kind === "managed") {
      const m = t.managed;
      if (!m) throw new ApiError("unavailable", `The managed target "${t.name}" has no file.`);
      const creds = readCredentials(m.credentialsFile);
      return {
        repository: m.repository,
        password: password ?? readSecretFile(m.passwordFile, "password"),
        s3: {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
          region: m.regionHint ?? "auto",
          pathStyle: m.pathStyle === true,
        },
      };
    }
    const secret = this.secrets.reveal(secretKeyName(t.id));
    const pw = password ?? this.secrets.reveal(passwordName(t.id));
    if (!secret || !pw)
      throw new ApiError(
        "unavailable",
        `The keys of "${t.name}" are missing from this organization's secrets. Edit the target and give them again.`,
        { reason: "secrets_missing" },
      );
    return {
      repository: this.repositoryOf(t),
      password: pw,
      s3: {
        accessKeyId: t.accessKeyId ?? "",
        secretAccessKey: secret,
        region: t.region || "us-east-1",
        pathStyle: t.pathStyle,
      },
    };
  }

  insertS3(input: {
    id: string;
    name: string;
    endpoint: string;
    region: string | null;
    bucket: string;
    prefix: string;
    pathStyle: boolean;
    accessKeyId: string;
    secretAccessKey: string;
    password: string;
    recoveryKeyId: string | null;
    by: string | null;
  }): TargetRecord {
    const now = this.clock().toISOString();
    this.db.transaction(() => {
      this.db.run(
        `insert into backup_targets (id, name, kind, endpoint, region, bucket, prefix, path_style, access_key_id,
           recovery_key_id, created_by, created_at) values (?, ?, 's3', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.id,
          input.name,
          input.endpoint,
          input.region,
          input.bucket,
          input.prefix,
          input.pathStyle ? 1 : 0,
          input.accessKeyId,
          input.recoveryKeyId,
          input.by,
          now,
        ],
      );
      this.secrets.put({ name: secretKeyName(input.id), value: input.secretAccessKey, by: input.by });
      this.secrets.put({ name: passwordName(input.id), value: input.password, by: input.by });
      this.ensurePlan(input.id, input.by);
    });
    return this.require(input.id);
  }

  updateS3(
    id: string,
    change: {
      name?: string;
      endpoint?: string;
      region?: string | null;
      pathStyle?: boolean;
      accessKeyId?: string;
      secretAccessKey?: string;
    },
    by: string | null,
  ): TargetRecord {
    const t = this.requireEditable(id);
    this.db.transaction(() => {
      this.db.run(
        "update backup_targets set name = ?, endpoint = ?, region = ?, path_style = ?, access_key_id = ? where id = ?",
        [
          change.name ?? t.name,
          change.endpoint ?? t.endpoint,
          change.region !== undefined ? change.region : t.region,
          (change.pathStyle ?? t.pathStyle) ? 1 : 0,
          change.accessKeyId ?? t.accessKeyId,
          id,
        ],
      );
      if (change.secretAccessKey)
        this.secrets.put({ name: secretKeyName(id), value: change.secretAccessKey, by });
    });
    return this.require(id);
  }

  remove(id: string): void {
    this.db.transaction(() => {
      this.db.run("delete from backup_targets where id = ?", [id]);
      this.secrets.delete(secretKeyName(id));
      this.secrets.delete(passwordName(id));
    });
  }

  setPassword(id: string, password: string, by: string | null): void {
    this.secrets.put({ name: passwordName(id), value: password, by });
  }

  patch(
    id: string,
    fields: Partial<{
      recovery_key_id: string | null;
      bytes_used: number | null;
      last_ok_at: string | null;
      last_error: string | null;
      last_check_at: string | null;
      check_slice: number;
      last_prune_at: string | null;
      last_verify_at: string | null;
    }>,
  ): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    this.db.run(`update backup_targets set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, [
      ...keys.map((k) => (fields as Record<string, string | number | null>)[k] ?? null),
      id,
    ]);
  }

  /**
   * Brings the managed target in line with its file. A file that went away leaves the target (its restore points
   * stay browsable) with an error saying so; a file that can't be read says why.
   */
  syncManaged(path: string | undefined): { problem: string | null } {
    if (!path) return { problem: null };
    let file: ManagedTargetFile;
    try {
      file = managedTargetFile.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch (e) {
      const problem =
        (e as NodeJS.ErrnoException).code === "ENOENT"
          ? `The managed target file ${path} is missing.`
          : `The managed target file ${path} can't be used: ${e instanceof z.ZodError ? z.prettifyError(e) : (e as Error).message}`;
      for (const t of this.list().filter((x) => x.kind === "managed"))
        this.patch(t.id, { last_error: problem });
      return { problem };
    }
    const now = this.clock().toISOString();
    const managed = writeJson(managedColumn, managedColumn.parse(file), "backup_targets.managed");
    const existing = this.get(file.id);
    if (existing && existing.kind !== "managed")
      return { problem: `The managed target's id ${file.id} is already an ordinary target's.` };
    this.db.transaction(() => {
      if (existing) {
        this.db.run("update backup_targets set name = ?, managed = ? where id = ?", [
          file.name,
          managed,
          file.id,
        ]);
      } else {
        this.db.run(
          `insert into backup_targets (id, name, kind, prefix, managed, created_by, created_at)
           values (?, ?, 'managed', '', ?, null, ?)`,
          [file.id, file.name, managed, now],
        );
      }
      this.ensurePlan(file.id, null);
      if (!file.planEditable && file.plan) {
        const current = this.plan(file.id);
        const next = {
          schedule: file.plan.schedule,
          retention: file.plan.retention,
          scope: file.plan.scope ?? current.scope,
        };
        if (
          JSON.stringify(next) !==
          JSON.stringify({ schedule: current.schedule, retention: current.retention, scope: current.scope })
        )
          this.writePlan(file.id, { ...current, ...next, enabled: true }, null);
      }
    });
    return { problem: null };
  }

  // ------------------------------------------------------------------------------------------- plans

  ensurePlan(targetId: string, by: string | null): void {
    this.db.run(
      `insert or ignore into backup_plans (target_id, enabled, schedule, retention, scope, updated_by, updated_at)
       values (?, 1, ?, ?, ?, ?, ?)`,
      [
        targetId,
        JSON.stringify(backupTools.DEFAULT_SCHEDULE),
        JSON.stringify(backupTools.DEFAULT_RETENTION),
        JSON.stringify(backupTools.DEFAULT_SCOPE),
        by,
        this.clock().toISOString(),
      ],
    );
  }

  plan(targetId: string): PlanRecord {
    let r = this.db.get<{
      target_id: string;
      enabled: number;
      schedule: string;
      retention: string;
      scope: string;
      updated_by: string | null;
      updated_at: string;
    }>("select * from backup_plans where target_id = ?", [targetId]);
    if (!r) {
      this.require(targetId);
      this.ensurePlan(targetId, null);
      r = this.db.get("select * from backup_plans where target_id = ?", [targetId]);
      if (!r) throw new Error("The plan was not made.");
    }
    return {
      targetId: r.target_id,
      enabled: r.enabled === 1,
      schedule: readJson(backupTools.backupSchedule, r.schedule, "backup_plans.schedule"),
      retention: readJson(backupTools.backupRetention, r.retention, "backup_plans.retention"),
      scope: readJson(backupTools.backupScope, r.scope, "backup_plans.scope"),
      updatedBy: r.updated_by,
      updatedAt: r.updated_at,
    };
  }

  writePlan(
    targetId: string,
    p: Pick<PlanRecord, "enabled" | "schedule" | "retention" | "scope">,
    by: string | null,
  ): PlanRecord {
    this.db.run(
      "update backup_plans set enabled = ?, schedule = ?, retention = ?, scope = ?, updated_by = ?, updated_at = ? where target_id = ?",
      [
        p.enabled ? 1 : 0,
        writeJson(backupTools.backupSchedule, p.schedule, "backup_plans.schedule"),
        writeJson(backupTools.backupRetention, p.retention, "backup_plans.retention"),
        writeJson(backupTools.backupScope, p.scope, "backup_plans.scope"),
        by,
        this.clock().toISOString(),
        targetId,
      ],
    );
    return this.plan(targetId);
  }

  /** Whether the plan may be changed here: not a managed target's, unless its file allows it. */
  planEditable(t: TargetRecord): boolean {
    return t.kind !== "managed" || t.managed?.planEditable === true;
  }
}

function readSecretFile(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8").replace(/\r?\n$/, "");
  } catch (e) {
    throw new ApiError(
      "unavailable",
      `The managed target's ${what} file ${path} can't be read: ${(e as Error).message}`,
      {
        reason: "managed_file",
      },
    );
  }
}

function readCredentials(path: string): z.infer<typeof managedCredentials> {
  const text = readSecretFile(path, "credentials");
  try {
    return managedCredentials.parse(JSON.parse(text));
  } catch {
    throw new ApiError(
      "unavailable",
      `The managed target's credentials file ${path} isn't what it should be.`,
      {
        reason: "managed_file",
      },
    );
  }
}
