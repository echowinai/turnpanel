import { ApiError, DIRECTOR_DEFAULTS, type DirectorPauseReason, directorTools } from "@turnpanel/api";
import type { Database, Params } from "../storage/database.js";

/** One organization admin's Director (director.md section 10, `director_settings` in section 14). */
export interface DirectorSettings {
  personId: string;
  spaceId: string | null;
  jobId: string | null;
  enabled: boolean;
  pausedReason: DirectorPauseReason | null;
  harness: string;
  model: string | null;
  modelOptions: Record<string, string>;
  permissionMode: string | null;
  budgetUsdMonth: number | null;
  heartbeatMinutes: number | null;
  publicReadsRevision: number;
  publicReads: directorTools.PublicReads;
  agentPreferences: directorTools.AgentPreferences;
  delegateJobDecisions: boolean;
  answerAfterMinutes: number | null;
  /** The month (`YYYY-MM`) the 80% budget warning was last sent for. */
  budgetWarnedPeriod: string | null;
  /** When the person finished setup (director.md section 11): set by the first `director.enable`. */
  setUpAt: string | null;
  /** What the person calls it; null: "Director". */
  name: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  person_id: string;
  space_id: string | null;
  job_id: string | null;
  enabled: number;
  paused_reason: DirectorPauseReason | null;
  harness: string;
  model: string | null;
  model_options: string;
  permission_mode: string | null;
  budget_usd_month: number | null;
  heartbeat_minutes: number | null;
  public_reads_revision: number;
  public_reads: string;
  agent_preferences: string;
  delegate_job_decisions: number;
  answer_after_minutes: number | null;
  budget_warned_period: string | null;
  set_up_at: string | null;
  name: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS: Record<keyof Omit<DirectorSettings, "personId" | "createdAt" | "updatedAt">, string> = {
  spaceId: "space_id",
  jobId: "job_id",
  enabled: "enabled",
  pausedReason: "paused_reason",
  harness: "harness",
  model: "model",
  modelOptions: "model_options",
  permissionMode: "permission_mode",
  budgetUsdMonth: "budget_usd_month",
  heartbeatMinutes: "heartbeat_minutes",
  publicReadsRevision: "public_reads_revision",
  publicReads: "public_reads",
  agentPreferences: "agent_preferences",
  delegateJobDecisions: "delegate_job_decisions",
  answerAfterMinutes: "answer_after_minutes",
  budgetWarnedPeriod: "budget_warned_period",
  setUpAt: "set_up_at",
  name: "name",
};

/** The `director_settings` table of the cluster directory. */
export class DirectorStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  get(personId: string): DirectorSettings | undefined {
    const row = this.db.get<Row>("select * from director_settings where person_id = ?", [personId]);
    return row ? toSettings(row) : undefined;
  }

  all(): DirectorSettings[] {
    return this.db.all<Row>("select * from director_settings order by created_at").map(toSettings);
  }

  /** The Director whose current job this is, if any. */
  byJob(jobId: string): DirectorSettings | undefined {
    const row = this.db.get<Row>("select * from director_settings where job_id = ?", [jobId]);
    return row ? toSettings(row) : undefined;
  }

  /** The settings of a person, made with the defaults the first time. */
  ensure(personId: string): DirectorSettings {
    const existing = this.get(personId);
    if (existing) return existing;
    const now = this.clock().toISOString();
    this.db.run(
      `insert into director_settings (person_id, enabled, harness, model_options, heartbeat_minutes, answer_after_minutes, created_at, updated_at)
       values (?, 0, 'pi', '{}', ?, ?, ?, ?)`,
      [personId, DIRECTOR_DEFAULTS.heartbeatMinutes, DIRECTOR_DEFAULTS.answerAfterMinutes, now, now],
    );
    return this.get(personId) as DirectorSettings;
  }

  update(
    personId: string,
    patch: Partial<
      Omit<DirectorSettings, "personId" | "createdAt" | "updatedAt" | "publicReadsRevision" | "publicReads">
    >,
    reads?: { revision: number; rules: directorTools.PublicReads },
  ) {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(patch) as [keyof typeof COLUMNS, unknown][]) {
      if (value === undefined) continue;
      sets.push(`${COLUMNS[key]} = ?`);
      values.push(
        key === "enabled" || key === "delegateJobDecisions"
          ? value
            ? 1
            : 0
          : key === "modelOptions" || key === "agentPreferences"
            ? JSON.stringify(value ?? {})
            : (value as string | number | null),
      );
    }
    if (reads) {
      sets.push("public_reads = ?", "public_reads_revision = public_reads_revision + 1");
      values.push(JSON.stringify(reads.rules));
    }
    sets.push("updated_at = ?");
    values.push(this.clock().toISOString(), personId);
    const predicate = reads ? " and public_reads_revision = ?" : "";
    if (reads) values.push(reads.revision);
    const result = this.db.run(
      `update director_settings set ${sets.join(", ")} where person_id = ?${predicate}`,
      values as Params,
    );
    if (reads && !result.changes)
      throw new ApiError("conflict", "Public read rules changed. Review the latest rules and try again.");
    return this.get(personId) as DirectorSettings;
  }

  remove(personId: string): void {
    this.db.run("delete from director_settings where person_id = ?", [personId]);
  }
}

function readRules(raw: string): directorTools.PublicReads {
  try {
    return directorTools.publicReads.parse(JSON.parse(raw));
  } catch {
    return [];
  }
}

function toSettings(r: Row): DirectorSettings {
  let modelOptions: Record<string, string> = {};
  try {
    modelOptions = JSON.parse(r.model_options) as Record<string, string>;
  } catch {
    modelOptions = {};
  }
  return {
    personId: r.person_id,
    spaceId: r.space_id,
    jobId: r.job_id,
    enabled: r.enabled === 1,
    pausedReason: r.paused_reason,
    harness: r.harness,
    model: r.model,
    modelOptions,
    permissionMode: r.permission_mode,
    budgetUsdMonth: r.budget_usd_month,
    heartbeatMinutes: r.heartbeat_minutes,
    publicReadsRevision: r.public_reads_revision,
    publicReads: readRules(r.public_reads),
    agentPreferences: directorTools.agentPreferences.parse(JSON.parse(r.agent_preferences)),
    delegateJobDecisions: r.delegate_job_decisions === 1,
    answerAfterMinutes: r.answer_after_minutes,
    budgetWarnedPeriod: r.budget_warned_period,
    setUpAt: r.set_up_at ?? null,
    name: r.name ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
