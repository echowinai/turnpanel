import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Requests a job's tool call left for a person to decide (job-events.md §2, `request.pending`). Approving an app
 * is `apps.install` with the hash shown, and consenting is `automations.consent`; both close the request. This is
 * the one answer with no tool of its own elsewhere: "Not now" on an app.
 */
export const requestsDismiss = defineTool({
  name: "requests.dismiss",
  description:
    "Close a pending app install request in a job without approving it (the card's Not now). The app stays uninstalled and the job is told.",
  input: z.object({ jobId: z.string(), requestId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "manage",
  exposure: exposedTo("session"),
  scope: "space",
});

/**
 * The person's answer to what a job left open at the end of a turn (`job_cleanup`, terminal.md "When the job is
 * done"): the items in `close` are stopped or closed, every other item in the request is kept open and not asked
 * about again in this job. An empty `close` is "Keep open".
 */
export const requestsCleanup = defineTool({
  name: "requests.cleanup",
  description:
    "Answer the prompt about terminals and tabs a job left open: close the listed items and keep the rest open. Only from the job's own page.",
  input: z.object({
    jobId: z.string(),
    requestId: z.string(),
    close: z.array(z.string()).max(64),
  }),
  output: z.object({ ok: z.literal(true), closed: z.array(z.string()), kept: z.array(z.string()) }),
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
});

export const requestsPending = defineTool({
  name: "requests.pending",
  description:
    "List open job and service review destinations for the signed-in person, without request contents.",
  annotations: { readOnlyHint: true },
  input: z.object({}),
  output: z.object({
    proposals: z.array(z.object({ serviceId: z.string(), proposalId: z.string() })),
    items: z.array(
      z.object({
        jobId: z.string(),
        id: z.string(),
        lastSeq: z.number().int(),
        kind: z.enum([
          "approval",
          "question",
          "elicitation",
          "app_install",
          "automation_consent",
          "job_cleanup",
          "director_confirm",
        ]),
        automationId: z.string().optional(),
      }),
    ),
  }),
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
});

export type PendingReview = z.output<typeof requestsPending.output>["items"][number];

export const workerNeed = z
  .object({
    kind: z.enum(["package", "harness"]),
    name: z.string().regex(/^[a-z0-9][a-z0-9+_.-]{0,79}$/),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export const requestsHelp = defineTool({
  name: "requests.help",
  description:
    "Ask the Director that delegated this job for one missing Alpine package or agent harness in this space. Give a short reason. Wait for the result. Never send commands or credentials.",
  input: workerNeed,
  output: z.object({ requestId: z.string(), status: z.literal("pending") }),
  scope: "space",
  access: "act",
  exposure: exposedTo("job"),
  auditInput: ["kind", "name"],
});

export const requestsDecideHelp = defineTool({
  name: "requests.decideHelp",
  description:
    "Inspect a delegated worker's prerequisite, compare it with the original assignment, then prepare it or decline. A blocked request stays open. Retry only after resolving its blocker.",
  input: z
    .object({ jobId: z.string(), requestId: z.string(), decision: z.enum(["inspect", "prepare", "decline"]) })
    .strict(),
  output: z.object({
    status: z.enum(["pending", "blocked", "approved", "declined", "cancelled"]),
    need: workerNeed,
    next: z.string(),
  }),
  scope: "space",
  access: "act",
  director: "allow",
  exposure: exposedTo("session"),
  auditInput: ["jobId", "requestId", "decision"],
});
