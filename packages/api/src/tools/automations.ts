import { z } from "zod";
import { modelOptions, page, pageInput } from "../entities.js";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Automations (automations.md). The definition is a TOML file in the space; this is its shape. The
 * keys stay snake_case because they are what a person reads and writes in the file. Deeper checks
 * (cron syntax, time zones) live in the server's parser, which has the calendar code.
 */

export const DEFAULT_STARTUP_GRACE_SECONDS = 120;
export const MAX_STARTUP_GRACE_SECONDS = 600;

export const AUTOMATION_EVENT_PATTERN = /^(job\.finished|file\.created|app\.event:[a-z][a-z0-9_.-]{0,63})$/;

/** Dotted paths into a JSON body, comma separated: `conversation.id, id`. */
export const WEBHOOK_GROUP_BY_PATTERN =
  /^\s*[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*(\s*,\s*[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*)*\s*$/;

/**
 * How a webhook call proves who sent it, when the sender has its own way (automations.md §3, "Sender checks").
 * Generic on purpose: no sender is named anywhere, the person writes in which header and format theirs uses.
 * The secret is never in the file; `automations.setWebhookSecret` stores it encrypted.
 */
export const webhookVerify = z
  .object({
    /** `hmac`: the header holds an HMAC of the raw body keyed with the secret. `token`: it holds the secret itself. */
    kind: z.enum(["hmac", "token"]).default("hmac"),
    /** The header the sender puts it in, like `X-Signature`. */
    header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "A header name: letters, digits and dashes."),
    /** Text before the value, like `sha256=` or `Bearer `; compared ignoring case. */
    prefix: z
      .string()
      .regex(/^[\x20-\x7E]{0,32}$/, "Up to 32 plain characters.")
      .optional(),
    /** For `hmac`. */
    algorithm: z.enum(["sha1", "sha256", "sha512"]).optional(),
    /** For `hmac`: how the digest is written. */
    encoding: z.enum(["hex", "base64"]).optional(),
  })
  .strict()
  .refine((v) => v.kind === "hmac" || (v.algorithm === undefined && v.encoding === undefined), {
    message: 'algorithm and encoding only go with kind = "hmac".',
    path: ["kind"],
  });
export type WebhookVerify = z.infer<typeof webhookVerify>;

export const automationTrigger = z
  .object({
    /** Cron, five fields. */
    schedule: z.string().min(1).max(120).optional(),
    /** `15m`, `6h`, `1d`. */
    every: z.string().min(1).max(20).optional(),
    /** An IANA zone; defaults to the workspace's. Only for `schedule`. */
    timezone: z.string().min(1).max(64).optional(),
    webhook: z.boolean().optional(),
    /** Webhook only: check calls the sender's own way instead of TurnPanel's (automations.md §3). */
    verify: webhookVerify.optional(),
    /**
     * Webhook and job actions only: calls whose body has the same value here continue one job instead of each
     * starting their own. Dotted paths, comma separated; the first that holds a value is used.
     */
    group_by: z
      .string()
      .max(200)
      .regex(
        WEBHOOK_GROUP_BY_PATTERN,
        "Dotted paths into the body, comma separated, like conversation.id, id.",
      )
      .optional(),
    /**
     * Webhook only: a header the sender names each delivery with. A call repeating one accepted in the last day
     * doesn't run again. `Idempotency-Key` is honoured without it.
     */
    dedupe_header: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/, "A header name: letters, digits and dashes.")
      .optional(),
    /** Webhook only: a call whose body repeats one accepted in the last ten minutes doesn't run again. */
    dedupe_body: z.boolean().optional(),
    /** Space events: `job.finished`, `file.created`, `app.event:<name>`. */
    on: z.array(z.string().regex(AUTOMATION_EVENT_PATTERN)).min(1).max(8).optional(),
    /** A path prefix filter for `file.created`, relative to the space folder. */
    path: z.string().max(300).optional(),
    /** An app id filter for `app.event`. */
    app: z.string().max(100).optional(),
  })
  .strict();

const jobAction = z
  .object({
    type: z.literal("job"),
    harness: z.string().min(1).max(60).optional(),
    model: z.string().min(1).max(200).optional(),
    /** Choices a harness's own model offers (effort and the like), as `harnesses.models` lists them. */
    model_options: modelOptions.optional(),
    permission_mode: z.string().min(1).max(60).optional(),
    workdir: z.string().min(1).max(300).optional(),
    /** Continue this existing job instead of starting a new one each run. */
    job_id: z.string().min(1).max(100).optional(),
    /** Each run's new job archives itself once it settles (jobs.md section 3); not with `job_id`. */
    temporary: z.boolean().optional(),
    instruction: z.string().min(1).max(20_000),
  })
  .strict()
  .refine((a) => !(a.temporary && a.job_id), {
    message: "A temporary job is a new one each run, so it can't be combined with job_id.",
    path: ["temporary"],
  });

const programAction = z
  .object({
    type: z.literal("program"),
    /** A file in the space's `bin` folder: a plain name, no path. */
    program: z
      .string()
      .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/, "A program is a file name in /space/bin."),
    args: z.array(z.string().max(2000)).max(50).default([]),
  })
  .strict();

export const automationAction = z.discriminatedUnion("type", [jobAction, programAction]);

export const automationRun = z
  .object({
    /** `space` (what a file that doesn't say means), or a member's short id (automations.md §4). */
    as: z.string().min(1).max(60).default("space"),
    overlap: z.enum(["skip", "queue", "parallel"]).default("skip"),
    missed: z.enum(["run_once", "skip"]).default("run_once"),
    timeout_minutes: z.number().int().min(1).max(1440).default(60),
    on_approval: z.enum(["wait", "reject_after"]).default("wait"),
    reject_after_minutes: z.number().int().min(1).max(10_080).optional(),
    retries: z.number().int().min(0).max(5).default(0),
    max_cost_usd: z.number().positive().optional(),
  })
  .strict();

export const automationNotify = z
  .object({
    on: z.array(z.enum(["failure", "success", "approval"])).default([]),
    /** `admins`, `run_as`, or members' short ids. */
    to: z.array(z.string().min(1).max(60)).default(["admins"]),
  })
  .strict();

export const automationDefinition = z
  .object({
    version: z.literal(1).default(1),
    name: z.string().min(1).max(120),
    description: z.string().max(500).optional(),
    enabled: z.boolean().default(true),
    trigger: automationTrigger.optional(),
    action: automationAction,
    run: automationRun.prefault({}),
    notify: automationNotify.prefault({}),
  })
  .strict();
export type AutomationDefinition = z.infer<typeof automationDefinition>;

/**
 * What `automations.create` takes: a definition whose `run.as` may be left out, so the server can tell "not
 * said" from "the space". Left out, it runs as the person creating it, or as the person whose job's agent
 * creates it (automations.md §4).
 */
export const automationDraft = automationDefinition.extend({
  run: automationRun.extend({ as: z.string().min(1).max(60).optional() }).prefault({}),
});
export type AutomationDraft = z.infer<typeof automationDraft>;

export const AUTOMATION_STATUSES = ["active", "invalid", "disabled", "needs_consent", "paused"] as const;
export const RUN_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "skipped",
  "stopped",
  "interrupted",
] as const;
export const runStatus = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof runStatus>;
export const RUN_TRIGGERS = ["schedule", "webhook", "event", "manual"] as const;
export const runTrigger = z.enum(RUN_TRIGGERS);

export const automationView = z.object({
  id: z.string(),
  /** `director` when the person's Director made it: it may keep working on it on its own (director.md section 7). */
  createdVia: z.enum(["director"]).nullable().optional(),
  /** The file's name under `/space/automations/`. */
  file: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  /** The wish in the file; `status` says whether it will really run. */
  enabled: z.boolean(),
  status: z.enum(AUTOMATION_STATUSES),
  /** Why it isn't running, in plain words, or null. */
  statusReason: z.string().nullable(),
  /** The trigger in plain words ("Every Monday at 8:00, America/Chicago"), or "Manual only". */
  triggerSummary: z.string(),
  triggerKind: z.enum(["schedule", "every", "webhook", "event", "manual"]).nullable(),
  actionType: z.enum(["job", "program"]).nullable(),
  runAs: z.string(),
  /** For a member-run automation: whether that member's consent matches the current definition. */
  consented: z.boolean().nullable(),
  consentRevision: z.string().optional(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastRunStatus: runStatus.nullable(),
  /** Where the webhook listens, relative to the front door, when the trigger is a webhook. */
  webhookPath: z.string().nullable(),
  hasWebhookSecret: z.boolean(),
  definition: automationDefinition.nullable(),
});
export type AutomationView = z.infer<typeof automationView>;

export const automationRunView = z.object({
  id: z.string(),
  automationId: z.string(),
  trigger: runTrigger.nullable(),
  scheduledFor: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  status: runStatus,
  reason: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  attempt: z.number().int(),
  jobId: z.string().nullable(),
  outputBlobId: z.string().nullable(),
  /** The last few KiB of a program run's output, when asked for. */
  outputTail: z.string().nullable(),
});
export type AutomationRunView = z.infer<typeof automationRunView>;

const manageExposure = exposedTo("session", "key", "job");

export const automationsList = defineTool({
  name: "automations.list",
  description:
    "List the space's automations: each one's trigger, action, who it runs as, whether it is active, and when it runs next. Automations are files in /space/automations/.",
  input: z.object({}),
  output: z.object({ items: z.array(automationView) }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const automationsCreate = defineTool({
  name: "automations.create",
  description:
    "Create an automation: work the space does on a schedule, when a webhook is called, or when something happens. It writes /space/automations/<name>.toml. Set action.type to 'job' (a harness runs an instruction; add action.temporary: true for a fresh job each run that archives itself once it is done, so frequent runs don't fill the job list) or 'program' (a /space/bin program runs, no model call). Leave run.as out and it runs as you, the person creating it (or the person whose job you are), with your agent logins. Set run.as to 'space' for one that needs no personal login, or to another member's short id, who must consent first (a card in this job's chat asks them; you are told when they decide). A webhook trigger returns its secret once. Failure notifications default to off; set notify.on to ['failure'] to opt in.",
  input: z.object({
    /** The file name, without `.toml`. */
    file: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lowercase letters, digits and dashes."),
    definition: automationDraft,
  }),
  output: automationView.extend({ webhookSecret: z.string().nullable() }),
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  auditInput: ["file"],
});

export const automationsUpdate = defineTool({
  name: "automations.update",
  description:
    "Change an automation's file. Pass only what changes: trigger and action replace the old ones as a whole, run and notify merge key by key. Set changes.notify.on to ['failure'] to enable failure notifications or [] to turn them off. Changing the trigger, the action or who it runs as ends a member's consent, so they must approve again.",
  input: z.object({
    id: z.string(),
    changes: z.record(z.string(), z.unknown()),
  }),
  output: automationView,
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  auditInput: ["id"],
});

export const automationsDelete = defineTool({
  name: "automations.delete",
  description: "Delete an automation's file. Its run history stays in Activity.",
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  auditInput: ["id"],
});

export const automationsEnable = defineTool({
  name: "automations.enable",
  description: "Turn an automation on or off. This edits `enabled` in its file.",
  input: z.object({ id: z.string(), enabled: z.boolean() }),
  output: automationView,
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  auditInput: ["id", "enabled"],
});

export const automationsRun = defineTool({
  name: "automations.run",
  description:
    "Run an automation now, whatever its trigger. It follows the automation's overlap and consent rules and says what happened.",
  input: z.object({ id: z.string() }),
  output: z.object({ runId: z.string(), status: runStatus, reason: z.string().nullable() }),
  access: "manage",
  exposure: exposedTo("session", "key", "job", "app"),
  scope: "space",
  auditInput: ["id"],
});

export const automationsConsent = defineTool({
  name: "automations.consent",
  description:
    "Say whether this automation may run as you. Grant it to approve exactly what the file says now; withdraw it at any time. Only the member the automation names can do this, and only for themselves.",
  input: z.object({ id: z.string(), grant: z.boolean(), revision: z.string().optional() }),
  output: automationView,
  access: "self",
  director: "never",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["id", "grant"],
});

export const automationsRotateSecret = defineTool({
  name: "automations.rotateSecret",
  description:
    "Make a new webhook secret for a webhook automation. The secret is shown once; the old secret stops working at once.",
  input: z.object({ id: z.string() }),
  output: z.object({ secret: z.string(), path: z.string() }),
  access: "manage",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["id"],
});

export const automationsSetWebhookSecret = defineTool({
  name: "automations.setWebhookSecret",
  description:
    "Store a webhook secret the sender made, instead of one TurnPanel makes (automations.rotateSecret). Use it when the sender has its own signing key, usually with [trigger.verify] in the file. It is stored encrypted, never shown again, and replaces the earlier secret at once.",
  input: z.object({ id: z.string(), secret: z.string().min(8).max(512) }),
  output: z.object({ ok: z.literal(true), path: z.string() }),
  access: "manage",
  director: "never",
  // Not for jobs: a secret pasted by a person shouldn't pass through a model's context.
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["id"],
});

export const automationsRuns = defineTool({
  name: "automations.runs",
  description:
    "The run history of one automation, or of all of them, newest first. Set includeOutput to read the tail of a program run's output.",
  input: z.object({
    id: z.string().optional(),
    includeOutput: z.boolean().default(false),
    ...pageInput,
  }),
  output: page(automationRunView),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  auditInput: ["id"],
});
