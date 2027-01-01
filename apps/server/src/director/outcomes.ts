import {
  ApiError,
  newId,
  type OutcomeAutonomy,
  type OutcomeCycle,
  type OutcomeCycleStatus,
  type OutcomeDetail,
  type OutcomeDirection,
  type OutcomeMeasureMode,
  type OutcomeMeasurement,
  type OutcomeMeasurementSource,
  type OutcomeStatus,
  type OutcomeSummary,
} from "@turnpanel/api";
import type { Database, Params } from "../storage/database.js";

interface OutcomeRow {
  id: string;
  title: string;
  description: string;
  status: OutcomeStatus;
  space_ids: string;
  metric_name: string;
  metric_unit: string;
  direction: OutcomeDirection;
  baseline_value: number;
  current_value: number;
  target_value: number;
  measure_mode: OutcomeMeasureMode;
  measure_spec: string;
  check_interval_minutes: number;
  next_check_at: string | null;
  deadline_at: string | null;
  budget_usd: number | null;
  boundaries: string;
  context: string | null;
  autonomy: OutcomeAutonomy;
  stalled_cycles: number;
  max_stalled_cycles: number;
  created_at: string;
  updated_at: string;
}

interface MeasurementRow {
  id: string;
  outcome_id: string;
  value: number;
  delta: number;
  source_kind: OutcomeMeasurementSource;
  source_ref: string | null;
  note: string | null;
  recorded_at: string;
}

interface CycleRow {
  id: string;
  outcome_id: string;
  cycle_number: number;
  hypothesis: string;
  plan: string;
  status: OutcomeCycleStatus;
  space_id: string | null;
  job_ids: string;
  automation_ids: string;
  app_ids: string;
  before_value: number | null;
  after_value: number | null;
  learnings: string | null;
  created_at: string;
  completed_at: string | null;
}

function parseStrings(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function toMeasurement(r: MeasurementRow): OutcomeMeasurement {
  return {
    id: r.id,
    outcomeId: r.outcome_id,
    value: r.value,
    delta: r.delta,
    sourceKind: r.source_kind,
    sourceRef: r.source_ref,
    note: r.note,
    recordedAt: r.recorded_at,
  };
}

function toCycle(r: CycleRow): OutcomeCycle {
  return {
    id: r.id,
    outcomeId: r.outcome_id,
    cycleNumber: r.cycle_number,
    hypothesis: r.hypothesis,
    plan: r.plan,
    status: r.status,
    spaceId: r.space_id,
    jobIds: parseStrings(r.job_ids),
    automationIds: parseStrings(r.automation_ids),
    appIds: parseStrings(r.app_ids),
    beforeValue: r.before_value,
    afterValue: r.after_value,
    learnings: r.learnings,
    createdAt: r.created_at,
    completedAt: r.completed_at,
  };
}

export function isGoalAchieved(
  direction: OutcomeDirection,
  value: number,
  targetValue: number,
  baselineValue: number,
): boolean {
  if (direction === "increase") return value >= targetValue;
  if (direction === "decrease") return value <= targetValue;
  if (targetValue >= baselineValue) return value >= targetValue;
  return value <= targetValue;
}

function movedTowardGoal(
  direction: OutcomeDirection,
  previousValue: number,
  nextValue: number,
  targetValue: number,
): boolean {
  if (direction === "increase") return nextValue > previousValue;
  if (direction === "decrease") return nextValue < previousValue;
  return Math.abs(targetValue - nextValue) < Math.abs(targetValue - previousValue);
}

/**
 * Persists a Director's outcomes, measurements and experiment cycles in the Director space's SQLite database.
 */
export class OutcomeStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  list(includeArchived = false): OutcomeSummary[] {
    const rows = this.db.all<OutcomeRow>(
      includeArchived
        ? `select * from director_outcomes
           order by case status when 'active' then 0 when 'paused' then 1 when 'achieved' then 2 when 'missed' then 3 else 4 end,
                    updated_at desc`
        : `select * from director_outcomes where status != 'archived'
           order by case status when 'active' then 0 when 'paused' then 1 when 'achieved' then 2 when 'missed' then 3 else 4 end,
                    updated_at desc`,
    );
    return rows.map((row) => this.hydrateSummary(row));
  }

  get(outcomeId: string): OutcomeDetail {
    const row = this.row(outcomeId);
    const measurements = this.db
      .all<MeasurementRow>(
        "select * from director_outcome_measurements where outcome_id = ? order by recorded_at desc, rowid desc limit 100",
        [outcomeId],
      )
      .map(toMeasurement);
    const cycles = this.db
      .all<CycleRow>(
        "select * from director_outcome_cycles where outcome_id = ? order by cycle_number desc limit 50",
        [outcomeId],
      )
      .map(toCycle);
    return {
      ...this.baseSummary(row, cycles[0] ?? null, measurements.slice(0, 12).reverse()),
      measurements,
      cycles,
    };
  }

  create(input: {
    title: string;
    description: string;
    spaceIds: string[];
    metricName: string;
    metricUnit: string;
    direction: OutcomeDirection;
    baselineValue: number;
    targetValue: number;
    measureMode: OutcomeMeasureMode;
    measureSpec: string;
    checkIntervalMinutes: number;
    deadlineAt?: string | null | undefined;
    budgetUsd?: number | null | undefined;
    boundaries: string;
    context?: string | null | undefined;
    autonomy: OutcomeAutonomy;
    maxStalledCycles: number;
  }): OutcomeDetail {
    const now = this.clock();
    const nowIso = now.toISOString();
    const id = newId("outcome");
    const achievedImmediately = isGoalAchieved(
      input.direction,
      input.baselineValue,
      input.targetValue,
      input.baselineValue,
    );
    const status: OutcomeStatus = achievedImmediately ? "achieved" : "active";
    const nextCheckAt = achievedImmediately
      ? null
      : new Date(now.getTime() + input.checkIntervalMinutes * 60_000).toISOString();

    this.db.transaction(() => {
      this.db.run(
        `insert into director_outcomes (
           id, title, description, status, space_ids, metric_name, metric_unit, direction,
           baseline_value, current_value, target_value, measure_mode, measure_spec,
           check_interval_minutes, next_check_at, deadline_at, budget_usd, boundaries, context,
           autonomy, stalled_cycles, max_stalled_cycles, created_at, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [
          id,
          input.title,
          input.description,
          status,
          JSON.stringify([...new Set(input.spaceIds)]),
          input.metricName,
          input.metricUnit,
          input.direction,
          input.baselineValue,
          input.baselineValue,
          input.targetValue,
          input.measureMode,
          input.measureSpec,
          input.checkIntervalMinutes,
          nextCheckAt,
          input.deadlineAt ?? null,
          input.budgetUsd ?? null,
          input.boundaries,
          input.context ?? null,
          input.autonomy,
          input.maxStalledCycles,
          nowIso,
          nowIso,
        ],
      );
      this.db.run(
        `insert into director_outcome_measurements (id, outcome_id, value, delta, source_kind, source_ref, note, recorded_at)
         values (?, ?, ?, 0, 'manual', null, 'Baseline', ?)`,
        [newId("outcomeMeasurement"), id, input.baselineValue, nowIso],
      );
    });
    return this.get(id);
  }

  update(
    outcomeId: string,
    patch: {
      title?: string | undefined;
      description?: string | undefined;
      status?: OutcomeStatus | undefined;
      spaceIds?: string[] | undefined;
      targetValue?: number | undefined;
      measureMode?: OutcomeMeasureMode | undefined;
      measureSpec?: string | undefined;
      checkIntervalMinutes?: number | undefined;
      nextCheckAt?: string | null | undefined;
      deadlineAt?: string | null | undefined;
      budgetUsd?: number | null | undefined;
      boundaries?: string | undefined;
      context?: string | null | undefined;
      autonomy?: OutcomeAutonomy | undefined;
      maxStalledCycles?: number | undefined;
    },
  ): OutcomeDetail {
    const existing = this.row(outcomeId);
    const now = this.clock();
    const nowIso = now.toISOString();
    const nextStatus = patch.status ?? existing.status;
    const nextInterval = patch.checkIntervalMinutes ?? existing.check_interval_minutes;

    let nextCheckAt = patch.nextCheckAt !== undefined ? patch.nextCheckAt : existing.next_check_at;
    if (nextStatus !== "active") {
      nextCheckAt = null;
    } else if (patch.nextCheckAt === undefined && (!nextCheckAt || existing.status !== "active")) {
      nextCheckAt = new Date(now.getTime() + nextInterval * 60_000).toISOString();
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (col: string, val: unknown) => {
      sets.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.title !== undefined) set("title", patch.title);
    if (patch.description !== undefined) set("description", patch.description);
    if (patch.status !== undefined) {
      set("status", patch.status);
      if (patch.status === "active" && existing.status === "paused") set("stalled_cycles", 0);
    }
    if (patch.spaceIds !== undefined) set("space_ids", JSON.stringify([...new Set(patch.spaceIds)]));
    if (patch.targetValue !== undefined) set("target_value", patch.targetValue);
    if (patch.measureMode !== undefined) set("measure_mode", patch.measureMode);
    if (patch.measureSpec !== undefined) set("measure_spec", patch.measureSpec);
    if (patch.checkIntervalMinutes !== undefined) set("check_interval_minutes", patch.checkIntervalMinutes);
    if (nextCheckAt !== existing.next_check_at) set("next_check_at", nextCheckAt);
    if (patch.deadlineAt !== undefined) set("deadline_at", patch.deadlineAt);
    if (patch.budgetUsd !== undefined) set("budget_usd", patch.budgetUsd);
    if (patch.boundaries !== undefined) set("boundaries", patch.boundaries);
    if (patch.context !== undefined) set("context", patch.context);
    if (patch.autonomy !== undefined) set("autonomy", patch.autonomy);
    if (patch.maxStalledCycles !== undefined) set("max_stalled_cycles", patch.maxStalledCycles);
    set("updated_at", nowIso);
    values.push(outcomeId);

    this.db.run(`update director_outcomes set ${sets.join(", ")} where id = ?`, values as Params);
    return this.get(outcomeId);
  }

  measure(
    outcomeId: string,
    input: {
      value: number;
      sourceKind: OutcomeMeasurementSource;
      sourceRef?: string | null | undefined;
      note?: string | null | undefined;
    },
  ): { outcome: OutcomeDetail; measurement: OutcomeMeasurement; achieved: boolean; autoPaused: boolean } {
    const existing = this.row(outcomeId);
    const now = this.clock();
    const nowIso = now.toISOString();
    const delta = Number((input.value - existing.current_value).toFixed(6));
    const measurementId = newId("outcomeMeasurement");
    const achieved = isGoalAchieved(
      existing.direction,
      input.value,
      existing.target_value,
      existing.baseline_value,
    );
    const progressed = movedTowardGoal(
      existing.direction,
      existing.current_value,
      input.value,
      existing.target_value,
    );

    const hasActiveCycle = Boolean(
      this.db.get<{ id: string }>(
        "select id from director_outcome_cycles where outcome_id = ? and status in ('active', 'measuring') limit 1",
        [outcomeId],
      ),
    );
    const nextStalled = achieved
      ? 0
      : progressed
        ? 0
        : hasActiveCycle
          ? existing.stalled_cycles + 1
          : existing.stalled_cycles;
    const autoPaused =
      !achieved && existing.status === "active" && nextStalled >= existing.max_stalled_cycles;
    const nextStatus: OutcomeStatus = achieved ? "achieved" : autoPaused ? "paused" : existing.status;
    const nextCheckAt =
      nextStatus === "active"
        ? new Date(now.getTime() + existing.check_interval_minutes * 60_000).toISOString()
        : null;

    this.db.transaction(() => {
      this.db.run(
        `insert into director_outcome_measurements (id, outcome_id, value, delta, source_kind, source_ref, note, recorded_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          measurementId,
          outcomeId,
          input.value,
          delta,
          input.sourceKind,
          input.sourceRef ?? null,
          input.note ?? null,
          nowIso,
        ],
      );
      this.db.run(
        `update director_outcomes
         set current_value = ?, status = ?, stalled_cycles = ?, next_check_at = ?, updated_at = ?
         where id = ?`,
        [input.value, nextStatus, nextStalled, nextCheckAt, nowIso, outcomeId],
      );
    });

    const outcome = this.get(outcomeId);
    const measurement = outcome.measurements.find((m) => m.id === measurementId) as OutcomeMeasurement;
    return { outcome, measurement, achieved, autoPaused };
  }

  createCycle(
    outcomeId: string,
    input: {
      hypothesis: string;
      plan: string;
      status: "proposed" | "active";
      spaceId?: string | null | undefined;
      jobIds: string[];
      automationIds: string[];
      appIds: string[];
    },
  ): { cycle: OutcomeCycle; outcome: OutcomeDetail } {
    const existing = this.row(outcomeId);
    const nowIso = this.clock().toISOString();
    const maxNum =
      this.db.get<{ n: number | null }>(
        "select max(cycle_number) as n from director_outcome_cycles where outcome_id = ?",
        [outcomeId],
      )?.n ?? 0;
    const cycleId = newId("outcomeCycle");
    this.db.transaction(() => {
      this.db.run(
        `insert into director_outcome_cycles (
           id, outcome_id, cycle_number, hypothesis, plan, status, space_id,
           job_ids, automation_ids, app_ids, before_value, created_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          cycleId,
          outcomeId,
          maxNum + 1,
          input.hypothesis,
          input.plan,
          input.status,
          input.spaceId ?? null,
          JSON.stringify([...new Set(input.jobIds)]),
          JSON.stringify([...new Set(input.automationIds)]),
          JSON.stringify([...new Set(input.appIds)]),
          existing.current_value,
          nowIso,
        ],
      );
      this.db.run("update director_outcomes set updated_at = ? where id = ?", [nowIso, outcomeId]);
    });
    const outcome = this.get(outcomeId);
    const cycle = outcome.cycles.find((c) => c.id === cycleId) as OutcomeCycle;
    return { cycle, outcome };
  }

  updateCycle(
    outcomeId: string,
    cycleId: string,
    patch: {
      status?: OutcomeCycleStatus | undefined;
      hypothesis?: string | undefined;
      plan?: string | undefined;
      spaceId?: string | null | undefined;
      jobIds?: string[] | undefined;
      automationIds?: string[] | undefined;
      appIds?: string[] | undefined;
      afterValue?: number | null | undefined;
      learnings?: string | null | undefined;
    },
  ): { cycle: OutcomeCycle; outcome: OutcomeDetail } {
    const existingOutcome = this.row(outcomeId);
    const existingCycle = this.db.get<CycleRow>(
      "select * from director_outcome_cycles where id = ? and outcome_id = ?",
      [cycleId, outcomeId],
    );
    if (!existingCycle)
      throw new ApiError("not_found", `There is no cycle ${cycleId} on outcome ${outcomeId}.`);

    const nowIso = this.clock().toISOString();
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (col: string, val: unknown) => {
      sets.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.status !== undefined) {
      set("status", patch.status);
      if ((patch.status === "kept" || patch.status === "dropped") && !existingCycle.completed_at) {
        set("completed_at", nowIso);
        if (patch.afterValue === undefined && existingCycle.after_value === null) {
          set("after_value", existingOutcome.current_value);
        }
      }
    }
    if (patch.hypothesis !== undefined) set("hypothesis", patch.hypothesis);
    if (patch.plan !== undefined) set("plan", patch.plan);
    if (patch.spaceId !== undefined) set("space_id", patch.spaceId);
    if (patch.jobIds !== undefined) set("job_ids", JSON.stringify([...new Set(patch.jobIds)]));
    if (patch.automationIds !== undefined)
      set("automation_ids", JSON.stringify([...new Set(patch.automationIds)]));
    if (patch.appIds !== undefined) set("app_ids", JSON.stringify([...new Set(patch.appIds)]));
    if (patch.afterValue !== undefined) set("after_value", patch.afterValue);
    if (patch.learnings !== undefined) set("learnings", patch.learnings);

    if (sets.length > 0) {
      values.push(cycleId, outcomeId);
      this.db.transaction(() => {
        this.db.run(
          `update director_outcome_cycles set ${sets.join(", ")} where id = ? and outcome_id = ?`,
          values as Params,
        );
        this.db.run("update director_outcomes set updated_at = ? where id = ?", [nowIso, outcomeId]);
      });
    }
    const outcome = this.get(outcomeId);
    const cycle = outcome.cycles.find((c) => c.id === cycleId) as OutcomeCycle;
    return { cycle, outcome };
  }

  /** Active outcomes whose scheduled check time has arrived (or passed), advancing each to its next slot. */
  claimDue(nowMs: number): OutcomeSummary[] {
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.db.all<OutcomeRow>(
      `select * from director_outcomes
       where status = 'active' and next_check_at is not null and next_check_at <= ?
       order by next_check_at asc`,
      [nowIso],
    );
    if (rows.length === 0) return [];
    const claimed: OutcomeSummary[] = [];
    this.db.transaction(() => {
      for (const row of rows) {
        const nextCheckAt = new Date(nowMs + row.check_interval_minutes * 60_000).toISOString();
        this.db.run("update director_outcomes set next_check_at = ?, updated_at = ? where id = ?", [
          nextCheckAt,
          nowIso,
          row.id,
        ]);
        claimed.push(this.hydrateSummary({ ...row, next_check_at: nextCheckAt, updated_at: nowIso }));
      }
    });
    return claimed;
  }

  advanceCheck(outcomeId: string, nowMs: number): OutcomeSummary {
    const row = this.row(outcomeId);
    const nowIso = new Date(nowMs).toISOString();
    const nextCheckAt =
      row.status === "active" ? new Date(nowMs + row.check_interval_minutes * 60_000).toISOString() : null;
    this.db.run("update director_outcomes set next_check_at = ?, updated_at = ? where id = ?", [
      nextCheckAt,
      nowIso,
      outcomeId,
    ]);
    return this.hydrateSummary({ ...row, next_check_at: nextCheckAt, updated_at: nowIso });
  }

  private row(outcomeId: string): OutcomeRow {
    const r = this.db.get<OutcomeRow>("select * from director_outcomes where id = ?", [outcomeId]);
    if (!r) throw new ApiError("not_found", `There is no outcome ${outcomeId}.`);
    return r;
  }

  private hydrateSummary(row: OutcomeRow): OutcomeSummary {
    const latest = this.db.get<CycleRow>(
      "select * from director_outcome_cycles where outcome_id = ? order by cycle_number desc limit 1",
      [row.id],
    );
    const recent = this.db
      .all<MeasurementRow>(
        "select * from director_outcome_measurements where outcome_id = ? order by recorded_at desc, rowid desc limit 12",
        [row.id],
      )
      .map(toMeasurement)
      .reverse();
    return this.baseSummary(row, latest ? toCycle(latest) : null, recent);
  }

  private baseSummary(
    r: OutcomeRow,
    latestCycle: OutcomeCycle | null,
    recentMeasurements: OutcomeMeasurement[],
  ): OutcomeSummary {
    return {
      id: r.id,
      title: r.title,
      description: r.description,
      status: r.status,
      spaceIds: parseStrings(r.space_ids),
      metricName: r.metric_name,
      metricUnit: r.metric_unit,
      direction: r.direction,
      baselineValue: r.baseline_value,
      currentValue: r.current_value,
      targetValue: r.target_value,
      measureMode: r.measure_mode,
      measureSpec: r.measure_spec,
      checkIntervalMinutes: r.check_interval_minutes,
      nextCheckAt: r.next_check_at,
      deadlineAt: r.deadline_at,
      budgetUsd: r.budget_usd,
      boundaries: r.boundaries,
      context: r.context,
      autonomy: r.autonomy,
      stalledCycles: r.stalled_cycles,
      maxStalledCycles: r.max_stalled_cycles,
      latestCycle,
      recentMeasurements,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}
