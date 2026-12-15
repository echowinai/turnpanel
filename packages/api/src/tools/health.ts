import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/** Health checks, local logs and "Report a problem" (health.md). */

export const HEALTH_STATUSES = ["pass", "info", "warn", "critical", "unknown"] as const;
export const healthStatus = z.enum(HEALTH_STATUSES);
export type HealthStatus = z.infer<typeof healthStatus>;

export const healthCheck = z.object({
  /** Stable: "node.disk_free", "space.vm_running". */
  id: z.string(),
  scope: z.enum(["node", "space", "workspace"]),
  /** For space checks, which space. */
  spaceId: z.string().nullable(),
  status: healthStatus,
  /** What was checked. */
  title: z.string(),
  /** What was found, in plain words. */
  detail: z.string(),
  /** The next step. */
  fix: z
    .object({ label: z.string(), route: z.string().optional(), command: z.string().optional() })
    .nullable(),
});
export type HealthCheckResult = z.infer<typeof healthCheck>;

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export const logLevel = z.enum(LOG_LEVELS);
export type LogLevel = z.infer<typeof logLevel>;

export const logLine = z.object({
  time: z.string(),
  level: logLevel,
  component: z.string(),
  message: z.string(),
  space: z.string().optional(),
  job: z.string().optional(),
});
export type LogLineView = z.infer<typeof logLine>;

/** Who may look: a space's admins for their own space, workspace admins for everything else. */
function scopedAccess(input: { space?: string | undefined }) {
  return input.space ? ("space_admin" as const) : ("workspace_admin" as const);
}

export const healthChecks = defineTool({
  name: "health.checks",
  annotations: { readOnlyHint: true },
  description:
    "Run the health checks and return them, failing ones first. Give `space` to see one space's checks (space admins); without it you get the whole node and organization (organization admins).",
  input: z.object({ space: z.string().optional() }),
  output: z.object({
    overall: healthStatus,
    checkedAt: z.string(),
    checks: z.array(healthCheck),
  }),
  access: "workspace_admin",
  director: "allow",
  accessFor: scopedAccess,
  spaceFrom: (input) => input.space,
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const healthLogs = defineTool({
  name: "health.logs",
  description:
    "Read this node's local logs, newest last, filtered by component, level and space. Logs are diagnostics with secrets removed; the audit log is the record of who did what.",
  input: z.object({
    space: z.string().optional(),
    component: z.string().max(80).optional(),
    /** Lines at this level or more serious. */
    level: logLevel.default("info"),
    limit: z.number().int().min(1).max(1000).default(200),
    since: z.string().optional(),
  }),
  output: z.object({ lines: z.array(logLine), components: z.array(z.string()) }),
  access: "workspace_admin",
  director: "allow",
  accessFor: scopedAccess,
  spaceFrom: (input) => input.space,
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["space", "component", "level"],
});

export const reportFile = z.object({
  name: z.string(),
  bytes: z.number().int().nonnegative(),
  /** What is in it, in plain words, for the review before anything leaves. */
  summary: z.string(),
});

export const healthReport = defineTool({
  name: "health.report",
  description:
    "Build a problem report: your description, the health checks, versions, the redacted configuration and recent logs, saved on this node for you to review. Never job content, files, memory or secrets. With `send`, an already built report is sent to TurnPanel support (only when this organization has that turned on).",
  input: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("create"),
      description: z.string().min(1).max(4000),
      space: z.string().optional(),
      /** How much log to include, in hours. */
      hours: z.number().int().min(1).max(72).default(24),
    }),
    z.object({
      action: z.literal("send"),
      reportId: z.string(),
      /** Must match the report's space, if it has one. */
      space: z.string().optional(),
    }),
  ]),
  output: z.object({
    reportId: z.string(),
    createdAt: z.string(),
    /** The folder holding the report's files on this node. */
    path: z.string(),
    files: z.array(reportFile),
    sentTo: z.string().nullable(),
    /** The reference support gave when the report went through the TurnPanel add-on ("TP-1234"), else null. */
    reference: z.string().nullable().default(null),
    /** Why it can't be sent, in plain words, or null when it can. */
    sendUnavailable: z.string().nullable(),
  }),
  access: "workspace_admin",
  director: "allow",
  accessFor: scopedAccess,
  spaceFrom: (input) => input.space,
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: [],
});
