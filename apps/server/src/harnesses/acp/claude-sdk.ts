import { type JobEventDraft, providerFailureMessage } from "@turnpanel/api";
import { parseResetTime } from "../claude-code/reset-time.js";
import { isObject, type Json, list, num, obj, str } from "../streams.js";

/**
 * The raw SDK messages `claude-agent-acp` is asked to pass on as `_claude/sdkMessage` (its `emitRawSDKMessages`
 * filter on `session/new`). It gives background tasks, the predicted next prompt and the end of a turn Claude Code
 * starts by itself only to JetBrains' own client, whose extensions also change how sub-agents are reported, so
 * TurnPanel reads them from Claude Code's own messages instead (harnesses.md section 2).
 */
export const CLAUDE_SDK_MESSAGES: Json[] = [
  { type: "system", subtype: "task_started" },
  { type: "system", subtype: "task_updated" },
  { type: "system", subtype: "task_notification" },
  { type: "system", subtype: "background_tasks_changed" },
  { type: "prompt_suggestion" },
  { type: "rate_limit_event" },
  { type: "system", subtype: "api_retry" },
  { type: "result" },
];

/** Claude Code's task types for its own agents: sub-agents, which ACP reports as child sessions, not tasks. */
const AGENT_TASK_TYPES = new Set(["local_agent", "remote_agent", "in_process_teammate"]);

/** A wake-up counts as what woke Claude Code when it starts a turn this long before it was due, or later. */
const WAKEUP_EARLY_MS = 5_000;

type TaskData = Extract<JobEventDraft, { kind: "task.updated" }>["data"];

interface Task {
  data: TaskData;
  background: boolean;
  sent?: string;
}

function outcomeOf(status: string | undefined): "done" | "failed" | "stopped" | undefined {
  if (status === "completed") return "done";
  if (status === "failed") return "failed";
  if (status === "killed" || status === "stopped") return "stopped";
  return undefined;
}

/**
 * Background work Claude Code runs through `claude-agent-acp` (a Bash call with `run_in_background`, a Monitor, a
 * ScheduleWakeup), from Claude Code's own task messages: a task is reported once it is in the background,
 * ends with its own status, and is `stopped` when it leaves Claude Code's list with no ending of its own.
 */
export class ClaudeTasks {
  private readonly tasks = new Map<string, Task>();
  /** The file each background command writes its output to, which the processes that hold it open are. */
  private readonly outputs = new Map<string, string>();

  constructor(
    /** The command of a call the session knows, for a shell task's `command`. */
    private readonly commandOf: (callId: string) => string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /** A `system` message about tasks, as task events. */
  system(m: Json): JobEventDraft[] {
    const out: JobEventDraft[] = [];
    const subtype = str(m, "subtype");
    const taskId = str(m, "task_id");
    const file = str(m, "output_file");
    if (taskId && file) this.outputs.set(taskId, file);
    if (subtype === "task_started" && taskId) {
      if (AGENT_TASK_TYPES.has(str(m, "task_type") ?? "") || m.ambient === true || m.skip_transcript === true)
        return out;
      const task = this.upsert(taskId, str(m, "task_type"), str(m, "description"));
      if (m.is_backgrounded === true) task.background = true;
      const callId = str(m, "tool_use_id");
      if (callId) {
        task.data.callId = callId;
        const command = this.commandOf(callId);
        if (command) task.data.command = command;
      }
      this.emit(task, out);
    } else if (subtype === "task_updated" && taskId) {
      const task = this.tasks.get(taskId);
      if (!task) return out;
      const patch = obj(m, "patch");
      if (patch?.is_backgrounded === true) task.background = true;
      const description = str(patch, "description");
      if (description) task.data.title = description;
      const error = str(patch, "error");
      if (error) task.data.summary = error;
      const status = outcomeOf(str(patch, "status"));
      if (status) task.data.status = status;
      this.emit(task, out);
    } else if (subtype === "task_notification" && taskId) {
      const task = this.tasks.get(taskId);
      if (!task) return out;
      const summary = str(m, "summary");
      if (summary && summary !== task.data.title) task.data.summary = summary;
      const code = summary ? /exit code (-?\d+)/i.exec(summary) : null;
      if (code) task.data.exitCode = Number(code[1]);
      task.data.status = outcomeOf(str(m, "status")) ?? "done";
      this.emit(task, out);
    } else if (subtype === "background_tasks_changed") {
      const live = new Set<string>();
      for (const entry of list(m, "tasks").filter(isObject)) {
        const id = str(entry, "task_id");
        const type = str(entry, "task_type");
        if (!id || entry.ambient === true || AGENT_TASK_TYPES.has(type ?? "")) continue;
        live.add(id);
        const task = this.upsert(id, type, str(entry, "description"));
        task.background = true;
        this.emit(task, out);
      }
      for (const task of this.tasks.values()) {
        if (live.has(task.data.taskId) || !task.background || task.data.status !== "running") continue;
        if (task.data.kind === "wakeup") continue;
        task.data.status = "stopped";
        this.emit(task, out);
      }
    }
    return out;
  }

  /**
   * Claude Code scheduled a wake-up (a ScheduleWakeup call that succeeded): until it is due the job waits on it. A new
   * one replaces the one before; `stop` ends the loop and any wake-up still waiting.
   */
  wakeup(callId: string, input: Json | undefined): JobEventDraft[] {
    const out: JobEventDraft[] = [];
    for (const task of this.tasks.values()) {
      if (task.data.kind !== "wakeup" || task.data.status !== "running") continue;
      task.data.status = "stopped";
      this.emit(task, out);
    }
    const delay = num(input, "delaySeconds");
    if (input?.stop === true || delay === undefined) return out;
    const reason = str(input, "reason");
    const task: Task = {
      data: {
        taskId: `wakeup:${callId}`,
        kind: "wakeup",
        title: reason ? `Wake-up: ${reason}` : "Scheduled wake-up",
        callId,
        dueAt: new Date(this.now() + Math.max(0, delay) * 1000).toISOString(),
        status: "running",
      },
      background: true,
    };
    this.tasks.set(task.data.taskId, task);
    this.emit(task, out);
    return out;
  }

  /**
   * A Bash call's result that says it went to the background, and where its output goes ("Command running in
   * background with ID: <id>. Output is being written to: <file>.").
   */
  backgrounded(text: string): void {
    const m = /background with ID: ([\w-]+)\. Output is being written to: (\S+?\.output)\b/.exec(text);
    if (m?.[1] && m[2]) this.outputs.set(m[1], m[2]);
  }

  /** Where a running background command writes, to stop it by; undefined for anything else. */
  stoppable(taskId: string): string | undefined {
    const task = this.tasks.get(taskId);
    if (task?.data.status !== "running" || task.data.kind === "wakeup") return undefined;
    return this.outputs.get(taskId);
  }

  /** Claude Code started a turn by itself: a wake-up that was due is what woke it. */
  woke(): JobEventDraft[] {
    const out: JobEventDraft[] = [];
    for (const task of this.tasks.values()) {
      if (task.data.kind !== "wakeup" || task.data.status !== "running") continue;
      if (task.data.dueAt && Date.parse(task.data.dueAt) - WAKEUP_EARLY_MS > this.now()) continue;
      task.data.status = "done";
      this.emit(task, out);
    }
    return out;
  }

  private upsert(taskId: string, type: string | undefined, title: string | undefined): Task {
    let task = this.tasks.get(taskId);
    if (!task) {
      task = {
        data: {
          taskId,
          kind: type === "local_bash" ? "shell" : type === "monitor" ? "monitor" : "other",
          title: title ?? taskId,
          status: "running",
        },
        background: false,
      };
      this.tasks.set(taskId, task);
    } else if (title) {
      task.data.title = title;
    }
    return task;
  }

  private emit(task: Task, out: JobEventDraft[]): void {
    if (!task.background) return;
    const data = { ...task.data };
    const key = JSON.stringify(data);
    if (key === task.sent) return;
    task.sent = key;
    out.push({ kind: "task.updated", data });
  }
}

/**
 * Stops the background command that writes to the file in "$1": the process group of each process that holds it open
 * (Claude Code starts a background command as a group of its own), or the process alone when its group is Claude
 * Code's. Run as the job's user, so it can only stop the job's own processes. Exits 1 when nothing held the file.
 * claude-agent-acp has no request for it outside JetBrains' client, and Claude Code says the task was killed.
 */
export const STOP_TASK_SCRIPT = `f=$1 found=
for d in /proc/[0-9]*; do
  for fd in "$d"/fd/*; do
    [ "$(readlink "$fd" 2>/dev/null)" = "$f" ] || continue
    pid=\${d#/proc/}
    pgid=$(cut -d' ' -f5 "$d/stat" 2>/dev/null)
    if [ -n "$pgid" ] && [ "$pgid" != "$$" ] && ! tr '\\0' ' ' < "/proc/$pgid/cmdline" 2>/dev/null | grep -q claude; then
      kill -TERM -- "-$pgid" 2>/dev/null && found=1
    else
      kill -TERM "$pid" 2>/dev/null && found=1
    fi
    break
  done
done
if [ -z "$found" ] && command -v lsof >/dev/null 2>&1; then
  for pid in $(lsof -t -- "$f" 2>/dev/null); do kill -TERM "$pid" 2>/dev/null && found=1; done
fi
[ -n "$found" ]
`;

/**
 * Claude Code versions that don't mark the failed reply with `error: "rate_limit"` still end the turn with these
 * words; only a turn that failed without any other kind of error is read for them.
 */
const USAGE_LIMIT_WORDS =
  /usage limit reached|you've hit your (?:(?:usage|session) )?limit|out of extra usage/i;

/** Why a turn failed, in words a person can act on (job-events.md §2 `JobError`). */
export function classifyFailure(
  apiError: string | undefined,
  result: Json,
  /** When the usage limit a `rate_limit_event` reported resets, if it did. */
  limitResetsAt?: string,
  now = Date.now(),
): { code: string; message: string; retryable: boolean; resetsAt?: string } {
  const text = str(result, "result") ?? "";
  const status = num(result, "api_error_status");
  const kind = apiError ?? "";
  if (kind === "authentication_failed" || /not logged in|please run \/login/i.test(text)) {
    return {
      code: "auth_required",
      message:
        "Claude Code isn't signed in for you in this space. Sign in from the Tools page, then send your message again.",
      retryable: false,
    };
  }
  // Claude Code's own words for a plan's usage limit end with when it resets: "...usage limit reached|1793584800".
  const epoch = /\|(\d{10})\s*$/.exec(text)?.[1];
  const resetsAt =
    limitResetsAt ?? (epoch ? new Date(Number(epoch) * 1000).toISOString() : parseResetTime(text, now));
  const reset = resetsAt ? { resetsAt } : {};
  if (kind === "billing_error") {
    return {
      code: "billing_error",
      message: `Claude Code reports a billing problem: ${text}`,
      retryable: false,
      ...reset,
    };
  }
  if (kind === "rate_limit" || status === 429 || (!kind && USAGE_LIMIT_WORDS.test(text))) {
    return {
      code: "rate_limited",
      message:
        `Claude Code is rate limited. Try again in a few minutes. ${text.replace(/\|\d{10}\s*$/, "")}`.trim(),
      retryable: true,
      ...reset,
    };
  }
  if (kind === "invalid_request" || status === 400) {
    return {
      code: "invalid_request",
      message: `Claude Code rejected the request: ${text}`,
      retryable: false,
    };
  }
  if (kind === "server_error" || (status !== undefined && status >= 500)) {
    return {
      code: "provider_error",
      message: providerFailureMessage("Service unavailable"),
      retryable: true,
    };
  }
  const subtype = str(result, "subtype");
  if (subtype === "error_max_turns") {
    return {
      code: "max_turns",
      message: "Claude Code stopped at its turn limit. Send a message to continue.",
      retryable: false,
    };
  }
  if (subtype === "error_max_budget_usd") {
    return { code: "max_budget", message: "Claude Code stopped at its spending limit.", retryable: false };
  }
  const errors = list(result, "errors").filter((e): e is string => typeof e === "string");
  return {
    code: "harness_error",
    message: errors.join("; ") || text || "Claude Code ended the turn with an error.",
    retryable: true,
  };
}

/**
 * When a usage limit Claude Code says was hit resets: the one it names, else the latest of the windows it says are
 * out (all of them must reset before a turn goes through). Its times are epoch seconds.
 */
export function rejectedResetsAt(info: Json | undefined): string | undefined {
  const at = (v: unknown) => (typeof v === "number" && v > 0 ? new Date(v * 1000).toISOString() : undefined);
  const named = at(info?.resetsAt);
  if (named) return named;
  const windows = obj(info, "unifiedWindows");
  const times = Object.values(windows ?? {})
    .filter((w): w is Json => isObject(w) && w.status === "rejected")
    .map((w) => at(w.resetsAt))
    .filter((t): t is string => Boolean(t))
    .sort();
  return times.at(-1);
}
