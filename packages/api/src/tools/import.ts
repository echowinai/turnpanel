import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Bringing a v1 install over (docs/specs/v1-migration.md). Only workspace admins in a signed-in session
 * can look at, start or read an import: it creates people, spaces and secrets.
 */

export const IMPORT_STEPS = [
  "survey",
  "people",
  "spaces",
  "space_content",
  "jobs",
  "scripts",
  "apps",
  "secrets",
  "models",
  "integrations",
  "automations",
  "settings",
  "verify",
  "finish",
] as const;
export const importStepId = z.enum(IMPORT_STEPS);
export type ImportStepId = z.infer<typeof importStepId>;

export const importStepStatus = z.enum(["pending", "running", "done", "failed", "skipped"]);

export const importStep = z.object({
  id: importStepId,
  label: z.string(),
  status: importStepStatus,
  /** Units finished and expected in the running step (files, chats, spaces); zero when it has no units. */
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  message: z.string().nullable(),
});
export type ImportStepView = z.infer<typeof importStep>;

export const IMPORT_STATES = ["idle", "running", "failed", "complete"] as const;

export const importStatusView = z.object({
  state: z.enum(IMPORT_STATES),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  steps: z.array(importStep),
  /** Why it stopped, with what to do; set when `state` is `failed`. */
  error: z.string().nullable(),
});
export type ImportStatus = z.infer<typeof importStatusView>;

/** What `workspace:import` delivers: the step that changed, and the overall state. */
export const importProgressEvent = z.object({
  state: z.enum(IMPORT_STATES),
  step: importStep,
  error: z.string().nullable(),
});
export type ImportProgressEvent = z.infer<typeof importProgressEvent>;

export const importLocation = z.object({
  profileId: z.string(),
  profileName: z.string(),
  path: z.string(),
});

export const importDetection = z.object({
  /** A v1 install exists on this machine. */
  found: z.boolean(),
  /** The workspace already has a `migrated_from_v1` record, so the importer won't offer to run. */
  alreadyImported: z.boolean(),
  agentsRoots: z.array(importLocation),
  appData: z.string().nullable(),
  /** What a start would bring over, counted without changing anything. */
  summary: z.object({
    spaces: z.number().int(),
    people: z.number().int(),
    conversations: z.number().int(),
    scripts: z.number().int(),
    apps: z.number().int(),
    schedules: z.number().int(),
    models: z.number().int(),
    bytes: z.number().int(),
  }),
  /** Whether this node can run regular spaces; when it can't they are imported parked. */
  canRunSpaces: z.boolean(),
  /** Every place looked in and what was there, so a person can see why nothing was found (v1-migration.md §1). */
  checked: z.array(
    z.object({
      path: z.string(),
      what: z.enum(["app_data", "agents"]),
      found: z.boolean(),
      note: z.string(),
    }),
  ),
});
export type ImportDetection = z.infer<typeof importDetection>;

export const ATTENTION_KINDS = [
  "super_space",
  "parked_space",
  "harness_sign_in",
  "script_review",
  "app_review",
  "app_conversion",
  "host_folder",
  "extension_reinstall",
  "secret_unreadable",
  "model_not_registered",
  "set_password",
  "automation_review",
  "integration_authorize",
  "work_files",
  "tunnel",
  "telemetry",
  "other",
] as const;

export const importAttention = z.object({
  kind: z.enum(ATTENTION_KINDS),
  spaceId: z.string().nullable(),
  spaceName: z.string().nullable(),
  title: z.string(),
  detail: z.string(),
});
export type ImportAttention = z.infer<typeof importAttention>;

export const importReportView = z.object({
  generatedAt: z.string(),
  /** False while the import is still running or stopped before the end. */
  complete: z.boolean(),
  /** Counts of what moved, by kind ("spaces", "conversations", "memories", ...). */
  moved: z.record(z.string(), z.number().int()),
  /** What needs a person: sign-ins per space, scripts and apps to review, passwords to set. */
  attention: z.array(importAttention),
  /** Things that were in v1 and were not imported, each with the reason. */
  skipped: z.array(z.object({ what: z.string(), reason: z.string() })),
  /** Always-listed removals (docs/specs/v1-migration.md section 4). */
  notImported: z.array(z.object({ what: z.string(), reason: z.string() })),
  /** People who need a way to sign in; the owner shares a link or resets their password. */
  needsPassword: z.array(
    z.object({ personId: z.string(), email: z.string(), name: z.string(), link: z.string().nullable() }),
  ),
  /** Invitations made for v1 people who had never signed in. The token is shown once, here. */
  invitations: z.array(z.object({ email: z.string(), token: z.string(), expiresAt: z.string() })),
  verification: z.object({
    ok: z.boolean(),
    checks: z.array(
      z.object({ name: z.string(), expected: z.number().int(), actual: z.number().int(), ok: z.boolean() }),
    ),
    /** Every v1 file still has the size and hash the manifest recorded. */
    v1Untouched: z.boolean(),
  }),
  v1Folders: z.object({
    paths: z.array(z.string()),
    /** When the importer verified, and the earliest day it offers to delete v1's data. Never deleted by default. */
    verifiedAt: z.string().nullable(),
    offerDeleteAfter: z.string().nullable(),
    deleted: z.literal(false),
  }),
});
export type ImportReport = z.infer<typeof importReportView>;

/**
 * v1's folders named by hand, for an install kept somewhere detection doesn't look: its application data (with
 * settings.json, users.json...) and its agents tree (`~/.turnpanel/agents`). Absolute paths on this machine.
 */
export const v1Folders = z.object({
  appData: z.string().min(1).max(1024).optional(),
  agentsRoot: z.string().min(1).max(1024).optional(),
});

export const importDetect = defineTool({
  name: "import.detect",
  description:
    "Look for a v1 TurnPanel install on this machine and say what an import would bring over. Changes nothing. Name v1's folders when they aren't in the usual places.",
  input: v1Folders,
  output: importDetection,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const importStart = defineTool({
  name: "import.start",
  description:
    "Import the v1 install on this machine: people, spaces, jobs, memory, skills, scripts, apps, automations, secrets, models and settings. It records a manifest first, never changes v1's folder, and resumes where it stopped if interrupted. Give the owner's email when v1 wasn't signed in to a TurnPanel account.",
  input: v1Folders.extend({
    ownerEmail: z.string().email().optional(),
    ownerName: z.string().min(1).max(120).optional(),
  }),
  output: importStatusView,
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: [],
});

export const importStatus = defineTool({
  name: "import.status",
  annotations: { readOnlyHint: true },
  description: "Where the import is: each step, how far it got, and whether it stopped with an error.",
  input: z.object({}),
  output: importStatusView,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const importReport = defineTool({
  name: "import.report",
  description:
    "The import's report: what moved, what was left out and why, and what each person needs to do (sign in to harnesses per space, review scripts and apps).",
  input: z.object({}),
  output: importReportView,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});
