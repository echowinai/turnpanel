import {
  type ApprovalAction,
  type ApprovalOption,
  capMcpResult,
  type IdKind,
  type JobEventDraft,
  newId,
  richMcpResult,
} from "@turnpanel/api";
import { isObject, type Json, list, MAX_TOOL_OUTPUT_BYTES, num, obj, str, takeBytes } from "../streams.js";

type ToolCategory = Extract<JobEventDraft, { kind: "tool.started" }>["data"]["category"];

/** The name TurnPanel's MCP server is given in every harness, so its tools are recognised as TurnPanel's. */
export const MCP_SERVER_NAME = "turnpanel";

interface Call {
  title: string;
  kind: string | undefined;
  name: string | undefined;
  rawInput: unknown;
  locations: { path: string; line?: number }[];
  status: string | undefined;
  /**
   * `tool.started` has been emitted. A call announced as pending waits: agents announce it with a bare
   * title and a partial or empty input, and send the real ones when it starts running or asks permission.
   */
  started: boolean;
  /** The text of the call's content as last seen, for working out what is new. */
  text: string;
  emitted: number;
  totalBytes: number;
  truncated: boolean;
  diffs: { path: string; before?: string; after?: string }[];
  /** The call's content blocks (ACP carries MCP's), kept when any is more than text, for the result's own view. */
  blocks: Json[];
  rejected: boolean;
}

const QUIET = new Set(["available_commands_update", "compaction_summary_chunk", "user_message_chunk"]);

const isEmptyInput = (v: unknown): boolean =>
  v === undefined || v === null || (isObject(v) && Object.keys(v).length === 0) || v === "";

/** The ToolKind to TurnPanel category map (docs/spikes/acp.md §4). `turnpanel` and `browser` are derived from names. */
export function categoryOf(kind: string | undefined, name: string | undefined, title: string): ToolCategory {
  const label = `${name ?? ""} ${title}`;
  if (new RegExp(`(^|[^a-z])${MCP_SERVER_NAME}([^a-z]|$)`, "i").test(label)) return "turnpanel";
  if (/browser|playwright|puppeteer|chrome/i.test(label)) return "browser";
  switch (kind) {
    case "read":
    case "edit":
    case "delete":
    case "move":
    case "search":
    case "execute":
    case "fetch":
    case "think":
      return kind;
    default:
      return "other";
  }
}

function textOfContent(block: unknown): string {
  if (!isObject(block)) return "";
  if (block.type === "text" && typeof block.text === "string") return block.text;
  if (block.type === "resource_link") return str(block, "uri") ?? "";
  if (block.type === "resource") return str(obj(block, "resource"), "text") ?? "";
  if (block.type === "image") return "[image]";
  return "";
}

function notice(level: "info" | "warning", code: string, text: string): JobEventDraft {
  return { kind: "notice", data: { level, code, text } };
}

export interface MapperOptions {
  newId?: (kind: IdKind) => string;
  /**
   * A sub-agent's own session: its settings, mode, title and cost belong to the job's own session, so they are not
   * said again in the sub-agent's job.
   */
  child?: boolean;
}

/** How a turn failed, when the session already knows it better than the harness's words do. */
export type TurnFailure = { code: string; message: string; retryable: boolean; resetsAt?: string };

export interface PromptOutcome {
  stopReason: string;
  /** Token usage from the prompt response, where the harness gives it (an unstable ACP field). */
  usage?: Json;
}

/**
 * Maps ACP `session/update` notifications to job event drafts (job-events.md §3, docs/spikes/acp.md §4).
 * ACP has no message end and no turn start, so the mapper gathers a message from its chunks, ends
 * it when a tool call or the turn interrupts it, and keeps a call's fields as patches. Updates are
 * read defensively: harnesses send fields the stable schema lacks, and send `rawInput: {}` first.
 */
export class AcpEventMapper {
  private readonly mkId: (kind: IdKind) => string;
  private turnId: string | undefined;
  /** True while `session/load` replays history: those updates are swallowed. */
  replaying = false;
  /** The session mode TurnPanel last selected: the harness confirming it isn't news. */
  selectedMode: string | undefined;
  private messageId: string | undefined;
  private messageText = "";
  private thoughtId: string | undefined;
  private thoughtText = "";
  private readonly calls = new Map<string, Call>();
  private readonly order: string[] = [];
  private cost = 0;
  private lastCost = 0;
  private stopRequested = false;
  private readonly child: boolean;
  /** The turn that ended last, which a harness's suggestion for the next prompt belongs to. */
  private endedTurnId: string | undefined;
  /** The harness said the turn failed (codex-acp's `systemError`); its last words say why. */
  private systemError = false;
  private lastText = "";
  /** Suggestions that came while their turn was still running, said once it ends. */
  private earlySuggestions: string[] | undefined;

  constructor(options: MapperOptions = {}) {
    this.mkId = options.newId ?? newId;
    this.child = options.child === true;
  }

  get turnActive(): boolean {
    return this.turnId !== undefined;
  }

  /** The turn running now, if any. */
  get currentTurn(): string | undefined {
    return this.turnId;
  }

  beginTurn(turnId: string): void {
    this.turnId = turnId;
    this.stopRequested = false;
    this.systemError = false;
    this.lastText = "";
    this.endedTurnId = undefined;
    this.earlySuggestions = undefined;
  }

  abandonTurn(): void {
    this.turnId = undefined;
  }

  noteStopRequested(): void {
    if (this.turnId) this.stopRequested = true;
  }

  /** A person rejected this call, so its end reads `cancelled` rather than `error`. */
  markRejected(callId: string): void {
    const call = this.calls.get(callId);
    if (call) call.rejected = true;
  }

  map(update: Json): JobEventDraft[] {
    if (this.replaying) return [];
    const out: JobEventDraft[] = [];
    this.mapInto(update, out);
    if (this.turnId) for (const d of out) if (!d.turnId) d.turnId = this.turnId;
    return out;
  }

  private mapInto(u: Json, out: JobEventDraft[]): void {
    const type = str(u, "sessionUpdate") ?? "unknown";
    switch (type) {
      case "agent_message_chunk": {
        const text = textOfContent(u.content);
        if (!text) return;
        this.endThought(out);
        this.messageId ??= this.mkId("message");
        this.messageText += text;
        out.push({ kind: "message.delta", data: { messageId: this.messageId, text } });
        return;
      }
      case "agent_thought_chunk": {
        const text = textOfContent(u.content);
        if (!text) return;
        this.thoughtId ??= this.mkId("message");
        this.thoughtText += text;
        out.push({ kind: "thinking.delta", data: { messageId: this.thoughtId, text } });
        return;
      }
      case "tool_call":
        this.endMessage(out, "commentary");
        this.endThought(out);
        this.toolCall(u, out);
        return;
      case "tool_call_update":
        this.toolUpdate(u, out);
        return;
      case "plan": {
        const entries = list(u, "entries")
          .filter(isObject)
          .map((e) => ({
            text: str(e, "content") ?? "",
            status: (str(e, "status") === "completed"
              ? "done"
              : str(e, "status") === "in_progress"
                ? "in_progress"
                : "pending") as "pending" | "in_progress" | "done",
          }))
          .filter((e) => e.text);
        out.push({ kind: "plan.updated", data: { entries } });
        return;
      }
      case "usage_update": {
        if (this.child) return;
        const used = num(u, "used");
        const size = num(u, "size");
        if (used !== undefined && used >= 0 && size !== undefined && size > 0) {
          out.push({ kind: "context.updated", data: { usedTokens: used, windowTokens: size } });
        }
        // Cost is cumulative for the session, so only its growth is kept.
        const cost = obj(u, "cost");
        const amount = num(cost, "amount");
        if (amount !== undefined && str(cost, "currency")?.toUpperCase() === "USD") this.cost = amount;
        return;
      }
      case "compaction_update": {
        const status = str(u, "status") ?? "in_progress";
        const error = str(u, "error");
        // The same codes as the other harnesses', which the transcript reads to show compaction running.
        out.push(
          status === "completed"
            ? notice("info", "compacted", "The conversation was compacted.")
            : status === "failed"
              ? notice(
                  "warning",
                  "compaction_failed",
                  `Compaction did not finish${error ? `: ${error}` : "."}`,
                )
              : status === "cancelled"
                ? notice("info", "compaction_failed", "Compaction was cancelled.")
                : notice("info", "compaction_started", "Compacting the conversation to free up context."),
        );
        return;
      }
      case "notice": {
        const severity = str(u, "severity") ?? "info";
        const title = str(u, "title") ?? "";
        const description = str(u, "description");
        out.push(
          notice(
            severity === "info" ? "info" : "warning",
            severity === "error" ? "harness_error" : "harness_notice",
            description ? `${title}: ${description}` : title,
          ),
        );
        return;
      }
      case "current_mode_update":
        if (this.child) return;
        if (this.selectedMode && str(u, "currentModeId") === this.selectedMode) return;
        out.push(
          notice(
            "info",
            "permission_mode_changed",
            `The harness changed its mode to ${str(u, "currentModeId") ?? "another one"}.`,
          ),
        );
        return;
      case "config_option_update":
        // A sub-agent's session reports the settings it was given; that is no change.
        if (this.child) return;
        out.push(notice("info", "config_changed", "The harness changed one of its settings."));
        return;
      case "session_info_update": {
        // codex-acp says a turn failed only as text and this status (`systemError`), then ends it as if done.
        if (str(obj(obj(obj(u, "_meta"), "codex"), "threadStatus"), "type") === "systemError")
          this.systemError = true;
        if (this.child) return;
        const title = str(u, "title");
        if (title) out.push({ kind: "job.title", data: { title } });
        // A predicted next prompt (claude-agent-acp's `promptSuggestions`); an empty list only clears an earlier one.
        const suggestions = list(obj(obj(u, "_meta"), "promptSuggestions"), "suggestions")
          .filter(isObject)
          .map((x) => str(x, "text")?.trim())
          .filter((x): x is string => Boolean(x));
        if (suggestions.length > 0) out.push(...this.suggest(suggestions));
        return;
      }
      default:
        if (QUIET.has(type)) return;
        out.push(
          notice(
            "info",
            "unmapped_event",
            `The harness sent an event this version of TurnPanel doesn't show: ${type}`,
          ),
        );
    }
  }

  private endMessage(out: JobEventDraft[], phase: "commentary" | "final" = "final"): void {
    if (this.messageText) this.lastText = this.messageText;
    if (this.messageId && this.messageText) {
      out.push({
        kind: "message.assistant",
        data: { messageId: this.messageId, text: this.messageText, phase },
      });
    }
    this.messageId = undefined;
    this.messageText = "";
  }

  private endThought(out: JobEventDraft[]): void {
    if (this.thoughtId && this.thoughtText) {
      out.push({ kind: "thinking", data: { messageId: this.thoughtId, text: this.thoughtText } });
    }
    this.thoughtId = undefined;
    this.thoughtText = "";
  }

  private locationsOf(u: Json): { path: string; line?: number }[] {
    return list(u, "locations")
      .filter(isObject)
      .map((l) => {
        const path = str(l, "path");
        const line = num(l, "line");
        return path ? { path, ...(line !== undefined ? { line: Math.trunc(line) } : {}) } : undefined;
      })
      .filter((l): l is { path: string; line?: number } => l !== undefined);
  }

  private toolCall(u: Json, out: JobEventDraft[]): void {
    const id = str(u, "toolCallId");
    if (!id) return;
    const existing = this.calls.get(id);
    const call: Call = existing ?? {
      title: str(u, "title") ?? "Tool call",
      kind: str(u, "kind"),
      name: str(u, "name"),
      rawInput: undefined,
      locations: [],
      status: undefined,
      started: false,
      text: "",
      emitted: 0,
      totalBytes: 0,
      truncated: false,
      diffs: [],
      blocks: [],
      rejected: false,
    };
    if (!existing) {
      this.calls.set(id, call);
      this.order.push(id);
    }
    this.patch(call, u);
    if (!call.started && call.status !== "pending") this.start(id, call, out);
    this.content(id, call, u, out);
    this.terminalOutput(id, call, u, out);
    this.maybeEnd(id, call, u, out);
  }

  /**
   * A command's output as a terminal's (codex-acp, to a client with no terminals of its own): appended chunks in
   * `_meta.terminal_output_delta`, or `terminal_output`.
   */
  private terminalOutput(id: string, call: Call, u: Json, out: JobEventDraft[]): void {
    const meta = obj(u, "_meta");
    const data = str(obj(meta, "terminal_output_delta"), "data") ?? str(obj(meta, "terminal_output"), "data");
    if (!data) return;
    call.text += data;
    this.emitOutput(id, call, data, out);
  }

  /** Fields are patches: an update that omits or empties a field leaves what is known. */
  private patch(call: Call, u: Json): void {
    // Cursor wraps a command title in backticks, and a path after its verb ("Edit `src/app.ts`").
    const title = str(u, "title");
    if (title) call.title = plainTitle(title);
    // Grok's first frame of a call has no ACP kind, only its own tool description in `_meta`.
    const own = obj(obj(u, "_meta"), "x.ai/tool");
    const ownKind = str(own, "kind");
    const kind = str(u, "kind") ?? (ownKind === "write" ? "edit" : ownKind);
    if (kind && (str(u, "kind") || !call.kind)) call.kind = kind;
    const name = str(u, "name") ?? str(own, "name");
    if (name) call.name = name;
    if (!isEmptyInput(u.rawInput)) call.rawInput = u.rawInput;
    const locations = this.locationsOf(u);
    if (locations.length) call.locations = locations;
    const status = str(u, "status");
    if (status) call.status = status;
  }

  private start(id: string, call: Call, out: JobEventDraft[]): void {
    if (call.started) return;
    call.started = true;
    out.push({
      kind: "tool.started",
      data: {
        callId: id,
        name: call.name ?? call.kind ?? "tool",
        title: call.title,
        category: categoryOf(call.kind, call.name, call.title),
        input: call.rawInput ?? {},
        ...(call.locations.length ? { locations: call.locations } : {}),
      },
    });
  }

  /** What the call's own updates said so far, for an approval about it. */
  known(
    id: string,
  ):
    | { title: string; kind?: string; name?: string; rawInput?: unknown; locations: { path: string }[] }
    | undefined {
    const call = this.calls.get(id);
    if (!call) return undefined;
    return {
      title: call.title,
      ...(call.kind ? { kind: call.kind } : {}),
      ...(call.name ? { name: call.name } : {}),
      ...(call.rawInput !== undefined ? { rawInput: call.rawInput } : {}),
      locations: call.locations,
    };
  }

  /** Makes sure a call has been announced before anything else is said about it (an approval, say). */
  announce(id: string): JobEventDraft[] {
    const call = this.calls.get(id);
    if (!call || call.started) return [];
    const out: JobEventDraft[] = [];
    this.start(id, call, out);
    if (this.turnId) for (const d of out) d.turnId = this.turnId;
    return out;
  }

  private content(id: string, call: Call, u: Json, out: JobEventDraft[]): void {
    if (!Array.isArray(u.content)) return;
    const blocks = u.content.filter(isObject);
    call.blocks = blocks
      .filter((b) => b.type === "content")
      .map((b) => obj(b, "content"))
      .filter((b): b is Json => Boolean(b));
    const text = blocks
      .filter((b) => b.type === "content")
      .map((b) => textOfContent(b.content))
      .join("");
    call.diffs = blocks
      .filter((b) => b.type === "diff")
      .map((b) => {
        const path = str(b, "path") ?? "";
        const before = str(b, "oldText");
        const after = str(b, "newText");
        return {
          path,
          ...(before !== undefined ? { before: takeBytes(before, MAX_TOOL_OUTPUT_BYTES) } : {}),
          ...(after !== undefined ? { after: takeBytes(after, MAX_TOOL_OUTPUT_BYTES) } : {}),
        };
      })
      .filter((d) => d.path);
    if (!text || text === call.text) return;
    // Content is replaced, not appended, by each update: only the part beyond what was shown is new.
    const fresh = text.startsWith(call.text) ? text.slice(call.text.length) : text;
    call.text = text;
    this.emitOutput(id, call, fresh, out);
  }

  private emitOutput(id: string, call: Call, fresh: string, out: JobEventDraft[]): void {
    if (!call.started) this.start(id, call, out);
    call.totalBytes += new TextEncoder().encode(fresh).length;
    const kept = takeBytes(fresh, MAX_TOOL_OUTPUT_BYTES - call.emitted);
    if (kept.length < fresh.length) call.truncated = true;
    call.emitted += new TextEncoder().encode(kept).length;
    if (kept) out.push({ kind: "tool.output", data: { callId: id, text: kept } });
  }

  private toolUpdate(u: Json, out: JobEventDraft[]): void {
    const id = str(u, "toolCallId");
    if (!id) return;
    let call = this.calls.get(id);
    if (!call) {
      // An update for a call we never saw announced: treat it as the announcement.
      this.toolCall(u, out);
      call = this.calls.get(id);
      if (!call) return;
    } else {
      this.patch(call, u);
      if (!call.started && call.status !== "pending") this.start(id, call, out);
      this.content(id, call, u, out);
      this.terminalOutput(id, call, u, out);
    }
    this.maybeEnd(id, call, u, out);
  }

  private maybeEnd(id: string, call: Call, u: Json, out: JobEventDraft[]): void {
    const status = call.status;
    if (status === "completed" || status === "failed") {
      // The harness's own output, when it gave none as content.
      if (!call.text && call.emitted === 0) {
        const raw = u.rawOutput;
        const text =
          typeof raw === "string"
            ? raw
            : isObject(raw)
              ? (str(raw, "output") ?? str(raw, "stdout") ?? "")
              : "";
        if (text) this.emitOutput(id, call, text, out);
      }
      this.end(id, call, status === "failed" ? "error" : "ok", out);
    }
  }

  private end(id: string, call: Call, status: "ok" | "error" | "cancelled", out: JobEventDraft[]): void {
    this.calls.delete(id);
    const at = this.order.indexOf(id);
    if (at >= 0) this.order.splice(at, 1);
    if (!call.started) this.start(id, call, out);
    const finalStatus = call.rejected ? "cancelled" : status;
    const summary = call.truncated
      ? `Output cut to the first ${MAX_TOOL_OUTPUT_BYTES / 1024} KB of ${Math.ceil(call.totalBytes / 1024)} KB.`
      : finalStatus !== "ok"
        ? (call.text.split("\n")[0] ?? "").slice(0, 200) || undefined
        : undefined;
    out.push({
      kind: "tool.ended",
      data: {
        callId: id,
        status: finalStatus,
        ...(summary ? { summary } : {}),
        ...(finalStatus === "ok" && call.diffs.length ? { diff: call.diffs } : {}),
        ...(richMcpResult({ content: call.blocks })
          ? {
              result: capMcpResult({
                content: call.blocks,
                ...(status === "error" ? { isError: true } : {}),
              }),
            }
          : {}),
      },
    });
  }

  /**
   * What the harness predicts the person sends next, for the turn that just ended (`turn.suggestions`). One that comes
   * while its turn still runs waits for the turn's end.
   */
  suggest(suggestions: string[]): JobEventDraft[] {
    if (suggestions.length === 0) return [];
    if (this.turnId) {
      this.earlySuggestions = suggestions;
      return [];
    }
    const turnId = this.endedTurnId;
    if (!turnId) return [];
    this.endedTurnId = undefined;
    return [{ kind: "turn.suggestions", turnId, data: { suggestions } }];
  }

  /**
   * The prompt came back: end the message, settle open calls, report usage, and end the turn. With `keepTurn` the turn
   * goes on with another prompt (a message steered too late for the one that ended): only the turn's end is left out.
   */
  finish(
    result: PromptOutcome | { error: { code: number | undefined; message: string; failure?: TurnFailure } },
    options: { keepTurn?: boolean } = {},
  ): JobEventDraft[] {
    const out: JobEventDraft[] = [];
    this.endMessage(out);
    this.endThought(out);
    const turnId = this.turnId;
    const stopped = this.stopRequested || ("stopReason" in result && result.stopReason === "cancelled");
    if (options.keepTurn && !stopped && !("error" in result)) {
      for (const id of [...this.order]) {
        const call = this.calls.get(id);
        if (call) this.end(id, call, "cancelled", out);
      }
      this.usage(result.usage, out);
      if (turnId) for (const d of out) if (!d.turnId) d.turnId = turnId;
      return out;
    }
    this.turnId = undefined;
    this.stopRequested = false;
    // ACP has no "cancelled" for a call: the turn being stopped is what makes it so.
    for (const id of [...this.order]) {
      const call = this.calls.get(id);
      if (call) this.end(id, call, stopped ? "cancelled" : "error" in result ? "error" : "cancelled", out);
    }
    if ("stopReason" in result) this.usage(result.usage, out);
    if (turnId) {
      out.push({ kind: "turn.ended", turnId, data: this.outcome(result, stopped) });
    }
    if (turnId) for (const d of out) if (!d.turnId) d.turnId = turnId;
    this.endedTurnId = turnId;
    const early = this.earlySuggestions;
    this.earlySuggestions = undefined;
    if (early && !stopped && !("error" in result)) out.push(...this.suggest(early));
    return out;
  }

  private usage(raw: Json | undefined, out: JobEventDraft[]): void {
    const inputTokens = num(raw, "inputTokens");
    const outputTokens = num(raw, "outputTokens");
    const cachedInputTokens = num(raw, "cachedReadTokens");
    const costUsd = this.cost - this.lastCost;
    this.lastCost = this.cost;
    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      cachedInputTokens === undefined &&
      costUsd <= 0
    )
      return;
    out.push({
      kind: "usage",
      data: {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
        ...(num(raw, "cachedWriteTokens") !== undefined
          ? { cacheWriteTokens: num(raw, "cachedWriteTokens") }
          : {}),
        ...(num(raw, "thoughtTokens") !== undefined ? { reasoningTokens: num(raw, "thoughtTokens") } : {}),
        ...(costUsd > 0 ? { costUsd } : {}),
        source: "harness",
      },
    });
  }

  private outcome(
    result: PromptOutcome | { error: { code: number | undefined; message: string; failure?: TurnFailure } },
    stopped: boolean,
  ): Extract<JobEventDraft, { kind: "turn.ended" }>["data"] {
    if ("error" in result) {
      return {
        outcome: "failed",
        error: result.error.failure ?? classifyPromptError(result.error.code, result.error.message),
      };
    }
    if (stopped) return { outcome: "stopped" };
    if (this.systemError && result.stopReason === "end_turn") {
      const said = this.lastText
        .split(/\n{2,}/)
        .filter((p) => p.trim() && !/^warning:/i.test(p.trim()))
        .at(-1);
      return {
        outcome: "failed",
        error: classifyPromptError(undefined, said?.trim() || "The harness ended the turn with an error."),
      };
    }
    switch (result.stopReason) {
      case "end_turn":
        return { outcome: "done" };
      case "refusal":
        return {
          outcome: "failed",
          error: {
            code: "refusal",
            message: "The model declined to continue with this request.",
            retryable: false,
          },
        };
      case "max_tokens":
        return {
          outcome: "failed",
          error: {
            code: "max_tokens",
            message: "The model reached its output limit. Send a message to continue.",
            retryable: true,
          },
        };
      case "max_turn_requests":
        return {
          outcome: "failed",
          error: {
            code: "max_turns",
            message: "The harness reached its limit of steps in one turn. Send a message to continue.",
            retryable: true,
          },
        };
      default:
        return { outcome: "done" };
    }
  }
}

/**
 * `-32000 Authentication required` means the member isn't signed in (harnesses.md §6); a usage or rate limit is
 * `rate_limited`; the rest is the harness's own message.
 */
export function classifyPromptError(
  code: number | undefined,
  message: string,
): { code: string; message: string; retryable: boolean } {
  if (
    code === -32000 ||
    /authentication required|not logged in|please log ?in|unauthori[sz]ed/i.test(message)
  ) {
    return {
      code: "auth_required",
      message:
        "This harness isn't signed in for you in this space. Sign in from the Tools page, then send your message again.",
      retryable: false,
    };
  }
  // ACP has no error of its own for a plan's usage or rate limit, so the harness's words are all there is.
  if (code === 429 || ACP_USAGE_LIMIT.test(message)) {
    return { code: "rate_limited", message: message || "The harness hit a usage limit.", retryable: true };
  }
  // Antigravity's words when its tool definitions and instructions leave the message no room.
  if (/maxMessageTokens must be positive/i.test(message)) {
    return {
      code: "harness_error",
      message:
        "Antigravity had no room left for this message: the space's tools and instructions took its whole budget. Start a new job; if it keeps happening, disconnect integrations the job doesn't need.",
      retryable: false,
    };
  }
  return {
    code: "harness_error",
    message: message || "The harness ended the turn with an error.",
    retryable: true,
  };
}

/** How Grok Build, Cursor and OpenCode say an account ran out of usage or hit a rate limit. */
const ACP_USAGE_LIMIT =
  /usage limit|rate[ -]?limit(ed)?\b|too many requests|quota (exceeded|exhausted)|out of (usage|credits)|resource[_ ]exhausted/i;

/** Options as a person sees them: the harness's own ids and labels (job-events.md §2). */
export function approvalOptions(
  raw: unknown,
  keepAlways: boolean,
  /** "Always" options the harness keeps for its session alone, in memory: kept, as they can't outlive the job. */
  sessionAlways: readonly string[] = [],
  /** The same, told by its label (Claude Code's "...during this session"). */
  sessionAlwaysLabel?: string,
): ApprovalOption[] {
  const all = (Array.isArray(raw) ? raw : []).filter(isObject).flatMap((o) => {
    const id = str(o, "optionId");
    const kind = str(o, "kind");
    if (
      !id ||
      (kind !== "allow_once" && kind !== "allow_always" && kind !== "reject_once" && kind !== "reject_always")
    ) {
      return [];
    }
    return [{ id, label: str(o, "name") ?? id, kind }];
  }) as ApprovalOption[];
  // "Always" grants may be written to the shared working folder or the whole project, where another
  // person's job would meet them (docs/spikes/acp.md §5), and TurnPanel keeps no rule store of its own
  // (jobs.md §4): they are dropped, unless an entry says its harness keeps them in the owner's home, or
  // dropping would leave nothing to allow.
  if (keepAlways) return all;
  const keptAllow = all.some((o) => o.kind === "allow_once");
  const keptReject = all.some((o) => o.kind === "reject_once");
  return all.filter(
    (o) =>
      sessionAlways.includes(o.id) ||
      (o.kind === "allow_always" &&
        sessionAlwaysLabel !== undefined &&
        new RegExp(sessionAlwaysLabel, "i").test(o.label)) ||
      ((o.kind !== "allow_always" || !keptAllow) && (o.kind !== "reject_always" || !keptReject)),
  );
}

/** What an approval shows about its call (job-events.md, "People in the loop"): a heading by kind and the parts apart. */
export interface PermissionView {
  title: string;
  detail: string;
  action: ApprovalAction;
  command?: string;
  cwd?: string;
  path?: string;
  diff?: { path: string; before?: string; after?: string }[];
  arguments?: string;
}

/** A title Cursor wraps in backticks (`` `cmd` `` or ``Edit `path` ``), unwrapped and unescaped. */
const unquote = (s: string): string => {
  const m = /^`((?:[^`\\]|\\[\s\S])*)`$/.exec(s);
  return m ? (m[1] ?? "").replaceAll("\\`", "`") : s;
};

/** A call's title without Cursor's code quotes: `` `ls -la` `` is "ls -la", ``Edit `a.ts` `` is "Edit a.ts". */
function plainTitle(title: string): string {
  const quoted = unquote(title);
  if (quoted !== title) return quoted;
  const m = /^([A-Z][\w ]*?) `([^`\n]+)`$/.exec(title);
  return m ? `${m[1]} ${m[2]}` : title;
}

/** A `server: tool` title, as Cursor and others name an MCP tool. Cursor's server half is `<server>-<tool>`. */
function mcpTool(title: string, input: Json | undefined): { server: string; tool: string } | undefined {
  const server = str(input, "providerIdentifier") ?? str(input, "server");
  const tool = str(input, "toolName") ?? str(input, "tool");
  if (server && tool) return { server, tool };
  const m = /^([\w.@/-]+):\s+([\w./-]+)$/.exec(title.trim());
  if (!m?.[1] || !m[2]) return undefined;
  const name = m[2].trim();
  const first = m[1].trim();
  return { server: first.endsWith(`-${name}`) ? first.slice(0, -name.length - 1) : first, tool: name };
}

/** Text content blocks of a call (ACP's `{ type: "content", content }`), joined. */
const textBlocks = (content: unknown): string =>
  (Array.isArray(content) ? content : [])
    .filter(isObject)
    .filter((b) => b.type === "content")
    .map((b) => textOfContent(b.content))
    .join("\n")
    .trim();

/** A fenced block's body (Cursor sends an MCP tool's arguments as a ```json fence), or the text as it is. */
const unfence = (text: string): string => /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(text.trim())?.[1] ?? text;

function pretty(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  return JSON.stringify(v, null, 2).slice(0, 4000);
}

/**
 * Reads an ACP `session/request_permission` tool call (with what the call's own updates said before) into what a
 * person is asked: "Run a command" with the exact command and folder, "Edit a file" with the path and change,
 * "Use turnpanel: apps_list" with its arguments. Cursor (2026.10) puts a shell command in its title, wrapped in
 * backticks, and sends no `rawInput` with the request; an edit's change as a `diff` block; an MCP tool as a
 * `<server>-<tool>: <tool>` title with its arguments as a JSON fence; a reason as text content.
 */
export function describePermission(
  toolCall: Json | undefined,
  known: { title?: string; kind?: string; rawInput?: unknown; locations?: { path: string }[] } = {},
  workdir?: string,
): PermissionView {
  const rawTitle = str(toolCall, "title") ?? known.title ?? "";
  const kind = str(toolCall, "kind") ?? known.kind;
  const raw = isEmptyInput(toolCall?.rawInput) ? known.rawInput : toolCall?.rawInput;
  const input = isObject(raw) ? raw : undefined;
  const content = toolCall?.content;
  const diffs = (Array.isArray(content) ? content : [])
    .filter(isObject)
    .filter((b) => b.type === "diff" && str(b, "path"))
    .map((b) => {
      const before = str(b, "oldText");
      const after = str(b, "newText");
      return {
        path: str(b, "path") ?? "",
        ...(before !== undefined ? { before: takeBytes(before, MAX_TOOL_OUTPUT_BYTES) } : {}),
        ...(after !== undefined ? { after: takeBytes(after, MAX_TOOL_OUTPUT_BYTES) } : {}),
      };
    });
  const locations = [
    ...list(toolCall, "locations")
      .filter(isObject)
      .map((l) => str(l, "path")),
    ...(known.locations ?? []).map((l) => l.path),
  ].filter((p): p is string => Boolean(p));
  const said = textBlocks(content);
  const inputCommand = str(input, "command") ?? str(input, "cmd");
  const inputPath = str(input, "filePath") ?? str(input, "file_path") ?? str(input, "path");
  const cwd = str(input, "cwd") ?? str(input, "workdir") ?? str(input, "workingDirectory") ?? workdir;

  if (kind === "execute" || (inputCommand && !kind)) {
    const command = inputCommand ?? unquote(rawTitle.trim());
    return {
      title: "Run a command",
      detail: said,
      action: "command",
      ...(command ? { command } : {}),
      ...(cwd ? { cwd } : {}),
    };
  }
  if (kind === "edit" || kind === "delete" || kind === "move") {
    const verb = /^(Write|Edit|Delete|Move)\b\s*(.*)$/s.exec(rawTitle.trim());
    const path =
      inputPath ?? diffs[0]?.path ?? locations[0] ?? (verb?.[2] ? unquote(verb[2].trim()) : undefined);
    const action: ApprovalAction =
      kind === "delete" || verb?.[1] === "Delete"
        ? "delete"
        : verb?.[1] === "Write" || (diffs.length > 0 && diffs.every((d) => d.before === undefined))
          ? "write"
          : "edit";
    return {
      title: action === "delete" ? "Delete a file" : action === "write" ? "Write a file" : "Edit a file",
      detail: said,
      action,
      ...(path ? { path } : {}),
      ...(diffs.length ? { diff: diffs } : {}),
    };
  }
  if (kind === "read") {
    const path =
      inputPath ??
      locations[0] ??
      (rawTitle.startsWith("Read ") ? unquote(rawTitle.slice(5).trim()) : undefined);
    return { title: "Read a file", detail: said, action: "read", ...(path ? { path } : {}) };
  }
  if (kind === "fetch") {
    const url = str(input, "url") ?? rawTitle.replace(/^Fetch\s+/, "");
    return { title: "Fetch a page", detail: said, action: "fetch", ...(url ? { command: url } : {}) };
  }
  if (kind === "search" && /^Web search:/i.test(rawTitle)) {
    return {
      title: "Search the web",
      detail: said,
      action: "search",
      command: rawTitle.replace(/^Web search:\s*/i, ""),
    };
  }
  const tool = mcpTool(rawTitle, input);
  if (tool) {
    const args = pretty(obj(input, "args") ?? obj(input, "arguments")) ?? (said ? unfence(said) : undefined);
    return {
      title: `Use ${tool.server}: ${tool.tool}`,
      detail: "",
      action: "tool",
      ...(args && args !== "{}" ? { arguments: args } : {}),
    };
  }
  const fallback = inputCommand ?? inputPath;
  return {
    title:
      rawTitle && rawTitle !== "Unknown operation" && !rawTitle.includes("\n") && rawTitle.length <= 120
        ? unquote(rawTitle)
        : "Allow this action?",
    detail: said,
    action: "other",
    ...(fallback ? { command: fallback } : isEmptyInput(raw) ? {} : { arguments: pretty(raw) ?? "" }),
  };
}
