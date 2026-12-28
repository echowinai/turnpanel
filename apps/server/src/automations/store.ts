import type { automationTools } from "@turnpanel/api";
import type { Database } from "../storage/database.js";

type RunStatus = automationTools.RunStatus;

/** The `automations` table: state only, the definition is the file (automations.md §1). */
export interface AutomationRow {
  id: string;
  file: string;
  definition_hash: string;
  valid: 0 | 1;
  error: string | null;
  enabled: 0 | 1;
  next_run_at: string | null;
  last_run_at: string | null;
  webhook_secret_hash: string | null;
  webhook_secret_ciphertext: Uint8Array | null;
  webhook_secret_nonce: Uint8Array | null;
  run_as_consent: string | null;
  created_at: string;
  /** "director" when a Director made it (director.md section 7). */
  created_via?: "director" | null;
}

export interface RunRow {
  id: string;
  automation_id: string;
  started_at: string;
  ended_at: string | null;
  status: RunStatus;
  job_id: string | null;
  output_blob_id: string | null;
  trigger: string | null;
  scheduled_for: string | null;
  reason: string | null;
  exit_code: number | null;
  attempt: number;
}

export interface Consent {
  member: string;
  definitionHash: string;
}

export const ACTIVE_STATUSES: readonly RunStatus[] = ["queued", "running"];

export class AutomationStore {
  constructor(private readonly db: Database) {}

  get(id: string): AutomationRow | undefined {
    return this.db.get<AutomationRow>("select * from automations where id = ?", [id]);
  }

  byFile(file: string): AutomationRow | undefined {
    return this.db.get<AutomationRow>("select * from automations where file = ?", [file]);
  }

  all(): AutomationRow[] {
    return this.db.all<AutomationRow>("select * from automations order by file");
  }

  insert(
    row: Pick<
      AutomationRow,
      "id" | "file" | "definition_hash" | "valid" | "error" | "enabled" | "created_at"
    >,
  ): void {
    this.db.run(
      "insert into automations (id, file, definition_hash, valid, error, enabled, created_at) values (?, ?, ?, ?, ?, ?, ?)",
      [row.id, row.file, row.definition_hash, row.valid, row.error, row.enabled, row.created_at],
    );
  }

  setDefinition(
    id: string,
    v: { hash: string; valid: boolean; error: string | null; enabled: boolean; nextRunAt: string | null },
  ): void {
    this.db.run(
      "update automations set definition_hash = ?, valid = ?, error = ?, enabled = ?, next_run_at = ? where id = ?",
      [v.hash, v.valid ? 1 : 0, v.error, v.enabled ? 1 : 0, v.nextRunAt, id],
    );
  }

  setNextRun(id: string, nextRunAt: string | null): void {
    this.db.run("update automations set next_run_at = ? where id = ?", [nextRunAt, id]);
  }

  setLastRun(id: string, at: string): void {
    this.db.run("update automations set last_run_at = ? where id = ?", [at, id]);
  }

  /** `hash` is the SHA-256 bearer tokens are compared with; `sealed` is the secret itself, encrypted. */
  setWebhookSecret(
    id: string,
    value: { hash: string; ciphertext: Uint8Array; nonce: Uint8Array } | null,
  ): void {
    this.db.run(
      "update automations set webhook_secret_hash = ?, webhook_secret_ciphertext = ?, webhook_secret_nonce = ? where id = ?",
      [value?.hash ?? null, value?.ciphertext ?? null, value?.nonce ?? null, id],
    );
  }

  setConsent(id: string, consent: Consent | null): void {
    this.db.run("update automations set run_as_consent = ? where id = ?", [
      consent ? JSON.stringify(consent) : null,
      id,
    ]);
  }

  delete(id: string): void {
    this.db.run("delete from automations where id = ?", [id]);
  }

  consentOf(row: AutomationRow): Consent | null {
    if (!row.run_as_consent) return null;
    try {
      const c = JSON.parse(row.run_as_consent) as Partial<Consent>;
      return typeof c.member === "string" && typeof c.definitionHash === "string"
        ? { member: c.member, definitionHash: c.definitionHash }
        : null;
    } catch {
      return null;
    }
  }

  // Webhook deliveries and groups (automations.md §3)

  /** The run an earlier delivery with this key started, while it is remembered. */
  delivery(automationId: string, key: string, at: string): { runId: string | null } | undefined {
    const row = this.db.get<{ run_id: string | null }>(
      "select run_id from automation_webhook_deliveries where automation_id = ? and key = ? and expires_at > ?",
      [automationId, key, at],
    );
    return row ? { runId: row.run_id } : undefined;
  }

  /** Remembers a delivery until `expiresAt`, dropping expired ones and keeping the `keep` newest per automation. */
  rememberDelivery(
    automationId: string,
    v: { key: string; runId: string; at: string; expiresAt: string; keep: number },
  ): void {
    this.db.run("delete from automation_webhook_deliveries where expires_at <= ?", [v.at]);
    this.db.run(
      `insert into automation_webhook_deliveries (automation_id, key, run_id, received_at, expires_at) values (?, ?, ?, ?, ?)
       on conflict (automation_id, key) do update set run_id = excluded.run_id, received_at = excluded.received_at,
         expires_at = excluded.expires_at`,
      [automationId, v.key, v.runId, v.at, v.expiresAt],
    );
    this.db.run(
      `delete from automation_webhook_deliveries where automation_id = ? and key not in
         (select key from automation_webhook_deliveries where automation_id = ? order by received_at desc, rowid desc limit ?)`,
      [automationId, automationId, v.keep],
    );
  }

  /** Forgets the deliveries these runs came from, so the sender can deliver them again (their runs didn't succeed). */
  forgetDeliveries(runIds: readonly string[]): void {
    for (const runId of runIds) {
      this.db.run("delete from automation_webhook_deliveries where run_id = ?", [runId]);
    }
  }

  /** The job a group's calls continue, unless the group has been quiet since `since`. */
  groupJob(automationId: string, key: string, since: string): string | undefined {
    return this.db.get<{ job_id: string }>(
      "select job_id from automation_webhook_groups where automation_id = ? and key = ? and updated_at > ?",
      [automationId, key, since],
    )?.job_id;
  }

  /** Points a group at a job, keeping the `keep` most recently used groups per automation. */
  setGroupJob(automationId: string, v: { key: string; jobId: string; at: string; keep: number }): void {
    this.db.run(
      `insert into automation_webhook_groups (automation_id, key, job_id, updated_at) values (?, ?, ?, ?)
       on conflict (automation_id, key) do update set job_id = excluded.job_id, updated_at = excluded.updated_at`,
      [automationId, v.key, v.jobId, v.at],
    );
    this.db.run(
      `delete from automation_webhook_groups where automation_id = ? and key not in
         (select key from automation_webhook_groups where automation_id = ? order by updated_at desc limit ?)`,
      [automationId, automationId, v.keep],
    );
  }

  // Runs

  insertRun(r: {
    id: string;
    automationId: string;
    startedAt: string;
    status: RunStatus;
    trigger: string;
    scheduledFor: string | null;
    reason: string | null;
    attempt: number;
    endedAt?: string;
  }): void {
    this.db.run(
      `insert into automation_runs (id, automation_id, started_at, ended_at, status, trigger, scheduled_for, reason, attempt)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        r.id,
        r.automationId,
        r.startedAt,
        r.endedAt ?? null,
        r.status,
        r.trigger,
        r.scheduledFor,
        r.reason,
        r.attempt,
      ],
    );
  }

  run(id: string): RunRow | undefined {
    return this.db.get<RunRow>("select * from automation_runs where id = ?", [id]);
  }

  updateRun(
    id: string,
    patch: Partial<{
      status: RunStatus;
      startedAt: string;
      endedAt: string;
      jobId: string;
      outputBlobId: string;
      reason: string | null;
      exitCode: number | null;
    }>,
  ): void {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    const add = (column: string, value: string | number | null | undefined) => {
      if (value === undefined) return;
      sets.push(`${column} = ?`);
      params.push(value);
    };
    add("status", patch.status);
    add("started_at", patch.startedAt);
    add("ended_at", patch.endedAt);
    add("job_id", patch.jobId);
    add("output_blob_id", patch.outputBlobId);
    add("reason", patch.reason);
    add("exit_code", patch.exitCode);
    if (!sets.length) return;
    this.db.run(`update automation_runs set ${sets.join(", ")} where id = ?`, [...params, id]);
  }

  activeRuns(automationId: string): RunRow[] {
    return this.db.all<RunRow>(
      "select * from automation_runs where automation_id = ? and status in ('queued', 'running')",
      [automationId],
    );
  }

  lastRun(automationId: string): RunRow | undefined {
    return this.db.get<RunRow>(
      "select * from automation_runs where automation_id = ? and status not in ('queued', 'skipped') order by started_at desc, id desc limit 1",
      [automationId],
    );
  }

  /** Newest first. The cursor is the last run id of the previous page (ids sort by time). */
  runs(opts: { automationId?: string; cursor?: string; limit: number }): {
    items: RunRow[];
    next: string | null;
  } {
    const where: string[] = [];
    const params: string[] = [];
    if (opts.automationId) {
      where.push("automation_id = ?");
      params.push(opts.automationId);
    }
    if (opts.cursor) {
      where.push("id < ?");
      params.push(opts.cursor);
    }
    const rows = this.db.all<RunRow>(
      `select * from automation_runs ${where.length ? `where ${where.join(" and ")}` : ""} order by started_at desc, id desc limit ${opts.limit + 1}`,
      params,
    );
    const items = rows.slice(0, opts.limit);
    return { items, next: rows.length > opts.limit ? (items.at(-1)?.id ?? null) : null };
  }

  /** Runs a previous process left going: nobody is watching them any more (automations.md §5). */
  interruptStale(at: string): string[] {
    const stale = this.db.all<{ id: string }>(
      "select id from automation_runs where status in ('queued', 'running')",
    );
    for (const r of stale) {
      this.db.run(
        "update automation_runs set status = 'interrupted', ended_at = ?, reason = ? where id = ?",
        [at, "The server restarted while this run was going.", r.id],
      );
    }
    return stale.map((r) => r.id);
  }
}
