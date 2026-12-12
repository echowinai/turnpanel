import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/** The person's own Director (director.md §10). Every tool here is the person's alone and never Director's own. */

export const DIRECTOR_STATES = ["off", "starting", "running", "idle", "paused"] as const;
export const directorState = z.enum(DIRECTOR_STATES);
export type DirectorState = z.infer<typeof directorState>;

export const DIRECTOR_PAUSE_REASONS = ["person", "budget", "lost_access", "organization"] as const;
export const directorPauseReason = z.enum(DIRECTOR_PAUSE_REASONS);
export type DirectorPauseReason = z.infer<typeof directorPauseReason>;

export const DIRECTOR_UNAVAILABLE_REASONS = ["not_admin", "host_closed", "organization_off"] as const;
export const directorUnavailableReason = z.enum(DIRECTOR_UNAVAILABLE_REASONS);

/** Defaults and limits (director.md §6, §5). */
export const DIRECTOR_DEFAULTS = {
  heartbeatMinutes: 60,
  answerAfterMinutes: 10,
} as const;
export const DIRECTOR_LIMITS = {
  heartbeatMinutes: { min: 15, max: 1440 },
  answerAfterMinutes: { min: 0, max: 1440 },
  budgetUsdMonth: { min: 1, max: 100_000 },
} as const;

export const directorStatus = z.object({
  /** Whether this person may have a Director here (director.md §1). */
  available: z.boolean(),
  unavailableReason: directorUnavailableReason.optional(),
  enabled: z.boolean(),
  /** Whether the person has been through Director's setup (director.md section 11); the page shows it until then. */
  setUp: z.boolean(),
  state: directorState,
  pausedReason: directorPauseReason.optional(),
  spaceId: z.string().optional(),
  jobId: z.string().optional(),
  harness: z.string(),
  model: z.string().nullable(),
  modelOptions: z.record(z.string(), z.string()),
  permissionMode: z.string().nullable(),
  budget: z.object({
    capUsd: z.number().nullable(),
    spentUsd: z.number(),
    /** The first day of the month counted, ISO 8601. */
    periodStart: z.string(),
  }),
  /** Null when the heartbeat is off. */
  heartbeatMinutes: z.number().int().nullable(),
  /** Null when Director never answers the person's other jobs. */
  answerAfterMinutes: z.number().int().nullable(),
  /** Open `director_confirm` requests and questions to the person in the Director job: the rail tile's marker. */
  attention: z.number().int(),
});
export type DirectorStatus = z.infer<typeof directorStatus>;

const own = {
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "never",
} as const;

export const directorGet = defineTool({
  name: "director.get",
  annotations: { readOnlyHint: true },
  description: "Your Director: whether you can have one, its state, harness, model, budget and settings.",
  input: z.object({}),
  output: directorStatus,
  ...own,
});

export const directorEnable = defineTool({
  name: "director.enable",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Turn your Director on: makes your Director space the first time, and a Director job. Organization admins only.",
  input: z.object({}),
  output: directorStatus,
  ...own,
});

export const directorPrepare = defineTool({
  name: "director.prepare",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Make your Director space without turning Director on, so its harnesses and model can be chosen during setup. Organization admins only.",
  input: z.object({}),
  output: directorStatus,
  ...own,
});

export const directorSetupRestart = defineTool({
  name: "director.setup.restart",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Show your Director's setup again on its page. Its settings are kept as the starting point, and a running Director keeps running.",
  input: z.object({}),
  output: directorStatus,
  ...own,
});

export const directorDisable = defineTool({
  name: "director.disable",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: "Turn your Director off. Its conversation, memory and everything it made stay.",
  input: z.object({}),
  output: directorStatus,
  ...own,
});

export const directorPause = defineTool({
  name: "director.pause",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: "Pause your Director: its turn stops and nothing wakes it until you resume it.",
  input: z.object({}),
  output: directorStatus,
  ...own,
});

export const directorResume = defineTool({
  name: "director.resume",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: "Resume your paused Director.",
  input: z.object({}),
  output: directorStatus,
  ...own,
});

export const directorReset = defineTool({
  name: "director.reset",
  annotations: { destructiveHint: false, openWorldHint: false },
  description:
    "Start over: archives your Director's current conversation and starts a new one. Memory, skills and everything it made stay.",
  input: z.object({}),
  output: directorStatus,
  ...own,
});

export const directorSettingsSet = defineTool({
  name: "director.settings.set",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Change your Director's harness, model, permission mode, monthly budget, heartbeat or how long it waits before answering your own jobs. A harness or model change applies between turns.",
  input: z.object({
    harness: z.string().min(1).optional(),
    model: z.string().min(1).nullable().optional(),
    modelOptions: z.record(z.string(), z.string()).optional(),
    permissionMode: z.string().min(1).nullable().optional(),
    budgetUsdMonth: z
      .number()
      .min(DIRECTOR_LIMITS.budgetUsdMonth.min)
      .max(DIRECTOR_LIMITS.budgetUsdMonth.max)
      .nullable()
      .optional(),
    heartbeatMinutes: z
      .number()
      .int()
      .min(DIRECTOR_LIMITS.heartbeatMinutes.min)
      .max(DIRECTOR_LIMITS.heartbeatMinutes.max)
      .nullable()
      .optional(),
    answerAfterMinutes: z
      .number()
      .int()
      .min(DIRECTOR_LIMITS.answerAfterMinutes.min)
      .max(DIRECTOR_LIMITS.answerAfterMinutes.max)
      .nullable()
      .optional(),
  }),
  output: directorStatus,
  ...own,
  auditInput: [
    "harness",
    "model",
    "permissionMode",
    "budgetUsdMonth",
    "heartbeatMinutes",
    "answerAfterMinutes",
  ],
});

export const directorConfirm = defineTool({
  name: "director.confirm",
  annotations: { openWorldHint: false },
  description:
    "Allow or deny a call your Director asked you to confirm. Allowing runs exactly the call it recorded, as you.",
  input: z.object({
    requestId: z.string(),
    allow: z.boolean(),
    /** Told to Director with the answer. */
    note: z.string().max(2000).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    /** On allow: the call's result, or its error. */
    result: z.unknown().optional(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
  }),
  ...own,
  auditInput: ["requestId", "allow"],
});
