import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

export const OUTCOME_STATUSES = ["active", "paused", "achieved", "missed", "archived"] as const;
export const outcomeStatus = z.enum(OUTCOME_STATUSES);
export type OutcomeStatus = z.infer<typeof outcomeStatus>;

export const OUTCOME_DIRECTIONS = ["increase", "decrease", "target"] as const;
export const outcomeDirection = z.enum(OUTCOME_DIRECTIONS);
export type OutcomeDirection = z.infer<typeof outcomeDirection>;

export const OUTCOME_MEASURE_MODES = ["job", "automation", "manual"] as const;
export const outcomeMeasureMode = z.enum(OUTCOME_MEASURE_MODES);
export type OutcomeMeasureMode = z.infer<typeof outcomeMeasureMode>;

export const OUTCOME_AUTONOMIES = ["propose_each_cycle", "bounded_auto"] as const;
export const outcomeAutonomy = z.enum(OUTCOME_AUTONOMIES);
export type OutcomeAutonomy = z.infer<typeof outcomeAutonomy>;

export const OUTCOME_CYCLE_STATUSES = ["proposed", "active", "measuring", "kept", "dropped"] as const;
export const outcomeCycleStatus = z.enum(OUTCOME_CYCLE_STATUSES);
export type OutcomeCycleStatus = z.infer<typeof outcomeCycleStatus>;

export const OUTCOME_MEASUREMENT_SOURCES = ["manual", "job", "automation", "tool"] as const;
export const outcomeMeasurementSource = z.enum(OUTCOME_MEASUREMENT_SOURCES);
export type OutcomeMeasurementSource = z.infer<typeof outcomeMeasurementSource>;

export const outcomeMeasurement = z.object({
  id: z.string(),
  outcomeId: z.string(),
  value: z.number(),
  delta: z.number(),
  sourceKind: outcomeMeasurementSource,
  sourceRef: z.string().nullable(),
  note: z.string().nullable(),
  recordedAt: z.string(),
});
export type OutcomeMeasurement = z.infer<typeof outcomeMeasurement>;

export const outcomeCycle = z.object({
  id: z.string(),
  outcomeId: z.string(),
  cycleNumber: z.number().int().positive(),
  hypothesis: z.string(),
  plan: z.string(),
  status: outcomeCycleStatus,
  spaceId: z.string().nullable(),
  jobIds: z.array(z.string()),
  automationIds: z.array(z.string()),
  appIds: z.array(z.string()),
  beforeValue: z.number().nullable(),
  afterValue: z.number().nullable(),
  learnings: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
});
export type OutcomeCycle = z.infer<typeof outcomeCycle>;

export const outcomeSummary = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  status: outcomeStatus,
  spaceIds: z.array(z.string()),
  metricName: z.string(),
  metricUnit: z.string(),
  direction: outcomeDirection,
  baselineValue: z.number(),
  currentValue: z.number(),
  targetValue: z.number(),
  measureMode: outcomeMeasureMode,
  measureSpec: z.string(),
  checkIntervalMinutes: z.number().int().positive(),
  nextCheckAt: z.string().nullable(),
  deadlineAt: z.string().nullable(),
  budgetUsd: z.number().nullable(),
  boundaries: z.string(),
  context: z.string().nullable(),
  autonomy: outcomeAutonomy,
  stalledCycles: z.number().int().nonnegative(),
  maxStalledCycles: z.number().int().positive(),
  latestCycle: outcomeCycle.nullable(),
  recentMeasurements: z.array(outcomeMeasurement),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type OutcomeSummary = z.infer<typeof outcomeSummary>;

export const outcomeDetail = outcomeSummary.extend({
  measurements: z.array(outcomeMeasurement),
  cycles: z.array(outcomeCycle),
});
export type OutcomeDetail = z.infer<typeof outcomeDetail>;

export const outcomesList = defineTool({
  name: "outcomes.list",
  annotations: { readOnlyHint: true },
  description:
    "List your Director outcomes with current metric progress, recent measurements and latest experiment cycle.",
  input: z.object({
    includeArchived: z.boolean().default(false),
  }),
  output: z.object({ items: z.array(outcomeSummary) }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "allow",
});

export const outcomesGet = defineTool({
  name: "outcomes.get",
  annotations: { readOnlyHint: true },
  description:
    "Read one outcome in full, including its measurement history, experiment cycles, linked jobs and guardrails.",
  input: z.object({ outcomeId: z.string().min(1) }),
  output: z.object({ outcome: outcomeDetail }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "allow",
});

export const outcomesCreate = defineTool({
  name: "outcomes.create",
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description:
    "Create an outcome goal that Director drives through measure, ideate, delegate and learn cycles. Before calling this, discuss the target metric, baseline, measurement method, spaces, guardrails and autonomy with the person so there is enough context to start experimentation.",
  input: z.object({
    title: z.string().trim().min(1).max(140),
    description: z.string().trim().min(1).max(1000),
    spaceIds: z.array(z.string().min(1)).max(20).default([]),
    metricName: z.string().trim().min(1).max(80),
    metricUnit: z.string().trim().min(1).max(40),
    direction: outcomeDirection.default("increase"),
    baselineValue: z.number().finite(),
    targetValue: z.number().finite(),
    measureMode: outcomeMeasureMode,
    measureSpec: z.string().trim().min(1).max(1000),
    checkIntervalMinutes: z.number().int().min(15).max(43_200).default(1_440),
    deadlineAt: z.string().datetime().nullable().optional(),
    budgetUsd: z.number().positive().max(100_000).nullable().optional(),
    boundaries: z.string().trim().min(1).max(1500),
    context: z.string().trim().max(4000).nullable().optional(),
    autonomy: outcomeAutonomy.default("propose_each_cycle"),
    maxStalledCycles: z.number().int().min(1).max(20).default(3),
  }),
  output: z.object({ outcome: outcomeDetail }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "confirm",
  auditInput: ["title", "metricName", "direction", "measureMode", "autonomy"],
});

export const outcomesUpdate = defineTool({
  name: "outcomes.update",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Update an outcome's status, target, measurement recipe, cadence, boundaries, spaces, context or autonomy. Widening autonomy to bounded_auto or changing boundaries, spaces or budget requires the person's confirmation.",
  input: z.object({
    outcomeId: z.string().min(1),
    title: z.string().trim().min(1).max(140).optional(),
    description: z.string().trim().min(1).max(1000).optional(),
    status: outcomeStatus.optional(),
    spaceIds: z.array(z.string().min(1)).max(20).optional(),
    targetValue: z.number().finite().optional(),
    measureMode: outcomeMeasureMode.optional(),
    measureSpec: z.string().trim().min(1).max(1000).optional(),
    checkIntervalMinutes: z.number().int().min(15).max(43_200).optional(),
    nextCheckAt: z.string().datetime().nullable().optional(),
    deadlineAt: z.string().datetime().nullable().optional(),
    budgetUsd: z.number().positive().max(100_000).nullable().optional(),
    boundaries: z.string().trim().min(1).max(1500).optional(),
    context: z.string().trim().max(4000).nullable().optional(),
    autonomy: outcomeAutonomy.optional(),
    maxStalledCycles: z.number().int().min(1).max(20).optional(),
  }),
  output: z.object({ outcome: outcomeDetail }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: (input) =>
    input.autonomy === "bounded_auto" ||
    input.boundaries !== undefined ||
    input.budgetUsd !== undefined ||
    input.spaceIds !== undefined
      ? "confirm"
      : "allow",
  auditInput: ["outcomeId", "status", "autonomy", "measureMode"],
});

export const outcomesMeasure = defineTool({
  name: "outcomes.measure",
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description:
    "Record a verified metric reading for an outcome (from a person, Director, a delegated measurement job or an automation run). Automatically marks the outcome achieved when the target is met.",
  input: z.object({
    outcomeId: z.string().min(1),
    value: z.number().finite(),
    sourceKind: outcomeMeasurementSource.default("manual"),
    sourceRef: z.string().trim().max(300).nullable().optional(),
    note: z.string().trim().max(1000).nullable().optional(),
  }),
  output: z.object({
    outcome: outcomeDetail,
    measurement: outcomeMeasurement,
    achieved: z.boolean(),
    autoPaused: z.boolean(),
  }),
  access: "self",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
  director: "allow",
  auditInput: ["outcomeId", "value", "sourceKind"],
});

export const outcomesCycleCreate = defineTool({
  name: "outcomes.cycle.create",
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description:
    "Create an experiment cycle under an outcome with a hypothesis, concrete plan and optional linked job, automation or app IDs. Under propose_each_cycle autonomy, start as proposed and get the person's agreement before dispatching work.",
  input: z.object({
    outcomeId: z.string().min(1),
    hypothesis: z.string().trim().min(1).max(600),
    plan: z.string().trim().min(1).max(2000),
    status: z.enum(["proposed", "active"]).default("proposed"),
    spaceId: z.string().min(1).nullable().optional(),
    jobIds: z.array(z.string().min(1)).max(50).default([]),
    automationIds: z.array(z.string().min(1)).max(50).default([]),
    appIds: z.array(z.string().min(1)).max(50).default([]),
  }),
  output: z.object({ cycle: outcomeCycle, outcome: outcomeDetail }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "allow",
  auditInput: ["outcomeId", "status", "spaceId"],
});

export const outcomesCycleUpdate = defineTool({
  name: "outcomes.cycle.update",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Update an experiment cycle's status, linked job/automation/app IDs, afterValue or learnings as work executes and is measured.",
  input: z.object({
    outcomeId: z.string().min(1),
    cycleId: z.string().min(1),
    status: outcomeCycleStatus.optional(),
    hypothesis: z.string().trim().min(1).max(600).optional(),
    plan: z.string().trim().min(1).max(2000).optional(),
    spaceId: z.string().min(1).nullable().optional(),
    jobIds: z.array(z.string().min(1)).max(50).optional(),
    automationIds: z.array(z.string().min(1)).max(50).optional(),
    appIds: z.array(z.string().min(1)).max(50).optional(),
    afterValue: z.number().finite().nullable().optional(),
    learnings: z.string().trim().max(2000).nullable().optional(),
  }),
  output: z.object({ cycle: outcomeCycle, outcome: outcomeDetail }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "allow",
  auditInput: ["outcomeId", "cycleId", "status"],
});

export const outcomesCheckNow = defineTool({
  name: "outcomes.checkNow",
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description: "Immediately wake your Director to measure and evaluate this outcome now.",
  input: z.object({ outcomeId: z.string().min(1) }),
  output: z.object({ ok: z.literal(true) }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "never",
  auditInput: ["outcomeId"],
});
