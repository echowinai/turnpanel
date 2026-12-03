import type { automationTools } from "@turnpanel/api";
import type { DotLook } from "../design/status-dot";

export type AutomationStatus = automationTools.AutomationView["status"];

/** The state of an automation, in a word and a dot. */
export const STATUS: Record<AutomationStatus, { word: string; dot: DotLook }> = {
  active: { word: "On", dot: "ok" },
  disabled: { word: "Off", dot: "none" },
  invalid: { word: "Has a problem", dot: "failed" },
  needs_consent: { word: "Waiting for consent", dot: "attention" },
  paused: { word: "Paused", dot: "none" },
};

/** How a run ended, or is going, in a word and a dot. */
export const RUN_WORD: Record<string, { word: string; dot: DotLook }> = {
  succeeded: { word: "Succeeded", dot: "ok" },
  failed: { word: "Failed", dot: "failed" },
  timed_out: { word: "Timed out", dot: "failed" },
  running: { word: "Running", dot: "running" },
  queued: { word: "Queued", dot: "none" },
  skipped: { word: "Skipped", dot: "none" },
  stopped: { word: "Stopped", dot: "none" },
  interrupted: { word: "Interrupted", dot: "attention" },
};

/** What set a run off. */
export const TRIGGER_WORD: Record<string, string> = {
  schedule: "On schedule",
  webhook: "Webhook",
  event: "Event",
  manual: "Run by hand",
};

/** The work a run did, as Activity names it. */
export const ACTION_WORD: Record<string, string> = {
  job: "Job",
  program: "Program",
};

export const runWord = (status: string) => RUN_WORD[status] ?? { word: status, dot: "none" as DotLook };

/** A run that is still going: the job can be watched live. */
export const isLive = (status: string) => status === "running" || status === "queued";

/** Who an automation runs as, in words: the space, you, or another member. */
export function runsAsWords(runAs: string, myShortId: string | undefined): string {
  if (runAs === "space") return "Runs as the space";
  return runAs === myShortId ? "Runs as you" : "Runs as a member";
}

/** The path of a job in a space. */
export const jobPath = (spaceId: string, jobId: string) => `/spaces/${spaceId}/jobs/${jobId}`;
