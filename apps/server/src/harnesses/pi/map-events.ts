import { type ApprovalOption, type IdKind, type JobEventDraft, newId } from "@turnpanel/api";
import type { PiRecord } from "./rpc.js";

/** At most this much of a tool's output goes into `tool.output` events (job-events.md §2). */
export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;

type Json = Record<string, unknown>;
type ToolCategory = Extract<JobEventDraft, { kind: "tool.started" }>["data"]["category"];

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (o: Json | undefined, key: string): string | undefined => {
  const v = o?.[key];
  return typeof v === "string" ? v : undefined;
};
const obj = (o: Json | undefined, key: string): Json | undefined => {
  const v = o?.[key];
  return isObject(v) ? v : undefined;
};
const list = (o: Json | undefined, key: string): unknown[] => {
  const v = o?.[key];
  return Array.isArray(v) ? v : [];
};
const num = (o: Json | undefined, key: string): number | undefined => {
  const v = o?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
};

/** The tool's category from its name (job-events.md §2). */
export function categoryOf(toolName: string): ToolCategory {
  if (toolName === "bash" || toolName === "powershell") return "execute";
  if (toolName === "read") return "read";
  if (toolName === "edit" || toolName === "write") return "edit";
  if (toolName === "grep" || toolName === "find" || toolName === "ls") return "search";
  if (toolName.startsWith("tools_")) return "turnpanel";
  if (toolName.startsWith("browser_")) return "browser";
  return "other";
}

function titleOf(toolName: string, args: Json | undefined): string {
  const path = str(args, "path") ?? str(args, "file_path");
  switch (toolName) {
    case "bash":
    case "powershell":
      return (str(args, "command") ?? "Run a command").split("\n")[0]?.slice(0, 120) ?? "Run a command";
    case "read":
      return `Read ${path ?? "a file"}`;
    case "edit":
      return `Edit ${path ?? "a file"}`;
    case "write":
      return `Write ${path ?? "a file"}`;
    case "grep":
    case "find":
    case "ls":
      return `${toolName} ${str(args, "pattern") ?? path ?? ""}`.trim();
    default:
      if (toolName === "browser_open") return `Open ${str(args, "url") ?? "a page"}`.slice(0, 120);
      if (toolName.startsWith("tools_")) {
        const target = str(args, "name");
        return `TurnPanel ${toolName.slice(6)}${target ? `: ${target}` : ""}`;
      }
      return toolName;
  }
}

/** Joins the text parts of a pi content array. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isObject(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("");
}

/** The longest prefix of `text` that fits in `budget` bytes without splitting a character. */
function takeBytes(text: string, budget: number): string {
  if (budget <= 0) return "";
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= budget) return text;
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, budget)).replace(/�+$/, "");
}

export const ALLOW_ONCE: ApprovalOption = { id: "allow_once", label: "Allow once", kind: "allow_once" };
export const REJECT_ONCE: ApprovalOption = { id: "reject_once", label: "Reject", kind: "reject_once" };

/** What the adapter needs to answer an approval it announced. */
export interface PiApproval {
  approvalId: string;
  /** The id of pi's extension UI request. */
  piRequestId: string;
  callId: string | undefined;
  /** pi's option strings for allow and reject. */
  allow: string;
  reject: string;
}

/**
 * A dialog another pi extension opened (`select`, `confirm`, `input` or `editor`), asked as a question: pi waits for
 * its answer as it does for an approval.
 */
export interface PiDialog {
  questionId: string;
  piRequestId: string;
  method: "select" | "confirm" | "input" | "editor";
}

/** The two choices a `confirm` dialog is asked with. */
export const CONFIRM_CHOICES = ["Yes", "No"] as const;

export interface MapResult {
  drafts: JobEventDraft[];
  /** Records to send back to pi at once (dialogs this adapter doesn't own are cancelled so pi never hangs). */
  replies: Record<string, unknown>[];
}

interface ToolState {
  /** Characters of the tool's cumulative text already seen. */
  seen: number;
  /** Bytes of text emitted in `tool.output`. */
  emitted: number;
  truncated: boolean;
  totalBytes: number;
  args: Json | undefined;
}

/** Events that carry nothing a job event needs: lifecycle bookends and parts of messages that `message_end` repeats. */
const QUIET = new Set([
  "agent_start",
  "agent_end",
  "turn_start",
  "turn_end",
  "message_start",
  "queue_update",
  "entry_appended",
  "thinking_level_changed",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  // Output of a command a person runs in pi's own terminal (`!cmd`); TurnPanel never sends one.
  "bash_execution_update",
]);
/** Stream bookends inside one assistant message: `message_end` carries the finished message. */
const QUIET_UPDATES = new Set([
  "start",
  "done",
  "error",
  "text_start",
  "text_end",
  "thinking_start",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
]);
/** Fire-and-forget UI methods from extensions that need no answer and mean nothing to a job. */
const QUIET_UI = new Set(["setStatus", "setWidget", "setTitle", "set_editor_text"]);

export interface MapperOptions {
  newId?: (kind: IdKind) => string;
}

/**
 * Maps pi's stream to job event drafts (docs/spikes/pi.md §6, job-events.md §3).
 * It is a state machine because pi's events lean on each other: output is
 * cumulative, an assistant message has no id of its own, and a turn ends at
 * `agent_settled` only if no error is left standing.
 */
export class PiEventMapper {
  private readonly mkId: (kind: IdKind) => string;
  private turnId: string | undefined;
  private assistantId: string | undefined;
  /** Content positions of the current message whose reasoning `thinking_end` already recorded. */
  private readonly thoughts = new Set<number>();
  private lastStop: string | undefined;
  private lastError: string | undefined;
  private readonly tools = new Map<string, ToolState>();
  private readonly rejected = new Set<string>();
  private readonly approvals = new Map<string, PiApproval>();
  private readonly dialogs = new Map<string, PiDialog>();

  constructor(options: MapperOptions = {}) {
    this.mkId = options.newId ?? newId;
  }

  get turnActive(): boolean {
    return this.turnId !== undefined;
  }

  beginTurn(turnId: string): void {
    this.turnId = turnId;
    this.lastStop = undefined;
    this.lastError = undefined;
  }

  /** The turn ended without pi saying so (a command failed to start it). */
  abandonTurn(): void {
    this.turnId = undefined;
  }

  /** A person rejected this call, so its end reads `cancelled` rather than `error`. */
  markRejected(callId: string): void {
    this.rejected.add(callId);
  }

  peekApproval(approvalId: string): PiApproval | undefined {
    return this.approvals.get(approvalId);
  }

  takeApproval(approvalId: string): PiApproval | undefined {
    const approval = this.approvals.get(approvalId);
    this.approvals.delete(approvalId);
    return approval;
  }

  pendingApprovals(): PiApproval[] {
    return [...this.approvals.values()];
  }

  takeDialog(questionId: string): PiDialog | undefined {
    const dialog = this.dialogs.get(questionId);
    this.dialogs.delete(questionId);
    return dialog;
  }

  pendingDialogs(): PiDialog[] {
    return [...this.dialogs.values()];
  }

  map(record: PiRecord): MapResult {
    const drafts: JobEventDraft[] = [];
    const replies: Record<string, unknown>[] = [];
    const turnId = this.turnId;
    this.mapInto(record as Json, drafts, replies);
    if (turnId) {
      for (const d of drafts) if (!d.turnId) d.turnId = turnId;
    }
    return { drafts, replies };
  }

  private mapInto(e: Json, out: JobEventDraft[], replies: Json[]): void {
    const type = str(e, "type") ?? "unknown";
    if (QUIET.has(type)) return;
    switch (type) {
      case "response":
        // A response nobody waited for: pi's "parse" error for a line it couldn't read.
        if (e.success === false) {
          out.push(
            notice("warning", "pi_error", `Pi refused a command: ${str(e, "error") ?? "unknown error"}`),
          );
        }
        return;
      case "message_end":
        this.messageEnd(obj(e, "message"), out);
        return;
      case "message_update":
        this.messageUpdate(obj(e, "assistantMessageEvent"), out);
        return;
      case "tool_execution_start":
        this.toolStart(e, out);
        return;
      case "tool_execution_update":
        this.toolUpdate(e, out);
        return;
      case "tool_execution_end":
        this.toolEnd(e, out);
        return;
      case "compaction_end": {
        const error = str(e, "errorMessage");
        if (e.aborted === true || error) {
          out.push(
            notice("warning", "compaction_failed", `Compaction did not finish${error ? `: ${error}` : "."}`),
          );
        } else {
          out.push(
            notice(
              "info",
              "compacted",
              `The conversation was compacted${str(e, "reason") ? ` (${str(e, "reason")})` : ""}.`,
            ),
          );
        }
        return;
      }
      case "compaction_start":
        return;
      case "auto_retry_start":
        out.push(
          notice(
            "warning",
            "retrying",
            `The model request failed, so Pi is trying again (attempt ${num(e, "attempt") ?? "?"} of ${num(e, "maxAttempts") ?? "?"}).`,
          ),
        );
        return;
      case "auto_retry_end":
        return;
      case "agent_settled":
        this.settled(e, out);
        return;
      case "session_info_changed": {
        const name = str(e, "name");
        if (name) out.push({ kind: "job.title", data: { title: name } });
        return;
      }
      case "extension_error":
        out.push(
          notice(
            "warning",
            "extension_error",
            `The TurnPanel extension for Pi failed in ${str(e, "event") ?? "an event"}: ${str(e, "error") ?? "unknown error"}`,
          ),
        );
        return;
      case "extension_ui_request":
        this.uiRequest(e, out, replies);
        return;
      default:
        out.push(
          notice(
            "info",
            "unmapped_event",
            `Pi sent an event this version of TurnPanel doesn't show: ${type}`,
          ),
        );
    }
  }

  private messageUpdate(update: Json | undefined, out: JobEventDraft[]): void {
    const kind = str(update, "type");
    if (kind === "text_delta" || kind === "thinking_delta") {
      const text = str(update, "delta");
      if (!text) return;
      const messageId = this.currentAssistant();
      out.push(
        kind === "text_delta"
          ? { kind: "message.delta", data: { messageId, text } }
          : { kind: "thinking.delta", data: { messageId, text } },
      );
      return;
    }
    if (kind === "thinking_end") {
      this.thinkingEnd(update, out);
      return;
    }
    if (kind && QUIET_UPDATES.has(kind)) return;
    out.push(
      notice(
        "info",
        "unmapped_event",
        `Pi sent an event this version of TurnPanel doesn't show: message_update ${kind ?? "unknown"}`,
      ),
    );
  }

  /**
   * A reasoning block is finished: recorded now, so it reads as done while the reply streams on, and left out
   * when `message_end` repeats the message.
   */
  private thinkingEnd(update: Json | undefined, out: JobEventDraft[]): void {
    const index = num(update, "contentIndex");
    const part = index === undefined ? undefined : list(obj(update, "partial"), "content")[index];
    const hidden = isObject(part) && part.redacted === true;
    const text =
      str(update, "content") ?? (isObject(part) && typeof part.thinking === "string" ? part.thinking : "");
    if (index !== undefined) this.thoughts.add(index);
    if (!text && !hidden) return;
    out.push({
      kind: "thinking",
      data: { messageId: this.currentAssistant(), text, ...(hidden ? { hidden: true } : {}) },
    });
  }

  /** One id per assistant message: pi has none, and its message_end closes the message. */
  private currentAssistant(): string {
    this.assistantId ??= this.mkId("message");
    return this.assistantId;
  }

  private messageEnd(message: Json | undefined, out: JobEventDraft[]): void {
    const role = str(message, "role");
    // The system message holds the whole prompt and the tool list: never forwarded.
    // User messages are our own prompts and steers, which the job service already recorded.
    // Tool results are reported by tool_execution_end.
    if (role === "system" || role === "user" || role === "toolResult") return;
    if (role !== "assistant") {
      out.push(
        notice(
          "info",
          "unmapped_event",
          `Pi sent an event this version of TurnPanel doesn't show: message ${role ?? "unknown"}`,
        ),
      );
      return;
    }
    const messageId = this.currentAssistant();
    this.assistantId = undefined;
    const recorded = new Set(this.thoughts);
    this.thoughts.clear();
    const parts = list(message, "content");
    const content = parts.filter(isObject);
    for (const [index, part] of parts.entries()) {
      if (!isObject(part) || recorded.has(index)) continue;
      if (part.type === "thinking") {
        const text = typeof part.thinking === "string" ? part.thinking : "";
        if (text || part.redacted === true) {
          out.push({
            kind: "thinking",
            data: { messageId, text, ...(part.redacted === true ? { hidden: true } : {}) },
          });
        }
      }
    }
    const text = content
      .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join("");
    if (text)
      out.push({
        kind: "message.assistant",
        data: {
          messageId,
          text,
          phase:
            content.some((part) => part.type === "toolCall") || message?.stopReason === "toolUse"
              ? "commentary"
              : "final",
        },
      });

    const usage = obj(message, "usage");
    if (usage) {
      const inputTokens = num(usage, "input");
      const outputTokens = num(usage, "output");
      const cachedInputTokens = num(usage, "cacheRead");
      // pi estimates cost from a price catalogue; TurnPanel only records reported cost (job-events.md §6).
      out.push({
        kind: "usage",
        data: {
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
          ...(num(usage, "cacheWrite1h") !== undefined
            ? {
                cacheWrite1hTokens: num(usage, "cacheWrite1h"),
                cacheWrite5mTokens: Math.max(
                  0,
                  (num(usage, "cacheWrite") ?? 0) - (num(usage, "cacheWrite1h") ?? 0),
                ),
              }
            : num(usage, "cacheWrite") !== undefined
              ? { cacheWriteTokens: num(usage, "cacheWrite") }
              : {}),
          ...(num(usage, "reasoning") !== undefined ? { reasoningTokens: num(usage, "reasoning") } : {}),
          ...(str(message, "model") ? { model: str(message, "model") } : {}),
          source: "harness",
        },
      });
    }
    this.lastStop = str(message, "stopReason");
    this.lastError =
      this.lastStop === "error" ? (str(message, "errorMessage") ?? "The model request failed.") : undefined;
  }

  private toolStart(e: Json, out: JobEventDraft[]): void {
    const callId = str(e, "toolCallId") ?? this.mkId("message");
    const name = str(e, "toolName") ?? "tool";
    const args = obj(e, "args");
    this.tools.set(callId, { seen: 0, emitted: 0, truncated: false, totalBytes: 0, args });
    const path = str(args, "path") ?? str(args, "file_path");
    const line = num(args, "line") ?? num(args, "offset");
    out.push({
      kind: "tool.started",
      data: {
        callId,
        name,
        title: titleOf(name, args),
        category: categoryOf(name),
        input: args ?? {},
        ...(path ? { locations: [{ path, ...(line !== undefined ? { line: Math.trunc(line) } : {}) }] } : {}),
      },
    });
  }

  /** Output text that is new since the last look, within the per-call budget. */
  private newOutput(state: ToolState, text: string): string {
    if (text.length <= state.seen) return "";
    const fresh = text.slice(state.seen);
    state.seen = text.length;
    state.totalBytes += new TextEncoder().encode(fresh).length;
    const room = MAX_TOOL_OUTPUT_BYTES - state.emitted;
    const kept = takeBytes(fresh, room);
    if (kept.length < fresh.length) state.truncated = true;
    state.emitted += new TextEncoder().encode(kept).length;
    return kept;
  }

  private toolUpdate(e: Json, out: JobEventDraft[]): void {
    const callId = str(e, "toolCallId");
    const state = callId ? this.tools.get(callId) : undefined;
    if (!callId || !state) return;
    // bash sends its whole output so far each time: only the new end is an event.
    const text = this.newOutput(state, textOf(obj(e, "partialResult")?.content));
    if (text) out.push({ kind: "tool.output", data: { callId, text } });
  }

  private toolEnd(e: Json, out: JobEventDraft[]): void {
    const callId = str(e, "toolCallId");
    if (!callId) return;
    const state = this.tools.get(callId) ?? {
      seen: 0,
      emitted: 0,
      truncated: false,
      totalBytes: 0,
      args: undefined,
    };
    this.tools.delete(callId);
    const result = obj(e, "result");
    const text = textOf(result?.content);
    const rest = this.newOutput(state, text);
    if (rest) out.push({ kind: "tool.output", data: { callId, text: rest } });

    const rejected = this.rejected.delete(callId);
    const isError = e.isError === true;
    const status = rejected ? "cancelled" : isError ? "error" : "ok";
    let summary: string | undefined;
    if (state.truncated) {
      summary = `Output cut to the first ${MAX_TOOL_OUTPUT_BYTES / 1024} KB of ${Math.ceil(state.totalBytes / 1024)} KB.`;
    } else if (status !== "ok") {
      summary = (text.split("\n")[0] ?? "").slice(0, 200) || undefined;
    }
    const toolName = str(e, "toolName");
    const diffText = str(obj(result, "details"), "diff");
    const path = str(state.args, "path") ?? str(state.args, "file_path");
    out.push({
      kind: "tool.ended",
      data: {
        callId,
        status,
        ...(summary ? { summary } : {}),
        ...(toolName === "edit" && diffText && path && status === "ok"
          ? { diff: [{ path, unified: diffText }] }
          : {}),
      },
    });
  }

  private settled(e: Json, out: JobEventDraft[]): void {
    if (!this.turnId) return;
    this.assistantId = undefined;
    this.thoughts.clear();
    const aborted = e.aborted === true;
    const failed = !aborted && this.lastStop === "error";
    const message =
      this.lastError && /api[ _-]?key|\/login\b|node_modules/i.test(this.lastError)
        ? "Check the model provider and its key in Settings, Models."
        : this.lastError;
    this.turnId = undefined;
    out.push({
      kind: "turn.ended",
      data: aborted
        ? { outcome: "stopped" }
        : failed
          ? {
              outcome: "failed",
              error: {
                code: "provider_error",
                message: message ?? "The model request failed.",
                retryable: true,
              },
            }
          : { outcome: "done" },
    });
  }

  private uiRequest(e: Json, out: JobEventDraft[], replies: Json[]): void {
    const method = str(e, "method");
    const piRequestId = str(e, "id");
    if (method === "notify") {
      out.push(
        notice(
          str(e, "notifyType") === "info" || !str(e, "notifyType") ? "info" : "warning",
          "extension_notice",
          str(e, "message") ?? "",
        ),
      );
      return;
    }
    if (!method || QUIET_UI.has(method)) return;
    if (!piRequestId) return;
    const approval = method === "select" ? this.parseApproval(e, piRequestId) : undefined;
    if (
      !approval &&
      (method === "select" || method === "confirm" || method === "input" || method === "editor")
    ) {
      const asked = this.dialogQuestion(e, piRequestId, method);
      if (asked) {
        out.push(asked);
        return;
      }
    }
    if (!approval) {
      // Not ours (or not understood): answering "cancelled" is safe because our extension treats it as a rejection.
      replies.push({ type: "extension_ui_response", id: piRequestId, cancelled: true });
      out.push(
        notice(
          "warning",
          "unsupported_request",
          `Pi asked for input (${method}) that TurnPanel can't show, so it was cancelled.`,
        ),
      );
      return;
    }
    this.approvals.set(approval.approval.approvalId, approval.approval);
    out.push({
      kind: "approval.requested",
      data: {
        approvalId: approval.approval.approvalId,
        ...(approval.approval.callId ? { callId: approval.approval.callId } : {}),
        title: approval.title,
        detail: approval.detail,
        ...approval.view,
        // pi keeps no "allow always" store and TurnPanel keeps no second one (harnesses.md §4).
        options: [ALLOW_ONCE, REJECT_ONCE],
      },
    });
  }

  /** Another extension's dialog as a question; undefined when it says nothing to ask (no title). */
  private dialogQuestion(
    e: Json,
    piRequestId: string,
    method: PiDialog["method"],
  ): JobEventDraft | undefined {
    const title = str(e, "title")?.trim();
    if (!title) return undefined;
    const choices =
      method === "select"
        ? list(e, "options").filter((o): o is string => typeof o === "string" && o.length > 0)
        : method === "confirm"
          ? [...CONFIRM_CHOICES]
          : [];
    if (method === "select" && choices.length === 0) return undefined;
    const message = method === "confirm" ? str(e, "message")?.trim() : undefined;
    const questionId = this.mkId("request");
    this.dialogs.set(questionId, { questionId, piRequestId, method });
    return {
      kind: "question.asked",
      data: {
        questionId,
        text: message ? `${title}\n\n${message}` : title,
        ...(choices.length ? { choices } : {}),
        allowFreeText: method === "input" || method === "editor",
      },
    };
  }

  private parseApproval(
    e: Json,
    piRequestId: string,
  ): { approval: PiApproval; title: string; detail: string; view: PiApprovalView } | undefined {
    let body: unknown;
    try {
      body = JSON.parse(str(e, "title") ?? "");
    } catch {
      return undefined;
    }
    if (!isObject(body) || typeof body.title !== "string") return undefined;
    const options = list(e, "options").filter((o): o is string => typeof o === "string");
    const allow = options.find((o) => /^allow/i.test(o));
    const reject = options.find((o) => o !== allow);
    if (!allow || !reject) return undefined;
    const command = typeof body.command === "string" ? body.command : "";
    const cwd = typeof body.cwd === "string" ? body.cwd : "";
    const tool = typeof body.tool === "string" ? body.tool : undefined;
    const path = tool && tool !== "bash" ? command.slice(tool.length).trim() : "";
    // The command, folder and path are shown apart; the detail is only what is said beyond them.
    const detail = typeof body.detail === "string" && body.detail !== command ? body.detail : "";
    const view: PiApprovalView =
      tool === "bash"
        ? { action: "command", ...(command ? { command } : {}), ...(cwd ? { cwd } : {}) }
        : tool === "write" || tool === "edit"
          ? { action: tool, ...(path ? { path } : {}) }
          : command
            ? { ...(command ? { command } : {}), ...(cwd ? { cwd } : {}) }
            : {};
    return {
      view,
      approval: {
        approvalId: this.mkId("request"),
        piRequestId,
        callId: typeof body.callId === "string" ? body.callId : undefined,
        allow,
        reject,
      },
      title: body.title,
      detail,
    };
  }
}

/** The parts of a pi approval shown apart from its detail. */
type PiApprovalView = Pick<
  Extract<JobEventDraft, { kind: "approval.requested" }>["data"],
  "action" | "command" | "cwd" | "path"
>;

function notice(level: "info" | "warning", code: string, text: string): JobEventDraft {
  return { kind: "notice", data: { level, code, text } };
}
