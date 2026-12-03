import { type Job, type JobTask, USAGE_WAIT_TASK } from "@turnpanel/api";

/**
 * Waiting in the background (jobs.md section 3, "Waiting in the background"): a job whose turn is over but whose
 * harness still runs work it will come back to (a backgrounded command, a monitor, a sub-agent it runs in the
 * background, a wake-up it scheduled). Such a job isn't done, and the chat and the panel say what it waits for.
 * Pure, so the rule can be tested without React.
 */

export interface BackgroundItem {
  /** The task id, or the agent's job id. */
  id: string;
  kind: JobTask["kind"] | "agent";
  title: string;
  /** The command a shell task runs, when known. */
  command?: string | undefined;
  /** When TurnPanel first heard of it. */
  since: string;
  /** When a wake-up is due. */
  dueAt?: string | undefined;
  /** The call that started it, to open the chat there. */
  callId?: string | undefined;
  /** An agent's own job. */
  jobId?: string | undefined;
  /** A task the harness can stop (jobs.stopTask). */
  stoppable: boolean;
}

/** The harness's own background agents running under a job. */
type Agent = Pick<Job, "id" | "title" | "status" | "origin" | "createdAt">;

/**
 * What a job waits on in the background: its running tasks and the agents its harness runs in the background,
 * longest waiting first. Empty unless the job's turn is over (`idle`): a running turn has its own heartbeat, and a
 * job that needs a person says that first.
 */
export function backgroundWait(
  job: Pick<Job, "status">,
  tasks: readonly JobTask[],
  agents: readonly Agent[] = [],
  opts: { canStopTasks?: boolean } = {},
): BackgroundItem[] {
  if (job.status !== "idle") return [];
  const items: BackgroundItem[] = [];
  for (const t of tasks) {
    if (t.status !== "running") continue;
    items.push({
      id: t.taskId,
      kind: t.kind,
      title: t.title,
      command: t.command,
      since: t.startedAt,
      dueAt: t.dueAt,
      callId: t.callId,
      // Waiting for usage is TurnPanel's own wait, so it can be stopped; a harness's wake-up can't.
      stoppable: opts.canStopTasks === true && (t.kind !== "wakeup" || t.taskId === USAGE_WAIT_TASK),
    });
  }
  for (const a of agents) {
    if (a.origin?.kind !== "harness_subagent" || (a.status !== "running" && a.status !== "starting"))
      continue;
    items.push({
      id: a.id,
      kind: "agent",
      title: a.title,
      since: a.createdAt,
      callId: a.origin.callId,
      jobId: a.id,
      stoppable: false,
    });
  }
  return items.sort((x, y) => x.since.localeCompare(y.since));
}

const NOUN: Record<BackgroundItem["kind"], [string, string]> = {
  shell: ["command", "commands"],
  monitor: ["monitor", "monitors"],
  agent: ["sub-agent", "sub-agents"],
  wakeup: ["wake-up", "wake-ups"],
  other: ["background task", "background tasks"],
};

/** "Waiting for npm test", "Waiting for sub-agent Explore the code", "Waiting for 3 background tasks". */
export function waitLabel(items: readonly BackgroundItem[]): string {
  const [only] = items;
  if (!only) return "";
  if (items.length > 1) {
    const kinds = new Set(items.map((i) => i.kind));
    const [kind] = kinds;
    const noun = kinds.size === 1 && kind ? NOUN[kind][1] : "background tasks";
    return `Waiting for ${items.length} ${noun}`;
  }
  if (only.id === USAGE_WAIT_TASK) return "Waiting for usage";
  if (only.kind === "wakeup") return "Waiting for a scheduled wake-up";
  if (only.kind === "agent") return `Waiting for sub-agent ${only.title}`;
  return `Waiting for ${only.title}`;
}

/** What one item is, in a word, for the list and screen readers. */
export function itemKindWord(item: Pick<BackgroundItem, "kind">): string {
  const word = NOUN[item.kind][0];
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** A wait counts as long, and says for how long, after this. */
export const LONG_WAIT_MS = 30_000;

/** "45s", "4 min", "1 h 5 min": how long, said plainly. */
export function formatWait(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** How long the job has waited, once that is long; null before. */
export function waitedFor(items: readonly BackgroundItem[], now: number): string | null {
  const [first] = items;
  if (!first) return null;
  const ms = now - Date.parse(first.since);
  return Number.isFinite(ms) && ms >= LONG_WAIT_MS ? formatWait(ms) : null;
}

/** "in 4 min", "now": when a wake-up is due. */
export function dueIn(dueAt: string, now: number): string {
  const ms = Date.parse(dueAt) - now;
  if (!Number.isFinite(ms) || ms <= 1000) return "due now";
  return `in ${formatWait(ms)}`;
}
