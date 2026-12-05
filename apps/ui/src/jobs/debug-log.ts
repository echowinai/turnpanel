import type { Job, Space } from "@turnpanel/api";
import type { ServerBuild } from "../developer/build";
import type { Snapshot } from "./transcript";

/** How many of the latest turns, errors and failed tools the log lists. */
const RECENT = 20;

export interface DebugLogInput {
  job: Job | null | undefined;
  jobId: string;
  space: Space;
  snapshot: Snapshot;
  build: ServerBuild | undefined;
  desktop: string | null;
  now: Date;
  userAgent: string;
  path: string;
}

/**
 * This job's run, as plain text for TurnPanel's engineering team ("Copy debug log" in the job menu). It names what
 * ran, where and how it went: ids, versions, the harness and model, the space's runtime, turn timings, tasks and
 * errors. It never includes what was said: no message text, titles, tool inputs or outputs, and no names of people
 * or spaces, so the person can send it without leaking the conversation.
 */
export function jobDebugLog(input: DebugLogInput): string {
  const { job, space, snapshot, build } = input;
  const lines: string[] = [];
  const row = (label: string, value: unknown) => {
    if (value === undefined || value === null || value === "") return;
    lines.push(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  };
  const section = (title: string) => lines.push("", `## ${title}`);

  lines.push("# TurnPanel job debug log");
  row("Generated", input.now.toISOString());

  section("Build");
  row("Version", build?.version ?? "unknown");
  row("Edition", build?.edition);
  row("Official build", build?.official);
  row("Node", build?.nodeId);
  row("Desktop app", input.desktop);
  row("Browser", input.userAgent);
  row("Page", input.path);

  section("Space");
  row("Space id", space.id);
  row("Kind", space.kind);
  row("Sandbox", space.sandbox);
  row("Status", space.status);
  row("Base image", space.imageVersion);
  row("Your role", space.role);

  section("Job");
  row("Job id", input.jobId);
  row("Status", snapshot.status ?? job?.status);
  row("Resumes at", snapshot.resumesAt ?? job?.resumesAt);
  row("Harness", snapshot.harness ?? job?.harness);
  row("Model", snapshot.model ?? job?.model);
  row("Model options", snapshot.modelOptions ?? job?.modelOptions);
  row("Permission mode", snapshot.permissionMode ?? job?.permissionMode);
  row("Origin", job?.origin);
  row("Parent job", job?.parentJobId);
  row("Temporary", job?.temporary);
  row("Archived", snapshot.archived ?? (job ? job.archivedAt !== null : undefined));
  row("Created", job?.createdAt);
  row("Updated", job?.updatedAt);
  row("Last event seq", Math.max(snapshot.lastSeq, job?.lastSeq ?? 0));
  row("Turn active", snapshot.turnActive);

  section("Usage");
  const earlier = snapshot.earlier;
  const turns = Object.entries(snapshot.turns).sort(([, a], [, b]) => a.startedAt.localeCompare(b.startedAt));
  row("Turns", turns.length + (earlier?.turns ?? 0));
  row("Input tokens", snapshot.usage.inputTokens + (earlier?.inputTokens ?? 0));
  row("Cached input tokens", snapshot.usage.cachedInputTokens + (earlier?.cachedInputTokens ?? 0));
  row("Output tokens", snapshot.usage.outputTokens + (earlier?.outputTokens ?? 0));
  const cost =
    snapshot.usage.costUsd === null && (earlier?.costUsd ?? null) === null
      ? null
      : (snapshot.usage.costUsd ?? 0) + (earlier?.costUsd ?? 0);
  row("Cost (USD)", cost === null ? null : cost.toFixed(4));
  if (snapshot.context) {
    row(
      "Context",
      `${snapshot.context.usedTokens} of ${snapshot.context.windowTokens} tokens at ${snapshot.context.at}`,
    );
  }
  if (snapshot.modelLoading) row("Model loading", snapshot.modelLoading);
  if (earlier) row("Earlier turns not loaded", earlier.turns);

  section(`Recent turns (latest ${Math.min(RECENT, turns.length)} of ${turns.length} loaded)`);
  if (turns.length === 0) lines.push("None loaded");
  for (const [id, t] of turns.slice(-RECENT)) {
    lines.push(
      `- ${id}: ${t.startedAt} to ${t.endedAt ?? "running"}, ${t.outcome ?? (t.endedAt ? "ended" : "running")}, ${t.outputTokens} output tokens`,
    );
  }

  const tasks = Object.values(snapshot.tasks);
  section("Background tasks");
  if (tasks.length === 0) lines.push("None");
  for (const t of tasks) {
    lines.push(
      `- ${t.taskId} (${t.kind}): ${t.status}, started ${t.startedAt}${t.endedAt ? `, ended ${t.endedAt}` : ""}`,
    );
  }

  const problems: string[] = [];
  for (const item of snapshot.items) {
    if (item.type === "error") {
      problems.push(
        `- error ${item.error.code}${item.error.retryable ? " (retryable)" : ""}: ${item.error.message}`,
      );
    } else if (item.type === "turnEnd") {
      problems.push(
        `- turn ${item.outcome}${item.error ? `: ${item.error.code}: ${item.error.message}` : ""}`,
      );
    } else if (item.type === "tool" && item.status === "error") {
      problems.push(`- tool ${item.name} failed at ${item.endedAt ?? item.startedAt}`);
    } else if (item.type === "notice" && item.level === "warning") {
      problems.push(`- warning ${item.code}`);
    }
  }
  section(`Errors and warnings (latest ${Math.min(RECENT, problems.length)} of ${problems.length} loaded)`);
  if (problems.length === 0) lines.push("None");
  lines.push(...problems.slice(-RECENT));

  return `${lines.join("\n")}\n`;
}
