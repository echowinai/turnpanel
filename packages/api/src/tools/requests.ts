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
