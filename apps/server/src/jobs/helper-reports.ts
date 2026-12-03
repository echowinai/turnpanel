import {
  HELPER_STATUS_HEADER,
  type HelperEventKind,
  type HelperReport,
  type NotifyParent,
} from "@turnpanel/api";

/**
 * Helpers report back (jobs.md section 3, "Helpers report back"): what a helper started with `jobs.start` tells its
 * parent's harness by itself, so the parent never has to poll it. The job service records each report as a notice on
 * the parent and delivers what is pending to the parent's harness; this module decides what is reported and words
 * the message the harness gets.
 */

/** The notice code each report is recorded under on the parent. */
export const HELPER_REPORT_CODE: Record<HelperEventKind, string> = {
  completed: "helper_finished",
  failed: "helper_stopped",
  stopped: "helper_stopped",
  needs_input: "helper_needs_input",
  paused: "helper_paused",
  progress: "helper_progress",
};

/**
 * Every notice that waits for the parent's harness until it has been delivered: the reports above, and what a
 * harness's own sub-agents report (`usage_paused`, `usage_tree_resumed`).
 */
export const PENDING_REPORT_CODES: readonly string[] = [
  ...new Set([...Object.values(HELPER_REPORT_CODE), "usage_paused", "usage_tree_resumed"]),
];

export { HELPER_STATUS_HEADER };

/** The most of one helper's answer a report carries, and of all answers in one message; `jobs.get` has the rest. */
export const RESULT_MAX_CHARS = 8_000;
export const MESSAGE_RESULTS_MAX_CHARS = 24_000;

/** How often a helper's progress may be reported to its parent. */
export const PROGRESS_INTERVAL_MS = 60_000;

/** Whether a helper with this setting reports this event (the default: everything but progress). */
export function notifies(setting: NotifyParent | undefined, event: HelperEventKind): boolean {
  const notify = setting ?? "final";
  if (notify === "none") return false;
  return event !== "progress" || notify === "all";
}

/** Whether a report wakes an idle parent: everything but progress, unless the helper was started with wakeParent false. */
export function wakes(wakeParent: boolean | undefined, event: HelperEventKind): boolean {
  return wakeParent !== false && event !== "progress";
}

/** A helper's answer cut to what a report carries. */
export function cutResult(text: string, max = RESULT_MAX_CHARS): { result: string; resultCut?: true } {
  const trimmed = text.trim();
  if (trimmed.length <= max) return { result: trimmed };
  return { result: `${trimmed.slice(0, max).trimEnd()}…`, resultCut: true };
}

/** The line the parent's transcript shows for a report. */
export function reportNotice(r: HelperReport): string {
  const name = `Helper "${r.title}" (${r.jobId})`;
  switch (r.event) {
    case "completed":
      return `${name} finished: ${r.summary}`;
    case "failed":
      return `${name} failed: ${r.summary}`;
    case "stopped":
      return `${name} stopped: ${r.summary}`;
    case "needs_input":
      return `${name} needs input: ${r.summary}`;
    case "paused":
      return `${name} paused: ${r.summary}`;
    case "progress":
      return `${name} progress: ${r.summary}`;
  }
}

/** A pending report as the job service reads it: the notice's job and order, its text, and the helper's report. */
export interface PendingReport {
  job_id: string;
  seq: number;
  text: string;
  helper?: HelperReport | undefined;
}

const VERB: Record<HelperEventKind, [string, string]> = {
  completed: ["finished", "finished"],
  failed: ["failed", "failed"],
  stopped: ["stopped", "stopped"],
  needs_input: ["needs input", "need input"],
  paused: ["is paused", "are paused"],
  progress: ["reported progress", "reported progress"],
};

/**
 * Leaves out what a later report makes stale: a helper's progress when anything newer of it is pending, and a
 * report repeated word for word. Order is kept (per helper it is the order they happened in).
 */
export function dedupeReports(reports: readonly PendingReport[]): PendingReport[] {
  const sorted = [...reports].sort((a, b) => a.seq - b.seq || a.job_id.localeCompare(b.job_id));
  const kept: PendingReport[] = [];
  for (const [i, r] of sorted.entries()) {
    const h = r.helper;
    if (!h) {
      kept.push(r);
      continue;
    }
    const later = sorted.slice(i + 1).filter((o) => o.helper?.jobId === h.jobId);
    if (h.event === "progress" && later.length) continue;
    if (later.some((o) => o.helper?.event === h.event && o.helper.summary === h.summary)) continue;
    kept.push(r);
  }
  return kept;
}

function describe(h: HelperReport): string {
  const on = [h.harness, h.model].filter(Boolean).join(", ");
  return `Helper "${h.title}" (${h.jobId}${on ? `, ${on}` : ""})`;
}

/**
 * The message a parent's harness gets for its pending reports: one message for however many there are, with a
 * headline when several helpers reported ("3 helpers finished: ..."), each helper's answer up to a size, and how to
 * read the rest.
 */
export function composeHelperMessage(reports: readonly PendingReport[]): string {
  const kept = dedupeReports(reports);
  const helpers = kept.filter((r) => r.helper).map((r) => r.helper as HelperReport);
  const lines: string[] = [HELPER_STATUS_HEADER];
  if (helpers.length > 1) {
    const groups = new Map<HelperEventKind, string[]>();
    for (const h of helpers) groups.set(h.event, [...(groups.get(h.event) ?? []), `"${h.title}"`]);
    lines.push(
      [...groups]
        .map(([event, titles]) => {
          const [one, many] = VERB[event];
          return `${titles.length} helper${titles.length === 1 ? "" : "s"} ${titles.length === 1 ? one : many}: ${titles.join(", ")}.`;
        })
        .join(" "),
    );
  }
  let budget = MESSAGE_RESULTS_MAX_CHARS;
  for (const r of kept) {
    const h = r.helper;
    if (!h) {
      lines.push(r.text);
      continue;
    }
    const read = `jobs_get with jobId ${h.jobId}`;
    switch (h.event) {
      case "completed": {
        lines.push(`- ${describe(h)} finished.`);
        const result = h.result?.trim();
        if (result && result.length <= budget) {
          budget -= result.length;
          lines.push(`  Its answer:\n${indent(result)}`);
          lines.push(
            h.resultCut
              ? `  The answer was cut there; ${read} has all of it.`
              : `  Its full transcript: ${read}.`,
          );
        } else if (result) {
          lines.push(`  ${h.summary}`, `  Its answer is too long to include here; read it with ${read}.`);
        } else lines.push(`  It gave no answer in words. Its transcript: ${read}.`);
        break;
      }
      case "failed":
        lines.push(`- ${describe(h)} failed: ${h.summary} Its transcript: ${read}.`);
        break;
      case "stopped":
        lines.push(`- ${describe(h)} stopped: ${h.summary} Its transcript: ${read}.`);
        break;
      case "needs_input":
        lines.push(
          `- ${describe(h)} needs input: ${h.summary}${h.answeredBy ? ` ${h.answeredBy} can answer it in TurnPanel.` : ""} It waits until then; you can't answer it for them, but you can tell the person.`,
        );
        break;
      case "paused":
        lines.push(
          `- ${describe(h)} is paused: ${h.summary}${h.resetsAt ? ` Usage resets at ${h.resetsAt}.` : ""} It continues by itself, or with jobs_resume.`,
        );
        break;
      case "progress":
        lines.push(`- ${describe(h)} progress: ${h.summary}`);
        break;
    }
  }
  if (helpers.length)
    lines.push("Helpers report back by themselves like this; there is no need to poll them with jobs_get.");
  return lines.join("\n");
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

/** A short summary of an answer: its first line, cut near 200 characters. */
export function summarize(text: string, max = 200): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  return line.length <= max ? line : `${line.slice(0, max).trimEnd()}…`;
}
