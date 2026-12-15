import { z } from "zod";
import { SPACE_ICON_MAX, spaceResources } from "../entities.js";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Space migration (space-migration.md): copying what a space holds into a new space, chosen fresh. The source
 * is never changed by it beyond the pause while its files are packed, and archived by it only when `archiveSource`
 * asks, once the new space is done.
 */

export const MIGRATION_STATES = [
  "planning",
  "creating",
  "pausing",
  "copying",
  "installing",
  "starting",
  "done",
  "failed",
  "cancelled",
] as const;
export const migrationState = z.enum(MIGRATION_STATES);
export type MigrationState = z.infer<typeof migrationState>;

/** The new space, with the choices of the New space dialog (screens.md §1). */
export const migrationTarget = z.object({
  name: z.string().min(1).max(80),
  icon: z.string().max(SPACE_ICON_MAX).optional(),
  /** `vm`, `container`, or `host` for a local space on this computer. Absent: as for `spaces.create`. */
  runtime: z.enum(["vm", "container", "host"]).optional(),
  nodeId: z.string().optional(),
  resources: spaceResources.partial().optional(),
  /** A local target runs with no sandbox; the caller says they understand, as for `spaces.create`. */
  hostRisksAccepted: z.boolean().optional(),
});
export type MigrationTarget = z.infer<typeof migrationTarget>;

export const migrationOptions = z.object({
  /** Copy `/work`. On by default. */
  work: z.boolean().default(true),
  /** The people whose home is copied. Absent: every member who has one. */
  homes: z.array(z.string()).optional(),
  /** "Leave out folders that can be rebuilt" (space-migration.md §1.3). On by default. */
  leaveOutRebuildable: z.boolean().default(true),
  /** Organization secrets made available to the new space. Absent: every one the old space has. */
  organizationSecrets: z.array(z.string()).optional(),
  /** Turn the old space's automations and integrations off and the new space's on at the end (§5). */
  handOver: z.boolean().default(false),
  /**
   * Running jobs in the old space are stopped when its files are packed instead of waited for. The admin
   * confirmed it (§4, "Consistency").
   */
  stopRunningJobs: z.boolean().default(false),
  /**
   * Archive the old space once the new one is done (space-migration.md §5.1, "Switching to a container"). Off by
   * default. Never done when the migration fails or is cancelled, so the old space keeps running then.
   */
  archiveSource: z.boolean().default(false),
});
export type MigrationOptions = z.infer<typeof migrationOptions>;

export const migrationInput = z.object({
  target: migrationTarget,
  options: migrationOptions.default({
    work: true,
    leaveOutRebuildable: true,
    handOver: false,
    stopRunningJobs: false,
    archiveSource: false,
  }),
});
export type MigrationInput = z.infer<typeof migrationInput>;

/** The rows of the contract (space-migration.md §1.1 and §1.2). */
export const MIGRATED_ROWS = [
  "space_files",
  "work",
  "homes",
  "settings",
  "environment",
  "members",
  "secrets",
  "harnesses",
  "apps",
  "program_state",
  "extensions",
  "automations",
  "integrations",
  "machine",
  "browser_settings",
] as const;
export const NOT_MIGRATED_ROWS = [
  "jobs",
  "harness_sessions",
  "automation_runs",
  "harness_sign_ins",
  "browser_data",
  "system_layer",
  "audit",
  "notifications",
  "identity",
] as const;
export const migrationRowId = z.enum([...MIGRATED_ROWS, ...NOT_MIGRATED_ROWS]);
export type MigrationRowId = z.infer<typeof migrationRowId>;

export const migrationRow = z.object({
  id: migrationRowId,
  /** The row in plain words: "Space files". */
  label: z.string(),
  /** What it holds or what happened, in plain words with counts and sizes. */
  detail: z.string(),
  count: z.number().int().nonnegative().optional(),
  bytes: z.number().int().nonnegative().optional(),
  /** False when the row doesn't apply to this target, with why in `detail`. */
  applies: z.boolean(),
});
export type MigrationRow = z.infer<typeof migrationRow>;

export const migrationHome = z.object({
  personId: z.string(),
  name: z.string(),
  bytes: z.number().int().nonnegative(),
  included: z.boolean(),
});

export const migrationWarning = z.object({
  kind: z.enum([
    "not_member",
    "not_installed",
    "outside_work",
    "too_small",
    "dropped",
    "not_applied",
    "link",
    "identity",
  ]),
  /** In plain words, ready to show. */
  text: z.string(),
});
export type MigrationWarning = z.infer<typeof migrationWarning>;

export const migrationPlan = z.object({
  source: z.object({ id: z.string(), name: z.string(), runtime: z.enum(["vm", "container", "host"]) }),
  target: z.object({
    name: z.string(),
    runtime: z.enum(["vm", "container", "host"]),
    nodeId: z.string(),
    nodeName: z.string(),
  }),
  /** §1.1, each row with what it holds, or why it doesn't apply to this target. */
  comesAlong: z.array(migrationRow),
  /** §1.2, the rows with something in them. */
  staysBehind: z.array(migrationRow),
  bytes: z.object({
    copy: z.number().int().nonnegative(),
    /** What "Leave out folders that can be rebuilt" leaves out (whether or not it is on). */
    rebuildable: z.number().int().nonnegative(),
    /** Room on the target: the data disk, the node's or the host's free space. Null when unknown. */
    available: z.number().int().nonnegative().nullable(),
    fits: z.boolean(),
  }),
  homes: z.array(migrationHome),
  organizationSecrets: z.array(z.object({ id: z.string(), name: z.string(), included: z.boolean() })),
  /** People who won't be members of the target. */
  notMembers: z.array(z.object({ personId: z.string(), name: z.string() })),
  warnings: z.array(migrationWarning),
});
export type MigrationPlan = z.infer<typeof migrationPlan>;

/** The plan's rows with what actually happened (§6), kept in the new space's settings. */
export const migrationReport = z.object({
  comesAlong: z.array(migrationRow),
  staysBehind: z.array(migrationRow),
  warnings: z.array(migrationWarning),
});
export type MigrationReport = z.infer<typeof migrationReport>;

export const migrationView = z.object({
  id: z.string(),
  sourceSpaceId: z.string(),
  sourceName: z.string(),
  /** Null until the new space exists (`creating`), and again after a cancel deleted it. */
  targetSpaceId: z.string().nullable(),
  targetName: z.string(),
  state: migrationState,
  /** What is being done now, in plain words. */
  step: z.string().nullable(),
  startedBy: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  options: migrationOptions,
  report: migrationReport.nullable(),
});
export type MigrationView = z.infer<typeof migrationView>;

/** What a space's General settings show of a migration (§6). */
export const migratedFrom = z.object({
  spaceId: z.string(),
  name: z.string(),
  at: z.string(),
  by: z.string(),
  migrationId: z.string(),
  report: migrationReport,
});
export type MigratedFrom = z.infer<typeof migratedFrom>;

export const migratedTo = z.object({
  spaceId: z.string(),
  name: z.string(),
  at: z.string(),
  migrationId: z.string(),
});
export type MigratedTo = z.infer<typeof migratedTo>;

export const spaceMigratePlan = defineTool({
  name: "space.migrate.plan",
  description:
    "Plan copying this space into a new one (another runtime, node or resources). Changes nothing: answers what comes along and what stays behind, with counts and sizes, whether the target has room, and what needs attention.",
  input: migrationInput,
  output: migrationPlan,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
});

export const spaceMigrate = defineTool({
  name: "space.migrate",
  description:
    "Copy this space into a new space, as space.migrate.plan described. The plan is checked again first. Answers once the migration is under way; follow it with space.migrations.get.",
  input: migrationInput,
  output: z.object({ migrationId: z.string(), spaceId: z.string().nullable() }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["target"],
});

const migrationRef = z.object({ migrationId: z.string().min(1) });

export const spaceMigrationsGet = defineTool({
  name: "space.migrations.get",
  annotations: { readOnlyHint: true },
  description: "Get a migration: its state, what it is doing, and its report once done.",
  input: migrationRef,
  output: migrationView,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const spaceMigrationsCancel = defineTool({
  name: "space.migrations.cancel",
  description: "Cancel a migration that hasn't finished. The new space is deleted; the old one is resumed.",
  input: migrationRef,
  output: migrationView,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["migrationId"],
});

export const spaceMigrationsRetry = defineTool({
  name: "space.migrations.retry",
  description: "Carry on with a failed migration from where it stopped.",
  input: migrationRef,
  output: migrationView,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["migrationId"],
});
