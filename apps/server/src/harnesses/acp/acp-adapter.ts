import { isDeepStrictEqual } from "node:util";
import {
  type AnyMessage,
  type ClientConnection,
  client,
  methods,
  ndJsonStream,
  RequestError,
  type Stream,
} from "@agentclientprotocol/sdk/unstable";
import {
  ApiError,
  type ApprovalAction,
  fileTools,
  HARNESS_DEFAULT_MODEL,
  type HarnessCommand,
  type HarnessModel,
  type ModelOptions,
  newId,
  parseSlashCommand,
  sameCommands,
  type UserMessage,
} from "@turnpanel/api";
import type { AcpProfile, HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import {
  foldersDownTo,
  instructionsGuidance,
  PROJECT_INSTRUCTIONS_HEADING,
  pathFlavour,
} from "../../agent/guidance.js";
import { cursorTarget, permissionTarget, readTarget } from "../../director/public-reads.js";
import { claudeModelArg } from "../claude-code/models.js";
import { expandProjectCommand, projectCommandPath } from "../claude-code/project-commands.js";
import { recordedCodexModel } from "../codex/models.js";
import { requireCodexSandbox } from "../codex/sandbox.js";
import { historyFor, transcriptPreamble } from "../history.js";
import { skillsMovedNotice } from "../skills-link.js";
import {
  AsyncQueue,
  endProcess,
  isObject,
  type Json,
  list,
  num,
  obj,
  StderrTail,
  str,
  withTimeout,
} from "../streams.js";
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessEvent,
  HarnessProcess,
  HarnessSession,
  JobLaunch,
  ModelReporter,
  PermissionSwitch,
  ReportedModels,
  RequestAnswer,
  SubagentRef,
  UsageReporter,
} from "../types.js";
import { claudeRateLimitUsage } from "../usage.js";
import {
  CLAUDE_SDK_MESSAGES,
  ClaudeTasks,
  classifyFailure,
  rejectedResetsAt,
  STOP_TASK_SCRIPT,
} from "./claude-sdk.js";
import { CodexPublicReads } from "./codex-public-reads.js";
import { acpCommands } from "./commands.js";
import { type FormQuestion, formAnswer, questionsOfForm } from "./form-questions.js";
import {
  AcpEventMapper,
  approvalOptions,
  classifyPromptError,
  describePermission,
  MCP_SERVER_NAME,
  type PermissionView,
  type TurnFailure,
} from "./map-updates.js";
import { mcpServerFailure, reconnectResult } from "./mcp-reconnect.js";

export interface AcpAdapterOptions {
  /** A catalogue entry with an `acp` profile: its permission modes, capabilities and profile make this adapter that harness. */
  entry: HarnessCatalogueEntry;
  /**
   * The command that starts the harness (the installed executable), before the entry's `acp.args`. For an entry with
   * an ACP adapter package of its own (`acp.wrapper`), that package's executable.
   */
  command: string[];
  /** The harness's own executable, which the adapter package runs (`acp.wrapper.harnessEnv`). */
  harnessExecutable?: string;
  /** Told the allowances Claude Code reports with each reply, for `harnesses.usage` (`acp.claudeSdkMessages`). */
  reportUsage?: UsageReporter;
  log?(line: string): void;
  /** Reads an attached image so it can be sent as image content; without it, attachments are named in the message. */
  readFile?(path: string): Promise<Uint8Array>;
  killAfterMs?: number;
  startTimeoutMs?: number;
  /** Told the models the harness offers when a session opens (its model config option or `models`), for `harnesses.models`. */
  reportModels?: ModelReporter;
}

/**
 * Wraps a harness process's stdio as the SDK's newline-delimited JSON stream.
 *
 * `session/update` never reaches the SDK: its connection validates every update against the schema,
 * and an update kind it doesn't know (or a field it doesn't expect) is logged to the console with the
 * whole frame and lost. Updates are handed to `onUpdate` as the raw frames they are, so the mapper can
 * read them defensively and say "unmapped_event" for what it can't show (job-events.md §3).
 */
export function streamOf(process: HarnessProcess, onUpdate: (params: Json) => void): Stream {
  const input = ReadableStream.from(process.stdout);
  const output = new WritableStream<Uint8Array>({
    write: (chunk) => process.write(chunk),
    close: () => process.closeStdin(),
  });
  const base = ndJsonStream(output, input);
  const readable = base.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        const m = message as unknown as Json;
        if (m.method === methods.client.session.update && m.id === undefined) {
          onUpdate(isObject(m.params) ? m.params : {});
          return;
        }
        controller.enqueue(message);
      },
    }),
  );
  return { writable: base.writable, readable };
}

/** A harness's bare "Allow always", said for what it remembers (Cursor: the command, file or tool). */
const ALWAYS_LABEL: Partial<Record<ApprovalAction, string>> = {
  command: "Always allow this command",
  edit: "Always allow this file",
  write: "Always allow this file",
  delete: "Always allow this file",
  read: "Always allow this file",
  tool: "Always allow this tool",
};

interface PendingPermission {
  approvalId: string;
  callId: string;
  /** The sub-agent's session that asked, or undefined for the job's own. */
  child?: string;
  /** The ids the harness offered, so an answer can only be one of them. */
  offered: Set<string>;
  /** The command asked about, for an "always" TurnPanel keeps for the job. */
  command?: string;
  /** The harness's own "allow once", which TurnPanel's "always" answers with. */
  allowOnce?: string;
  /** Which of them refuse, so a refused call ends `cancelled` rather than `error`. */
  rejectIds: Set<string>;
  resolve(optionId: string | undefined): void;
}

/**
 * The ACP adapter (docs/spikes/acp.md): the one adapter for every harness but pi, made specific by its catalogue
 * entry: Claude Code and Codex through their ACP packages, OpenCode, Cursor, Grok Build, Antigravity and any other
 * harness that speaks the Agent Client Protocol. It advertises no `fs`
 * or `terminal` client capability (they would run outside the guest agent's control), answers the
 * `fs/*` calls some harnesses make anyway with method-not-found, drops "always allow" options that
 * could outlive the job, enforces the permission mode through launch config, resumes by
 * `session/resume` or else `session/load`, and settles open tool calls when a turn is stopped.
 */
export class AcpAdapter implements HarnessAdapter {
  readonly id: string;
  readonly label: string;
  readonly capabilities: HarnessCapabilities;
  readonly defaultPermissionMode: string;
  private readonly profile: AcpProfile;

  constructor(private readonly options: AcpAdapterOptions) {
    const { entry } = options;
    if (!entry.acp) {
      throw new Error(`${entry.id} isn't an ACP harness in the catalogue, so AcpAdapter can't drive it.`);
    }
    if (options.command.length === 0)
      throw new Error(`AcpAdapter needs the command that starts ${entry.label}.`);
    this.profile = entry.acp;
    this.id = entry.id;
    this.label = entry.label;
    this.capabilities = entry.capabilities;
    this.defaultPermissionMode = entry.defaultPermissionMode;
  }

  async start(job: JobLaunch): Promise<HarnessSession> {
    const { entry } = this.options;
    const mode = this.profile.modes[job.permissionMode];
    if (!mode || !entry.permissionModes.some((m) => m.id === job.permissionMode)) {
      throw new ApiError(
        "invalid_input",
        `${entry.label} has the permission modes ${entry.permissionModes.map((m) => m.id).join(", ")}, not "${job.permissionMode}".`,
      );
    }
    // Launch config that makes the mode real: an ACP harness's own default may allow everything.
    const jobDir = `${job.home}/.${entry.id}-turnpanel/${job.jobId}`;
    const fill = (text: string) =>
      text
        .replaceAll("{jobDir}", jobDir)
        .replaceAll("{workdir}", job.workdir)
        .replaceAll("{home}", job.home)
        .replaceAll("{mcpUrl}", job.mcp.url);
    // A harness whose own sandbox the mode needs is checked for it first (Codex's, harnesses.md section 7).
    const level = entry.permissionModes.find((m) => m.id === job.permissionMode);
    if (this.profile.innerSandbox && level?.risk !== "high")
      await requireCodexSandbox(job, { executable: this.options.harnessExecutable });
    for (const file of mode.files ?? []) {
      await job.launcher.writeFile({
        user: job.user,
        path: fill(file.path),
        bytes: new TextEncoder().encode(fill(file.content)),
        mode: 0o600,
      });
    }
    const env: Record<string, string> = { ...job.env };
    for (const [k, v] of Object.entries(this.profile.isolation ?? {})) env[k] = fill(v);
    for (const [k, v] of Object.entries(mode.env ?? {})) env[k] = fill(v);
    if (job.backgroundCompletion && entry.id === "opencode") {
      const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as Json;
      const permission = { "*": "deny" };
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        ...config,
        permission,
        agent: { build: { permission }, plan: { permission } },
      });
    }
    if (job.backgroundCompletion && entry.id === "grok") env.GROK_SANDBOX = "strict";
    // TurnPanel's MCP server named in the launch config, with its token only in the environment.
    if (this.profile.mcpTokenEnv && !job.backgroundCompletion) env[this.profile.mcpTokenEnv] = job.mcp.token;
    // The job's model as launch config, where the harness takes one (`acp.modelEnv`): a session starts or resumes on
    // it even when the harness's own list leaves it out. Its default model needs none.
    const model = job.model && job.model !== HARNESS_DEFAULT_MODEL ? job.model : undefined;
    if (this.profile.modelEnv && model)
      env[this.profile.modelEnv] = harnessModelId(entry, model, job.modelOptions);
    if (entry.id === "codex") {
      const recorded =
        !model && job.resumeFrom
          ? await recordedCodexModel(job, this.options.harnessExecutable ?? "codex", job.resumeFrom)
          : undefined;
      const chosen = model ?? recorded?.model;
      // Codex compares models while loading the thread, before ACP can set its model option.
      const config = JSON.parse(env.CODEX_CONFIG ?? "{}") as Json;
      env.CODEX_CONFIG = JSON.stringify({
        ...config,
        ...(job.backgroundCompletion
          ? {
              mcp_servers: {},
              web_search: "disabled",
              approval_policy: "never",
              sandbox_mode: "read-only",
            }
          : {}),
        ...(chosen ? { model: chosen } : {}),
        ...(recorded?.effort ? { model_reasoning_effort: recorded.effort } : {}),
      });
    }
    // The adapter package runs the harness the catalogue pins, not a copy of its own.
    const wrapper = this.profile.wrapper;
    if (wrapper && this.options.harnessExecutable) env[wrapper.harnessEnv] = this.options.harnessExecutable;
    // The harness's own skills folder(s) point at the space's skills (`/space/skills`, including TurnPanel's built-in
    // skills; memory-and-skills.md section 9).
    const skills = this.profile.skills;
    const skillLinks = skills ? [...new Set([skills.link, ...(skills.links ?? [])])] : [];
    const moved: string[] = [];
    if (skillLinks.length > 0 && job.skillsDir && job.launcher.linkSkills) {
      for (const template of skillLinks) {
        const names = await job.launcher
          .linkSkills({
            user: job.user,
            target: job.skillsDir,
            link: fill(template),
          })
          .catch(() => []);
        moved.push(...names);
      }
    }
    const process = await job.launcher.start({
      user: job.user,
      argv: [...this.options.command, ...(mode.args ?? []), ...this.profile.args],
      cwd: job.workdir,
      env,
      label: `${entry.id} ${job.jobId}`,
      jobId: job.jobId,
    });
    const session = new AcpSession(process, this.options, this.profile, job, mode);
    try {
      await session.ready(this.options.startTimeoutMs ?? 90_000);
    } catch (err) {
      await session.close().catch(() => {});
      throw err;
    }
    const notice = skills
      ? skillsMovedNotice(entry.label, skills.link.replace("{home}", "~"), moved)
      : undefined;
    if (notice) session.events.push({ kind: "notice", data: notice });
    return session;
  }
}

/** What starts a turn Claude Code starts by itself: it speaks or calls a tool (a late update of an earlier call doesn't). */
const OWN_TURN = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call"]);

/** Updates that show a prompt's work in the job: once one has, the prompt can't be sent again unseen. */
const SHOWN = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** How long after each failed reconnect of TurnPanel's MCP server the next is tried. */
const MCP_RECONNECT_WAITS_MS = [2_000, 5_000];
/** A reconnect command that hasn't answered by then counts as failed. */
const MCP_RECONNECT_TIMEOUT_MS = 45_000;

/** TurnPanel's own "always allow" for a command, kept by the session for the rest of the job. */
const JOB_ALWAYS = "turnpanel-always";

/**
 * A request to leave planning and carry out a plan (Claude Code's ExitPlanMode): the plan is what is approved, in
 * markdown, from the call's input or its content.
 */
function planView(toolCall: Json | undefined, known: { rawInput?: unknown } | undefined): PermissionView {
  const input = isObject(toolCall?.rawInput) && toolCall.rawInput.plan ? toolCall.rawInput : known?.rawInput;
  const plan =
    str(isObject(input) ? input : undefined, "plan") ??
    list(toolCall, "content")
      .filter(isObject)
      .map((b) => str(obj(b, "content"), "text") ?? "")
      .join("\n")
      .trim();
  return { title: "Approve this plan?", detail: plan, action: "other" };
}

/** Notifications a harness sends that TurnPanel learns from elsewhere. */
const QUIET_NOTIFICATIONS = new Set(["auth/status_update", "quota/status_update"]);

/** Updates that are the harness working: what opens a sub-agent's turn, or a turn Claude Code starts by itself. */
const SPOKEN = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** TurnPanel's MCP address listing only its core tools (api.md section 6). */
function coreToolsUrl(url: string): string {
  const u = new URL(url);
  u.searchParams.set("tools", "core");
  return u.toString();
}

/** The option id stored in a job's `modelOptions` for an ACP harness's reasoning effort (its `thought_level` config option). */
export const ACP_OPTION_EFFORT = "effort";

const isThoughtLevel = (o: Json) => str(o, "category") === "thought_level";

type Choice = { id: string; label: string; isDefault?: boolean };

/**
 * A model's reasoning efforts: its own, where the harness lists them per model (Grok's `reasoningEfforts` in the
 * `models` field), or else the `thought_level` config option's values, which belong to the current model.
 */
function effortsFrom(response: Json | undefined): (modelId: string) => Choice[] {
  const perModel = new Map<string, Choice[]>();
  for (const m of list(obj(response, "models"), "availableModels").filter(isObject)) {
    const id = str(m, "modelId");
    const meta = obj(m, "_meta");
    if (!id || !meta || meta.supportsReasoningEffort === false) continue;
    const choices = list(meta, "reasoningEfforts")
      .filter(isObject)
      .flatMap((e): Choice[] => {
        const value = str(e, "value") ?? str(e, "id");
        if (!value) return [];
        return [
          { id: value, label: str(e, "label") ?? value, ...(e.default === true ? { isDefault: true } : {}) },
        ];
      });
    if (choices.length > 0) perModel.set(id, choices);
  }
  const option = list(response, "configOptions").filter(isObject).find(isThoughtLevel);
  const current = option ? str(option, "currentValue") : undefined;
  const shared: Choice[] = option
    ? list(option, "options")
        .filter(isObject)
        .flatMap((o) => (Array.isArray(o.options) ? o.options.filter(isObject) : [o]))
        .flatMap((v): Choice[] => {
          const value = str(v, "value");
          if (!value) return [];
          return [
            { id: value, label: str(v, "name") ?? value, ...(value === current ? { isDefault: true } : {}) },
          ];
        })
    : [];
  return (modelId) => perModel.get(modelId) ?? (perModel.size === 0 ? shared : []);
}

/** A model as the harness takes it: Claude Code's full id, with `[1m]` for the 1M context window. */
function harnessModelId(
  entry: HarnessCatalogueEntry,
  model: string,
  options: ModelOptions | undefined,
): string {
  return entry.adapter === "claude-code" ? (claudeModelArg(model, options) ?? model) : model;
}

/**
 * The models a `session/new` (or resume) answer offers: its model config option, or else the older `models`
 * field. A model's one option is its reasoning effort, where the harness has a `thought_level` config option.
 */
export function acpModelsFrom(response: Json | undefined): ReportedModels {
  const canChooseEffort = list(response, "configOptions").filter(isObject).some(isThoughtLevel);
  const efforts = effortsFrom(response);
  const model = (id: string, label: string, description: string | undefined): HarnessModel => {
    const choices = canChooseEffort ? efforts(id) : [];
    return {
      id,
      label,
      ...(description ? { description } : {}),
      options:
        choices.length > 0 ? [{ kind: "select", id: ACP_OPTION_EFFORT, label: "Reasoning", choices }] : [],
    };
  };
  const option = list(response, "configOptions")
    .filter(isObject)
    .find((o) => str(o, "category") === "model" || str(o, "id") === "model");
  if (option) {
    const values = list(option, "options")
      .filter(isObject)
      .flatMap((o) => (Array.isArray(o.options) ? o.options.filter(isObject) : [o]));
    const items = values.flatMap((v): HarnessModel[] => {
      const id = str(v, "value");
      return id ? [model(id, str(v, "name") || id, str(v, "description"))] : [];
    });
    return { items, defaultModel: str(option, "currentValue") ?? null };
  }
  const models = obj(response, "models");
  const items = list(models, "availableModels")
    .filter(isObject)
    .flatMap((m): HarnessModel[] => {
      const id = str(m, "modelId");
      return id ? [model(id, str(m, "name") || id, str(m, "description"))] : [];
    });
  return { items, defaultModel: str(models, "currentModelId") ?? null };
}

/**
 * Whether two permission modes are made real by the same arguments, environment, files and session `_meta`, so
 * neither needs a new process. `_meta` counts because it is only read when a session opens.
 */
function sameLaunchConfig(
  a: AcpProfile["modes"][string] | undefined,
  b: AcpProfile["modes"][string],
): boolean {
  if (!a) return false;
  return (
    JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []) &&
    JSON.stringify(Object.entries(a.env ?? {}).sort()) ===
      JSON.stringify(Object.entries(b.env ?? {}).sort()) &&
    JSON.stringify(a.files ?? []) === JSON.stringify(b.files ?? []) &&
    JSON.stringify(Object.entries(a.sessionMeta ?? {}).sort()) ===
      JSON.stringify(Object.entries(b.sessionMeta ?? {}).sort())
  );
}

/** The ids and values a select config option offers, flat across groups. */
function optionValues(option: Json): string[] {
  return list(option, "options")
    .filter(isObject)
    .flatMap((o) =>
      Array.isArray(o.options) ? o.options.filter(isObject).map((x) => str(x, "value")) : [str(o, "value")],
    )
    .filter((v): v is string => Boolean(v));
}

/** Cursor's `cursor/ask_question`, held until every question in it is answered (or it is skipped or cancelled). */
/** A form elicitation that only asks multiple-choice questions, asked as questions until every one is answered. */
type PendingForm = {
  questions: (FormQuestion & { questionId: string })[];
  content: Json;
  answered: Set<string>;
  resolve(result: Json): void;
};

type PendingQuestions = {
  questions: {
    questionId: string;
    cursorId: string;
    options: { id: string; label: string }[];
    multi: boolean;
  }[];
  answers: Map<string, string[]>;
  resolve(result: Json): void;
};

/**
 * The option ids a person's answer picks: the label of one option, or with `multi` the labels of those picked
 * joined with ", " (as the request panel joins them, job-events.md `question.asked`). Undefined when it names none.
 */
export function pickedOptions(
  options: readonly { id: string; label: string }[],
  answer: string,
  multi: boolean,
): string[] | undefined {
  const text = answer.trim();
  const exact = options.find((o) => o.label === text);
  if (exact) return [exact.id];
  if (!multi) return undefined;
  const joined = `, ${text}, `;
  const picked = options.filter((o) => joined.includes(`, ${o.label}, `)).map((o) => o.id);
  return picked.length ? picked : undefined;
}

/**
 * One of the harness's own sub-agents, announced by `subagent_update` (ACP's sub-agent sessions): a child session on the
 * same connection whose updates and requests carry its own session id (harnesses.md section 2).
 */
interface Child {
  ref: SubagentRef;
  mapper: AcpEventMapper;
  /** Its turn is open in its job: opened by the task it was given, ended when it goes idle. */
  open: boolean;
  /** What the parent says the sub-agent is for (`description`). */
  description?: string;
  /** The task the parent sent it, from the parent's side of the message, for when its own side never comes. */
  prompt?: string;
  /** The text of the message that opened its turn, so the same message from its side isn't said twice. */
  opened?: string;
  /** It can be stopped on its own (`capabilities.cancel`). */
  cancellable: boolean;
  /** The parent's row for the call that runs it, while that is open. */
  launch?: { callId: string; turnId: string | undefined };
}

/**
 * Whether a failed prompt means the harness no longer has the session: it says it has none (`-32002`, "Resource
 * not found"), or its own process died and took the session with it (claude-agent-acp's "The Claude Agent process
 * exited unexpectedly", or a `transport_lost` failure).
 */
export function lostSession(err: unknown): "not_found" | "died" | undefined {
  if (!(err instanceof RequestError)) return undefined;
  if (err.code === -32002) return "not_found";
  if (isObject(err.data) && str(err.data, "errorKind") === "transport_lost") return "died";
  if (/process (exited unexpectedly|died)/i.test(err.message)) return "died";
  return undefined;
}

/** What an idle sub-agent's state says about how its work ended. */
function childOutcome(
  state: Json,
): { stopReason: string; usage?: Json } | { error: { code: number | undefined; message: string } } {
  const reason = str(state, "stopReason") ?? "end_turn";
  if (reason === "error") {
    const error = obj(state, "error");
    return {
      error: {
        code: typeof error?.code === "number" ? error.code : undefined,
        message: str(error, "message") ?? "The sub-agent ended with an error.",
      },
    };
  }
  const usage = obj(state, "usage");
  return { stopReason: reason, ...(usage ? { usage } : {}) };
}

class AcpSession implements HarnessSession {
  resumeRef: string | undefined;
  readonly events = new AsyncQueue<HarnessEvent>();
  private readonly mapper = new AcpEventMapper();
  /** The harness's own sub-agents, by their session id. */
  private readonly children = new Map<string, Child>();
  /** Sub-agents end themselves, also after the job's turn is stopped: the background ones keep running. */
  readonly subagentsOutliveStop = true;
  /** The harness takes a message into a running turn (`_session/steering`, advertised in `initialize._meta`). */
  private steering = false;
  /** Messages steered after the harness could no longer take them into its prompt: sent next, in the same turn. */
  private steered: unknown[][] = [];
  /** Steering requests still waiting for the harness's answer. */
  private steeringNow: Promise<void> = Promise.resolve();
  /** A turn Claude Code started by itself is open (it ends with Claude Code's own `result`). */
  private ownTurn = false;
  /** The harness said TurnPanel's MCP server isn't connected, and no reconnect has put that right yet. */
  private mcpDown = false;
  /** Reconnects tried since TurnPanel's MCP server went down: the first try is announced, a later one only if it works. */
  private mcpTries = 0;
  /** The reconnect running now; prompts wait for it. */
  private reconnecting: Promise<void> | undefined;
  /** What the harness says while a reconnect command runs: kept out of the job, read for its outcome. */
  private quiet: { text: string } | undefined;
  /** The prompt in flight, and whether anything of it has been shown yet. */
  private current: { prompt: unknown[]; shown: boolean } | undefined;
  /** A prompt cancelled before it showed anything, to be sent again once TurnPanel's tools are reconnected. */
  private retryAfterReconnect: unknown[] | undefined;
  /** Claude Code's background tasks, from its raw SDK messages (`acp.claudeSdkMessages`). */
  private readonly claudeTasks: ClaudeTasks | undefined;
  /** Claude Code said it bills the account's extra usage; said once. */
  private billsExtra = false;
  /** When the usage limit Claude Code last said was hit resets. */
  private limitResetsAt: string | undefined;
  private readonly stderr: StderrTail;
  private readonly connection: ClientConnection;
  private readonly permissions = new Map<string, PendingPermission>();
  private readonly elicitations = new Map<string, { resolve(result: Json): void }>();
  /** Questions asked as a form (Claude Code's AskUserQuestion, Codex's request_user_input), by each question's id. */
  private readonly forms = new Map<string, PendingForm>();
  /** Cursor's questions waiting for a person, by each question's id (several share one request). */
  private readonly questions = new Map<string, PendingQuestions>();
  private readonly codexReads = new CodexPublicReads();
  private readGeneration(params: Json) {
    return this.sessionId &&
      params.sessionId === this.sessionId &&
      this.current &&
      this.promptInFlight &&
      this.mapper.turnActive &&
      !this.quiet &&
      !this.closing &&
      !this.cancelAfterPrompt
      ? this.promptGen
      : undefined;
  }
  private sessionId = "";
  private closing = false;
  /**
   * What the session was opened with, to open it again in the same process when the harness loses it: Claude
   * Code's package forgets a session whose Claude Code process died (killed when the space ran out of memory) and
   * answers every later prompt for it with "Resource not found" (-32002).
   */
  private reopenWith:
    | { cwd: string; mcpServers: unknown[]; canResume: boolean; canLoad: boolean; extra: Json }
    | undefined;
  /** The harness lost the session (its own process died): the next prompt opens it again first. */
  private sessionLost = false;
  private modelOptions: ModelOptions | undefined;
  /** A stop that came while the prompt was still being sent, to be delivered right after it. */
  private cancelAfterPrompt = false;
  private promptInFlight = false;
  /**
   * Counts the prompts sent. A prompt that a later one took over (`acp.steerByPrompt`: a message sent mid-turn as
   * another prompt) answers with an earlier count, and that answer doesn't end the turn.
   */
  private promptGen = 0;
  /** A prompt sent to take the turn over whose predecessor hasn't answered yet: that prompt's count. */
  private handingOverFrom: number | undefined;
  /**
   * TurnPanel's starting instructions (the space's instruction files and its rules), sent ahead of the first
   * prompt of a new session: ACP has no system prompt of its own. A resumed session already has them.
   */
  private startingInstructions: string | undefined;
  /** How many messages of the job's transcript this session took in, ahead of its first message. */
  continuedFrom: number | undefined;
  private configOptions: Json[] = [];
  /** Commands a person allowed for the rest of the job (TurnPanel's own "always", `acp.jobAlways`). */
  private readonly allowedInJob = new Set<string>();
  /** The settings being changed now, at TurnPanel's asking. */
  private readonly settingNow = new Set<string>();
  private legacyModels: string[] = [];
  private model: string | undefined;
  private permissionMode: string;
  /**
   * Switched to a mode that never asks while this process was started in one that does: the session allows each
   * call itself until the process is replaced after the turn.
   */
  private allowEverything = false;
  /** Cursor's to-do list as its `cursor/update_todos` requests have built it, by id in the order first seen. */
  private readonly todos = new Map<string, { content: string; status: string }>();
  private commands: HarnessCommand[] = [];
  /** The session modes the harness advertised, and the one in use, from `session/new` or a resume. */
  private modes: { available: string[]; current: string | undefined } | undefined;
  private sessionMode: string | undefined;
  /** The permission mode's `_meta` for opening the session; fixed for the process (sameLaunchConfig). */
  private readonly sessionMeta: Record<string, unknown> | undefined;

  constructor(
    private readonly process: HarnessProcess,
    private readonly options: AcpAdapterOptions,
    private readonly profile: AcpProfile,
    private readonly job: JobLaunch,
    mode: AcpProfile["modes"][string],
  ) {
    this.model = job.model;
    this.modelOptions = job.modelOptions;
    this.permissionMode = job.permissionMode;
    this.sessionMode = mode.sessionMode;
    this.sessionMeta = mode.sessionMeta;
    this.allowEverything = mode.allowAll === true;
    this.stderr = new StderrTail(process.stderr);
    if (profile.claudeSdkMessages) {
      this.claudeTasks = new ClaudeTasks((callId) => {
        const input = this.mapper.known(callId)?.rawInput;
        return isObject(input) ? str(input, "command") : undefined;
      });
    }
    const raw = (params: unknown): Json => (isObject(params) ? params : {});
    const refuse = (method: string) => () => {
      throw RequestError.methodNotFound(method);
    };
    const app = client({ name: "turnpanel" })
      // The SDK validates typed handlers' params and drops or rejects what it doesn't know; an identity
      // parser keeps the raw frame, so a harness with an extra field or a new option kind still gets an answer.
      .onRequest(methods.client.session.requestPermission, raw, (ctx) => this.permission(ctx.params))
      // Not advertised, and still refused out loud: some harnesses call them as an editor hint, and the
      // SDK must never answer an unhandled file write with a made-up success (docs/spikes/acp.md §5).
      .onRequest(methods.client.fs.writeTextFile, refuse(methods.client.fs.writeTextFile))
      .onRequest(methods.client.fs.readTextFile, refuse(methods.client.fs.readTextFile))
      .onRequest(methods.client.terminal.create, refuse(methods.client.terminal.create))
      .onRequest(methods.client.terminal.output, refuse(methods.client.terminal.output))
      .onRequest(methods.client.terminal.release, refuse(methods.client.terminal.release))
      .onRequest(methods.client.terminal.waitForExit, refuse(methods.client.terminal.waitForExit))
      .onRequest(methods.client.terminal.kill, refuse(methods.client.terminal.kill))
      .onRequest(methods.client.elicitation.create, raw, (ctx) => this.elicit(ctx.params) as never)
      // Extensions arrive as requests with names of their own (Cursor's `cursor/...`) and wait for an answer.
      .onRequest("*", (ctx) => {
        if (ctx.method === "cursor/update_todos") {
          this.updateTodos(raw(ctx.params));
          return {} as never;
        }
        if (ctx.method === "cursor/ask_question") return this.askQuestion(raw(ctx.params)) as never;
        this.events.push({
          kind: "notice",
          data: {
            level: "warning",
            code: "unsupported_request",
            text: `The harness asked for something TurnPanel can't provide (${ctx.method}), so it was declined.`,
          },
        });
        throw RequestError.methodNotFound(ctx.method);
      })
      .onNotification("*", (ctx) => {
        if (ctx.method === "_claude/sdkMessage" && this.profile.claudeSdkMessages) {
          this.claudeMessage(raw(ctx.params));
          return;
        }
        // ACP extension notifications (`_x.ai/...`) are a harness's own UI state; a client ignores those it doesn't know.
        // Tools and Usage read account status separately. Prompt errors still report actual limits.
        if (ctx.method.startsWith("_") || QUIET_NOTIFICATIONS.has(ctx.method)) return;
        this.events.push({
          kind: "notice",
          data: {
            level: "info",
            code: "unmapped_event",
            text: `The harness sent an event this version of TurnPanel doesn't show: ${ctx.method}`,
          },
        });
      });
    this.connection = app.connect(streamOf(process, (params) => this.update(params)));
    void this.watch();
  }

  /** Ends the event stream when the process does, with the harness's last words if it crashed. */
  private async watch(): Promise<void> {
    const exit = await this.process.exited;
    await this.connection.closed.catch(() => {});
    if (this.closing || exit.code === 0) {
      this.events.close();
      return;
    }
    const tail = this.stderr.text();
    this.events.close(
      new Error(
        `${this.options.entry.label} stopped unexpectedly (${exit.signal ?? `exit code ${exit.code}`})${tail ? `: ${tail}` : "."}`,
      ),
    );
  }

  private request(method: string, params: unknown): Promise<Json> {
    return this.connection.agent.request(method, params) as Promise<Json>;
  }

  async ready(timeoutMs: number): Promise<void> {
    const label = this.options.entry.label;
    try {
      await withTimeout(this.handshake(), timeoutMs, `${label} didn't start in time.`);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // Give a process that is dying a moment to finish its last words.
      await Promise.race([this.process.exited, new Promise((resolve) => setTimeout(resolve, 300))]).catch(
        () => {},
      );
      // The error names what failed; the stderr tail is the harness's own logging, often only timings, so it comes
      // after and never in place of it.
      const reason = err instanceof Error ? err.message : "";
      const tail = this.stderr.text();
      const detail = [reason, tail && tail !== reason ? `Its output: ${tail}` : ""]
        .filter(Boolean)
        .join("\n");
      throw new ApiError("unavailable", `${label} didn't start: ${detail || "no output"}`);
    }
  }

  private mcpServers(): unknown[] {
    // The launch config names it (`acp.mcpTokenEnv`), so its token stays out of every request and file.
    if (this.profile.mcpTokenEnv || this.job.backgroundCompletion) return [];
    return [
      {
        type: "http",
        name: MCP_SERVER_NAME,
        url: this.profile.mcpTools === "core" ? coreToolsUrl(this.job.mcp.url) : this.job.mcp.url,
        headers: [{ name: "Authorization", value: `Bearer ${this.job.mcp.token}` }],
      },
    ];
  }

  private async handshake(): Promise<void> {
    const init = await this.request("initialize", {
      protocolVersion: 1,
      // No fs and no terminal: files and commands are the harness's own, inside the VM. Compaction updates are wanted.
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { compaction: {}, notices: {} },
        // MCP elicitation passed on by the harness: a form or a link, shown to the person (job-events.md).
        elicitation: { form: {}, url: {} },
        // The harness's own sub-agents as child sessions (ACP's sub-agents RFD), each recorded as a child job.
        subagents: {},
      },
      clientInfo: { name: "turnpanel", title: "TurnPanel", version: "2.0.0" },
    });
    const caps = obj(init, "agentCapabilities");
    const sessionCaps = obj(caps, "sessionCapabilities");
    const authMethods = list(init, "authMethods").filter(isObject);
    this.steering = obj(obj(init, "_meta"), "steering")?.supported === true;

    const cwd = this.job.workdir;
    const mcpServers = this.mcpServers();
    // The space's apps and skills sit outside the working folder; a harness that limits itself to it is told of them.
    const dirs = sessionCaps?.additionalDirectories && this.job.spaceDirs?.length ? this.job.spaceDirs : [];
    // TurnPanel's instructions for the job (the project's instruction files, its rules): appended to the harness's own
    // system prompt where it takes one (ACP's `systemPrompt`), for every session it opens or resumes, so they last
    // through compaction; else ahead of the first message of a new session.
    const project = this.job.backgroundCompletion ? "" : await this.projectInstructions();
    const guidance = [...(project ? [project] : []), ...(this.job.guidance ?? [])].filter((g) => g.trim());
    const asSystem = sessionCaps?.systemPrompt !== undefined && guidance.length > 0;
    const extra: Json = {
      ...(dirs.length > 0 ? { additionalDirectories: dirs } : {}),
      ...(asSystem
        ? { systemPrompt: { mode: "append", content: [{ type: "text", text: guidance.join("\n\n") }] } }
        : {}),
    };
    let response: Json | undefined;
    this.reopenWith = {
      cwd,
      mcpServers,
      canResume: Boolean(sessionCaps?.resume),
      canLoad: caps?.loadSession === true,
      extra,
    };
    const resume = this.job.resumeFrom;
    if (resume) {
      response = await this.resume(
        resume,
        cwd,
        mcpServers,
        Boolean(sessionCaps?.resume),
        caps?.loadSession === true,
        extra,
      );
    }
    if (!response) {
      response = await this.withAuth(authMethods, () =>
        this.request("session/new", { cwd, mcpServers, ...extra, ...this.meta() }),
      );
      this.sessionId = str(response, "sessionId") ?? "";
      // A job with a transcript but no session of this harness's own (taken over, or imported) starts from it.
      const history = historyFor(this.job);
      const starting = [
        ...(guidance.length > 0 && !asSystem
          ? [`<turnpanel-instructions>\n${guidance.join("\n\n")}\n</turnpanel-instructions>`]
          : []),
        ...(history ? [transcriptPreamble(history)] : []),
      ];
      if (history) this.continuedFrom = history.length;
      if (starting.length > 0) this.startingInstructions = starting.join("\n\n");
    }
    if (!this.sessionId) throw new Error("The harness didn't say which session it started.");
    this.resumeRef = this.sessionId;
    await this.configure(response);
  }

  /** Takes in what an opened or resumed session offers, and puts the job's mode, model and effort on it. */
  private async configure(response: Json): Promise<void> {
    this.configOptions = list(response, "configOptions").filter(isObject);
    this.legacyModels = list(obj(response, "models"), "availableModels")
      .filter(isObject)
      .map((m) => str(m, "modelId"))
      .filter((m): m is string => Boolean(m));
    // A harness with a protocol of its own lists its models its own way (harnesses.models); its ACP package's
    // shorter list (Claude Code's aliases) would replace them.
    if (this.options.entry.adapter === "acp")
      this.options.reportModels?.(this.job.spaceId, this.options.entry.id, acpModelsFrom(response));
    await this.applyMode(response);
    if (this.model && this.model !== HARNESS_DEFAULT_MODEL)
      await this.applyModel(this.modelId(this.model, this.modelOptions));
    await this.applyEffort(this.modelOptions);
  }

  /**
   * Opens the job's session again in this process after the harness lost it: resumed from the harness's own
   * record of the conversation, or else a new session (`resume` says so in the job).
   */
  private async reopen(): Promise<void> {
    const w = this.reopenWith;
    if (!w) throw new Error("The session was never opened.");
    const label = this.options.entry.label;
    const before = this.sessionId;
    let response = await this.resume(before, w.cwd, w.mcpServers, w.canResume, w.canLoad, w.extra);
    if (!response) {
      response = await this.request("session/new", {
        cwd: w.cwd,
        mcpServers: w.mcpServers,
        ...w.extra,
        ...this.meta(),
      });
      this.sessionId = str(response, "sessionId") ?? "";
      if (!this.sessionId) throw new Error(`${label} didn't say which session it started.`);
      this.resumeRef = this.sessionId;
    }
    this.sessionLost = false;
    await this.configure(response);
    this.options.log?.(
      `${label} lost session ${before} of job ${this.job.jobId}; opened ${this.sessionId === before ? "it again" : `session ${this.sessionId} instead`}.`,
    );
  }

  private async resume(
    id: string,
    cwd: string,
    mcpServers: unknown[],
    canResume: boolean,
    canLoad: boolean,
    extra: Json,
  ): Promise<Json | undefined> {
    const attempts: ("resume" | "load")[] = [
      ...(canResume ? (["resume"] as const) : []),
      ...(canLoad ? (["load"] as const) : []),
    ];
    for (const how of attempts) {
      try {
        if (how === "load") this.mapper.replaying = true; // session/load replays the history as updates
        const response = await this.request(how === "resume" ? "session/resume" : "session/load", {
          sessionId: id,
          cwd,
          mcpServers,
          ...extra,
          ...this.meta(),
        });
        this.sessionId = id;
        return response;
      } catch (err) {
        if (err instanceof RequestError && err.code === -32000) throw this.authError();
      } finally {
        // The replay arrives before the load answers; once it has, updates are live again.
        this.mapper.replaying = false;
      }
    }
    this.events.push({
      kind: "notice",
      data: {
        level: "warning",
        code: "session_not_resumed",
        text: `${this.options.entry.label} couldn't find the earlier conversation, so this continues in a new one without its history.`,
      },
    });
    return undefined;
  }

  /**
   * The project's instruction files, for a harness started with its project config off: in each folder from the root
   * down to the job's, the first of the profile's names that exists, read as the job's user.
   */
  private async projectInstructions(): Promise<string | undefined> {
    const names = this.profile.projectInstructions ?? [];
    if (names.length === 0) return undefined;
    const read = async (path: string): Promise<string | undefined> => {
      try {
        const bytes = this.options.readFile
          ? await this.options.readFile(path)
          : await this.job.launcher.readFile?.({ user: this.job.user, path });
        return bytes ? new TextDecoder().decode(bytes) : undefined;
      } catch {
        return undefined;
      }
    };
    const files: { path: string; text: string }[] = [];
    const { join } = pathFlavour(this.job.workdir);
    for (const folder of foldersDownTo(this.job.workdir)) {
      for (const name of names) {
        const path = join(folder, name);
        const text = await read(path);
        if (text?.trim()) {
          files.push({ path, text });
          break;
        }
      }
    }
    return instructionsGuidance(PROJECT_INSTRUCTIONS_HEADING, files);
  }

  private meta(): { _meta?: Record<string, unknown> } {
    if (!this.profile.claudeSdkMessages) return this.sessionMeta ? { _meta: this.sessionMeta } : {};
    // Claude Code's own messages for what claude-agent-acp keeps for JetBrains' client (claude-sdk.ts).
    const claudeCode = obj(this.sessionMeta, "claudeCode") ?? {};
    if (this.job.backgroundCompletion)
      return {
        _meta: {
          claudeCode: {
            options: { settingSources: [], strictMcpConfig: true, tools: [], disallowedTools: ["*"] },
          },
        },
      };
    return {
      _meta: { ...this.sessionMeta, claudeCode: { ...claudeCode, emitRawSDKMessages: CLAUDE_SDK_MESSAGES } },
    };
  }

  private authError(): ApiError {
    return new ApiError(
      "unavailable",
      `${this.options.entry.label} isn't signed in for you in this space. Sign in from the Tools page, then send your message again.`,
      { reason: "auth_required" },
    );
  }

  /** Authenticates with the entry's browser-free method when the harness asks for it; otherwise says to sign in. */
  private async withAuth(methodsOffered: Json[], run: () => Promise<Json>): Promise<Json> {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof RequestError) || err.code !== -32000) throw err;
      const wanted = this.profile.authMethodId;
      if (!wanted || !methodsOffered.some((m) => str(m, "id") === wanted)) throw this.authError();
      // Codex already checked its account. Its advertised API-key method still needs a delivered key.
      if (
        this.options.entry.id === "codex" &&
        wanted === "api-key" &&
        !this.job.env.CODEX_API_KEY?.trim() &&
        !this.job.env.OPENAI_API_KEY?.trim()
      )
        throw this.authError();
      await this.request("authenticate", { methodId: wanted });
      return run();
    }
  }

  /** Selects the session mode that goes with the permission mode, where the harness has one. */
  private async applyMode(response: Json): Promise<void> {
    const modes = obj(response, "modes");
    if (modes) {
      this.modes = {
        available: list(modes, "availableModes")
          .filter(isObject)
          .map((m) => str(m, "id"))
          .filter((m): m is string => Boolean(m)),
        current: str(modes, "currentModeId"),
      };
    }
    await this.selectMode();
  }

  private async selectMode(): Promise<void> {
    const wanted = this.sessionMode;
    if (!wanted) return;
    if (this.modes?.available.includes(wanted)) {
      if (this.modes.current !== wanted) {
        this.mapper.selectedMode = wanted;
        // A harness that also lists its mode as a config option confirms that change too, maybe before it answers.
        const option = this.configOptions.find(
          (o) => str(o, "category") === "mode" || str(o, "id") === "mode",
        );
        await this.setting(option, wanted, () =>
          this.request("session/set_mode", { sessionId: this.sessionId, modeId: wanted }),
        );
        this.modes.current = wanted;
      }
      return;
    }
    const option = this.configOptions.find((o) => str(o, "id") === "mode" || str(o, "category") === "mode");
    if (option && optionValues(option).includes(wanted)) {
      if (str(option, "currentValue") !== wanted) {
        await this.setting(option, wanted, () =>
          this.request("session/set_config_option", {
            sessionId: this.sessionId,
            configId: str(option, "id"),
            value: wanted,
          }),
        );
      }
    }
    // A harness with neither is held to the mode by its launch config alone.
  }

  /**
   * A mode whose launch config (environment and files) is the same as the current one's switches inside the
   * session with `session/set_mode` where the harness advertises modes. One with other launch config needs a new
   * process, so the job service ends this one after the turn and the next turn resumes in a process started in it.
   */
  async setPermissionMode(mode: string): Promise<PermissionSwitch> {
    const next = this.profile.modes[mode];
    if (!next) {
      throw new ApiError("invalid_input", `${this.options.entry.label} has no permission mode "${mode}".`);
    }
    const target = this.options.entry.permissionModes.find((m) => m.id === mode);
    if (!sameLaunchConfig(this.profile.modes[this.permissionMode], next)) {
      // A mode TurnPanel makes real by allowing requests itself (`autoApprove`) is held by the job service, which
      // records each one; here only a native mode is bridged until its process takes over.
      this.allowEverything = target?.risk === "high" && !target.autoApprove;
      return target?.risk === "high" ? "now_then_restart" : "restart";
    }
    this.allowEverything = false;
    const before = this.sessionMode;
    this.sessionMode = next.sessionMode;
    try {
      await this.selectMode();
    } catch (err) {
      this.sessionMode = before;
      throw new ApiError(
        "conflict",
        err instanceof Error ? err.message : `${this.options.entry.label} couldn't change its mode.`,
      );
    }
    this.permissionMode = mode;
    return "now";
  }

  /** The model as the harness takes it: Claude Code's 1M context window is a `[1m]` on its id (claude-code/models.ts). */
  private modelId(model: string, options: ModelOptions | undefined): string {
    return harnessModelId(this.options.entry, model, options);
  }

  private async applyModel(model: string): Promise<void> {
    const option = this.configOptions.find((o) => str(o, "category") === "model" || str(o, "id") === "model");
    if (option) {
      if (!optionValues(option).includes(model) && !this.profile.anyModelId) {
        throw new ApiError(
          "invalid_input",
          `${this.options.entry.label} doesn't offer the model "${model}". Choose one of its own models.`,
        );
      }
      if (str(option, "currentValue") !== model) {
        const response = await this.setting(option, model, () =>
          this.request("session/set_config_option", {
            sessionId: this.sessionId,
            configId: str(option, "id"),
            value: model,
          }),
        ).catch((err: unknown) => {
          // A harness that resolves ids itself (anyModelId) refuses one it can't as invalid params.
          if (err instanceof RequestError && err.code === -32602 && this.profile.anyModelId) {
            throw new ApiError(
              "invalid_input",
              `${this.options.entry.label} doesn't offer the model "${model}". Choose one of its own models.`,
            );
          }
          throw err;
        });
        // The answer is the whole list, which may now offer the new model's efforts.
        const updated = list(response, "configOptions").filter(isObject);
        if (updated.length > 0) this.configOptions = updated;
      }
      return;
    }
    if (this.legacyModels.length > 0) {
      if (!this.legacyModels.includes(model)) {
        throw new ApiError(
          "invalid_input",
          `${this.options.entry.label} doesn't offer the model "${model}". Choose one of its own models.`,
        );
      }
      await this.request("session/set_model", { sessionId: this.sessionId, modelId: model });
      return;
    }
    throw new ApiError(
      "conflict",
      `${this.options.entry.label} doesn't let TurnPanel choose its model. Choose it inside the harness.`,
    );
  }

  /** Sets a select config option the harness has, by id, when it isn't set to that already. */
  private async setOption(id: string, value: string): Promise<void> {
    const option = this.configOptions.find((o) => str(o, "id") === id);
    if (!option || str(option, "currentValue") === value || !optionValues(option).includes(value)) return;
    await this.setting(option, value, () =>
      this.request("session/set_config_option", { sessionId: this.sessionId, configId: id, value }),
    );
  }

  /**
   * Changes one of the harness's settings. The option holds the new value while it is asked for: the harness may say
   * the setting changed before it answers, and a change TurnPanel asked for is no news.
   */
  private async setting<T>(option: Json | undefined, value: string, ask: () => Promise<T>): Promise<T> {
    const before = option?.currentValue;
    const id = str(option, "id");
    if (option) option.currentValue = value;
    if (id) this.settingNow.add(id);
    try {
      return await ask();
    } catch (err) {
      if (option) option.currentValue = before;
      throw err;
    } finally {
      if (id) this.settingNow.delete(id);
    }
  }

  /**
   * Selects the chosen reasoning effort with the harness's `thought_level` config option. Nothing chosen: the harness's
   * own. Claude Code's options as its models list them (claude-code/models.ts) map onto claude-agent-acp's own: fast
   * mode is its `fast` option, and the `ultracode` effort its `ultracode` option at the highest effort.
   */
  private async applyEffort(options: ModelOptions | undefined): Promise<void> {
    if (typeof options?.fastMode === "boolean") await this.setOption("fast", options.fastMode ? "on" : "off");
    let wanted = options?.[ACP_OPTION_EFFORT];
    if (typeof wanted !== "string") return;
    if (this.configOptions.some((o) => str(o, "id") === "ultracode")) {
      await this.setOption("ultracode", wanted === "ultracode" ? "on" : "off");
      if (wanted === "ultracode") wanted = "xhigh";
    }
    const option = this.configOptions.find(isThoughtLevel);
    if (!option) return;
    if (!optionValues(option).includes(wanted)) {
      throw new ApiError(
        "invalid_input",
        `${this.options.entry.label} doesn't offer the reasoning effort "${wanted}" for this model.`,
      );
    }
    if (str(option, "currentValue") === wanted) return;
    await this.setting(option, wanted, () =>
      this.request("session/set_config_option", {
        sessionId: this.sessionId,
        configId: str(option, "id"),
        value: wanted,
      }),
    );
  }

  private update(params: Json): void {
    const update = obj(params, "update");
    if (!update) return;
    if (this.options.entry.id === "codex") this.codexReads.observe(update, this.readGeneration(params));
    // The job service already records a deliberate switch. Retain all other Codex notices.
    if (
      this.options.entry.id === "codex" &&
      this.model &&
      this.model !== HARNESS_DEFAULT_MODEL &&
      str(update, "sessionUpdate") === "notice" &&
      str(update, "severity") === "warning" &&
      /^This session was recorded with model `[^`]+` but is resuming with `[^`]+`\./.test(
        str(update, "title") ?? "",
      )
    )
      return;
    const from = str(params, "sessionId");
    if (from && from !== this.sessionId) {
      // A sub-agent's own session; one never announced is no session of this job's.
      const child = this.children.get(from);
      if (child) this.childUpdate(child, update);
      return;
    }
    // A reconnect TurnPanel runs by itself: its answer is read, and nothing of it reaches the job.
    if (this.quiet) {
      const content = update.content;
      if (str(update, "sessionUpdate") === "agent_message_chunk" && isObject(content))
        this.quiet.text += str(content, "text") ?? "";
      return;
    }
    const mcpFailure = mcpServerFailure(update);
    if (mcpFailure) {
      this.mcpFailed(mcpFailure);
      return;
    }
    if (this.current && SHOWN.has(str(update, "sessionUpdate") ?? "")) this.current.shown = true;
    switch (str(update, "sessionUpdate")) {
      case "subagent_update":
        this.subagentUpdate(undefined, update);
        return;
      case "session_message":
        this.sessionMessage(undefined, update);
        return;
    }
    this.sessionRefs(update);
    // Claude Code's own turn (woken by a wake-up or a background task): its output opens one, its `result` ends it.
    if (
      this.profile.claudeSdkMessages &&
      !this.mapper.turnActive &&
      !this.promptInFlight &&
      OWN_TURN.has(str(update, "sessionUpdate") ?? "")
    ) {
      this.openOwnTurn();
    }
    // A Bash call that went to the background says where its output goes, which is how it can be stopped.
    if (this.claudeTasks && typeof update.rawOutput === "string")
      this.claudeTasks.backgrounded(update.rawOutput);
    // A ScheduleWakeup that succeeded schedules the next wake-up.
    if (this.claudeTasks && str(update, "status") === "completed") {
      const callId = str(update, "toolCallId") ?? "";
      const known = this.mapper.known(callId);
      if (known?.name === "ScheduleWakeup" && isObject(known.rawInput))
        this.push(this.claudeTasks.wakeup(callId, known.rawInput));
    }
    // The agent's slash commands (harnesses.md section 10), also while a resumed session replays its history. A
    // harness whose commands TurnPanel escapes can't run them from a message, so it lists none.
    if (str(update, "sessionUpdate") === "config_option_update") {
      // The whole list again. Only a value TurnPanel didn't set is news (a harness confirms each change it was asked for).
      const next = list(update, "configOptions").filter(isObject);
      const changed = next.some((o) => {
        // A harness may name the value it was given its own way (a model alias); the one asked for is no news.
        if (this.settingNow.has(str(o, "id") ?? "")) return false;
        const before = this.configOptions.find((b) => str(b, "id") === str(o, "id"));
        return before !== undefined && str(before, "currentValue") !== str(o, "currentValue");
      });
      if (next.length > 0) this.configOptions = next;
      if (!changed) return;
    }
    if (str(update, "sessionUpdate") === "available_commands_update") {
      if (this.profile.escapeSlashCommands) return;
      const commands = acpCommands(this.options.entry.id, update);
      if (sameCommands(commands, this.commands)) return;
      this.commands = commands;
      this.events.push({ kind: "commands.available", data: { commands } });
      return;
    }
    for (const d of this.mapper.map(update)) this.events.push(d);
  }

  private push(drafts: readonly HarnessEvent[], subagent?: SubagentRef): void {
    for (const d of drafts) this.events.push(subagent ? { ...d, subagent: { ...subagent } } : d);
  }

  /** Claude Code started a turn by itself, with none of TurnPanel's open (harnesses.md section 2). */
  private openOwnTurn(): void {
    const turnId = newId("turn");
    this.ownTurn = true;
    this.mapper.beginTurn(turnId);
    this.events.push({ kind: "harness.turn_started", turnId, data: {} });
    if (this.claudeTasks) this.push(this.claudeTasks.woke());
  }

  /** Ends the turn Claude Code started by itself, if one is open. */
  private closeOwnTurn(result: Parameters<AcpEventMapper["finish"]>[0]): void {
    if (!this.ownTurn) return;
    this.ownTurn = false;
    this.push(this.mapper.finish(result));
    if (this.mcpDown && this.mcpTries === 0 && !this.promptInFlight) void this.reconnectMcp();
  }

  /**
   * A call that works on a sub-agent (`{ type: "session", sessionId }` content, ACP's sub-agents RFD) is the call that
   * runs it, when no other is known, so its row in the job links to the sub-agent's.
   */
  private sessionRefs(update: Json): void {
    const callId = str(update, "toolCallId");
    if (!callId || !Array.isArray(update.content)) return;
    for (const block of update.content.filter(isObject)) {
      if (block.type !== "session") continue;
      const child = this.children.get(str(block, "sessionId") ?? "");
      if (child && !child.ref.callId) child.ref.callId = callId;
    }
  }

  /**
   * `subagent_update` on a session (the job's own, or a sub-agent's for one it runs): announces a sub-agent, or changes
   * what is known about it. Its work state opens nothing by itself (the task it is given does); `idle` ends its turn.
   */
  private subagentUpdate(parent: Child | undefined, u: Json): void {
    const id = str(u, "sessionId");
    if (!id || id === this.sessionId) return;
    let child = this.children.get(id);
    if (!child) {
      child = {
        ref: { key: id, ...(parent ? { parentKey: parent.ref.key } : {}) },
        mapper: new AcpEventMapper({ child: true }),
        open: false,
        cancellable: false,
      };
      this.children.set(id, child);
    }
    if ("title" in u) {
      const title = str(u, "title");
      if (title) child.ref.title = title;
      else delete child.ref.title;
    }
    if ("description" in u) child.description = str(u, "description");
    if ("capabilities" in u) child.cancellable = isObject(obj(u, "capabilities")?.cancel);
    const state = obj(u, "state");
    if (str(state, "state") === "idle" && state) this.endChild(child, state);
  }

  /**
   * A message between sessions (`session_message`): a task a session gives a sub-agent, or a sub-agent's answer. The
   * sub-agent's side of its task opens its turn; the sender's side is the call that runs it, a row in the sender's
   * transcript that links to the sub-agent's job. The answer itself is the sub-agent's job's to show.
   */
  private sessionMessage(on: Child | undefined, u: Json): void {
    const recipient = this.children.get(str(u, "recipientSessionId") ?? "");
    const text = (Array.isArray(u.content) ? u.content : [])
      .filter(isObject)
      .map((b) => (b.type === "text" ? (str(b, "text") ?? "") : ""))
      .join("")
      .trim();
    const messageId = str(u, "messageId");
    const sender = this.children.get(str(u, "senderSessionId") ?? "");
    if (recipient && recipient === on) {
      // The sub-agent's own side of its task: what it was asked.
      if (recipient.open && text && recipient.opened === text) return;
      this.openChild(recipient, text || undefined);
      return;
    }
    if (recipient && recipient !== on) {
      // The sender's side of a task for a sub-agent: the call that runs it.
      if (text) recipient.prompt = text;
      if (messageId && !recipient.ref.callId) recipient.ref.callId = messageId;
      this.openChild(recipient, text || undefined);
      this.startLaunch(recipient, on, text);
      return;
    }
    if (sender && sender !== on) {
      // A sub-agent's answer, on the session that sent it its task: the call that ran it is done.
      this.endLaunch(sender, "ok");
    }
  }

  /** The sender's row for the call that runs a sub-agent, before anything else of the call is said. */
  private startLaunch(child: Child, sender: Child | undefined, text: string): void {
    const callId = child.ref.callId;
    if (!callId || child.launch) return;
    const mapper = sender?.mapper ?? this.mapper;
    const turnId = mapper.currentTurn;
    child.launch = { callId, turnId };
    this.push(
      [
        {
          kind: "tool.started",
          ...(turnId ? { turnId } : {}),
          data: {
            callId,
            name: "Agent",
            title: child.ref.title ?? child.description ?? "Sub-agent",
            category: "other",
            input: {
              ...(child.description ? { description: child.description } : {}),
              ...(text ? { prompt: text } : {}),
            },
          },
        },
      ],
      sender?.ref,
    );
  }

  private endLaunch(child: Child, status: "ok" | "error" | "cancelled"): void {
    const launch = child.launch;
    if (!launch) return;
    child.launch = undefined;
    const sender = child.ref.parentKey ? this.children.get(child.ref.parentKey) : undefined;
    // A turn that already ended keeps the row as it was when it ended; one still running says how the call ended.
    const turnId = (sender?.mapper ?? this.mapper).currentTurn ?? launch.turnId;
    this.push(
      [{ kind: "tool.ended", ...(turnId ? { turnId } : {}), data: { callId: launch.callId, status } }],
      sender?.ref,
    );
  }

  /** Opens a sub-agent's turn, with the task it was given (or what its parent says it is for). */
  private openChild(child: Child, text?: string): void {
    if (child.open) {
      // A further message to a sub-agent that is working: it reads it in the turn it is in.
      if (text && text !== child.opened) {
        child.opened = text;
        this.push(
          [{ kind: "message.user", data: { messageId: newId("message"), text, attachments: [] } }],
          child.ref,
        );
      }
      return;
    }
    child.open = true;
    const task = text ?? child.prompt;
    child.opened = task;
    child.mapper.beginTurn(newId("turn"));
    // Codex's newer sub-agents (multi_agent_v2) get their task encrypted, so nobody but the model can read it. Its
    // name or role is no message from anyone: the turn opens with a note instead of a made-up message.
    this.push(
      [
        task
          ? { kind: "message.user", data: { messageId: newId("message"), text: task, attachments: [] } }
          : {
              kind: "notice",
              data: {
                level: "info",
                code: "subagent_task_hidden",
                text: `${this.options.entry.label} didn't share the message it sent this sub-agent.`,
              },
            },
      ],
      child.ref,
    );
  }

  /** A sub-agent went idle: what it was saying ends, its open calls settle, and its turn ends as its state says. */
  private endChild(child: Child, state: Json): void {
    if (!child.open) this.openChild(child);
    child.open = false;
    child.opened = undefined;
    // Nobody is left to answer what it was waiting on.
    for (const [id, p] of this.permissions) {
      if (p.child !== child.ref.key) continue;
      this.permissions.delete(id);
      p.resolve(undefined);
    }
    const outcome = childOutcome(state);
    // A sub-agent stopped by a usage limit says so as a turn's prompt would, so its job waits for the reset.
    if ("error" in outcome) {
      const failure = this.failureOfData(obj(obj(state, "error"), "data"), outcome.error.message);
      if (failure) Object.assign(outcome.error, { failure });
    }
    const drafts = child.mapper.finish(outcome);
    this.push(drafts, child.ref);
    const ended = drafts.find((d) => d.kind === "turn.ended");
    const how = ended?.kind === "turn.ended" ? ended.data.outcome : "done";
    this.endLaunch(child, how === "done" ? "ok" : how === "stopped" ? "cancelled" : "error");
  }

  /**
   * The model a sub-agent's settings name, kept on its ref so its job shows the model it really runs on. Claude Code
   * names its sub-agents' models by alias (`opus`, `inherit`), not as TurnPanel's model ids, so its are left out.
   */
  private childModel(child: Child, update: Json): void {
    if (this.options.entry.adapter === "claude-code") return;
    const option = list(update, "configOptions")
      .filter(isObject)
      .find((o) => str(o, "category") === "model" || str(o, "id") === "model");
    const model = str(option, "currentValue");
    if (model && model !== HARNESS_DEFAULT_MODEL) child.ref.model = model;
  }

  /** An update on a sub-agent's own session. */
  private childUpdate(child: Child, update: Json): void {
    switch (str(update, "sessionUpdate")) {
      case "subagent_update":
        this.subagentUpdate(child, update);
        return;
      case "session_message":
        this.sessionMessage(child, update);
        return;
      // The commands, settings and title of a sub-agent's session are its parent's.
      case "available_commands_update":
      case "session_info_update":
        return;
      case "config_option_update":
        // Its own model, where it runs on one other than its parent's (Codex's spawn_agent `model`).
        this.childModel(child, update);
        return;
    }
    if (SPOKEN.has(str(update, "sessionUpdate") ?? "") && !child.open) this.openChild(child);
    this.sessionRefs(update);
    this.push(child.mapper.map(update), child.ref);
  }

  /**
   * One of Claude Code's own SDK messages (claude-sdk.ts): its background tasks, its predicted next prompt, its usage
   * allowances, and the `result` that ends a turn it started by itself.
   */
  private claudeMessage(params: Json): void {
    if (str(params, "sessionId") && str(params, "sessionId") !== this.sessionId) return;
    if (this.quiet) return;
    const m = obj(params, "message");
    if (!m) return;
    switch (str(m, "type")) {
      case "system":
        if (str(m, "subtype") === "api_retry") {
          this.push([
            {
              kind: "notice",
              data: {
                level: "warning",
                code: "retrying",
                text: `The model request failed, so Claude Code is trying again (attempt ${num(m, "attempt") ?? "?"} of ${num(m, "max_retries") ?? "?"}).`,
              },
            },
          ]);
          return;
        }
        if (this.claudeTasks) this.push(this.claudeTasks.system(m));
        return;
      case "prompt_suggestion": {
        const text = str(m, "suggestion")?.trim();
        if (text) this.push(this.mapper.suggest([text]));
        return;
      }
      case "rate_limit_event": {
        const info = obj(m, "rate_limit_info");
        if (!info) return;
        this.limitResetsAt = str(info, "status") === "rejected" ? rejectedResetsAt(info) : undefined;
        if (info.isUsingOverage === true && !this.billsExtra) {
          this.billsExtra = true;
          this.push([
            {
              kind: "notice",
              data: {
                level: "info",
                code: "bills_extra",
                text: "Claude Code is using this account's extra usage, which is billed.",
              },
            },
          ]);
        }
        const windows = claudeRateLimitUsage(info);
        this.options.log?.(
          `Claude rate_limit_event ${JSON.stringify({ user: this.job.user, status: str(info, "status"), windows })}`,
        );
        this.options.reportUsage?.(
          this.job.user,
          this.options.entry.id,
          windows,
          this.process.usageAccountGeneration,
        );
        return;
      }
      case "result":
        // A result of a prompt TurnPanel sent comes with the prompt's answer; this one ends Claude Code's own turn.
        if (this.promptInFlight || !this.ownTurn) return;
        this.closeOwnTurn(
          m.is_error === true && !/^aborted/.test(str(m, "terminal_reason") ?? "")
            ? {
                error: {
                  code: undefined,
                  message: str(m, "result") ?? "Claude Code ended the turn with an error.",
                  failure: classifyFailure(str(m, "error"), m, this.limitResetsAt),
                },
              }
            : {
                stopReason: /^aborted/.test(str(m, "terminal_reason") ?? "")
                  ? "cancelled"
                  : str(m, "stop_reason") === "refusal"
                    ? "refusal"
                    : "end_turn",
              },
        );
        return;
    }
  }

  /**
   * Cursor sends its to-do list as its own extension, not ACP's `plan` update: the whole list, or with `merge` only
   * the entries that changed. It is shown as the same plan; cancelled entries are left out.
   */
  private updateTodos(params: Json): void {
    if (params.merge !== true) this.todos.clear();
    for (const t of list(params, "todos").filter(isObject)) {
      const id = str(t, "id");
      const content = str(t, "content");
      if (id && content) this.todos.set(id, { content, status: str(t, "status") ?? "pending" });
    }
    const entries = [...this.todos.values()].filter((t) => t.status !== "cancelled");
    for (const d of this.mapper.map({ sessionUpdate: "plan", entries })) this.events.push(d);
  }

  /** A permission request from the harness: held until a person answers (jobs.md §4) or the turn is stopped. */
  private permission(
    params: Json,
  ): Promise<
    { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } } & Record<
      string,
      unknown
    >
  > {
    if (this.job.backgroundCompletion) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const toolCall = obj(params, "toolCall");
    const callId = str(toolCall, "toolCallId") ?? "";
    const approvalId = newId("request");
    // A sub-agent's request: its call is the sub-agent's, and the job's people answer it (jobs.md section 3).
    const child = this.children.get(str(params, "sessionId") ?? "");
    if (child && !child.open) this.openChild(child);
    const mapper = child?.mapper ?? this.mapper;
    const known = mapper.known(callId);
    const name = str(toolCall, "name") ?? known?.name;
    const planned = name === "ExitPlanMode";
    const view: PermissionView = planned
      ? planView(toolCall, known)
      : describePermission(toolCall, known, this.job.workdir);
    const consistent =
      !planned &&
      callId &&
      !view.command &&
      !view.path &&
      !view.diff &&
      [known?.kind, toolCall?.kind].every((k) => k === undefined || k === "other" || k === "fetch") &&
      (!known?.name || toolCall?.name === undefined || known.name === toolCall.name) &&
      (known?.rawInput === undefined ||
        toolCall?.rawInput === undefined ||
        isDeepStrictEqual(known.rawInput, toolCall.rawInput));
    const target =
      this.options.entry.id === "codex"
        ? this.codexReads.consume(callId, params, this.readGeneration(params))
        : !consistent
          ? undefined
          : this.options.entry.id === "cursor" && name === undefined && view.action === "tool"
            ? cursorTarget(toolCall?.rawInput ?? known?.rawInput, toolCall?.content)
            : permissionTarget(name, toolCall?.rawInput);
    const always = ALWAYS_LABEL[view.action];
    const offered = approvalOptions(
      params.options,
      this.profile.keepAllowAlways && !planned,
      this.profile.sessionAlways,
      this.profile.sessionAlwaysLabel,
    );
    let options = offered
      // Leaving a plan "and use auto mode" or "and bypass" picks a mode TurnPanel didn't: only the job's mode decides.
      .filter((o) => !planned || o.kind !== "allow_always")
      .map((o) =>
        o.kind === "allow_always" && always && /^(allow always|always allow)$/i.test(o.label)
          ? { ...o, label: always }
          : planned && o.kind === "allow_once"
            ? { ...o, label: "Approve plan" }
            : planned && o.kind === "reject_once"
              ? { ...o, label: "Keep planning" }
              : o,
      );
    // An "always" the harness would keep in the shared working folder is TurnPanel's to keep instead, for this job.
    const droppedAlways =
      this.profile.jobAlways &&
      list(params, "options").some((o) => isObject(o) && str(o, "kind") === "allow_always") &&
      !options.some((o) => o.kind === "allow_always");
    if (droppedAlways && view.command && options.some((o) => o.kind === "allow_once"))
      options = [
        ...options.filter((o) => o.kind === "allow_once"),
        { id: JOB_ALWAYS, label: "Always allow this command in this job", kind: "allow_always" as const },
        ...options.filter((o) => o.kind !== "allow_once"),
      ];
    // A person's note with a refusal reaches the agent as a message right after it, where the harness can steer.
    if (this.steering)
      options = options.map((o) => (o.kind === "reject_once" ? { ...o, feedback: true } : o));
    // What the call is, said before it is asked about. A call already named keeps its name: Cursor titles the
    // request differently from the call ("turnpanel-apps_list: apps_list" for "turnpanel: apps_list").
    // Its content is the request's (a reason, Cursor's arguments fence), not the call's output.
    if (toolCall) {
      const { title, content: _content, ...rest } = toolCall;
      this.push(
        mapper.map({
          ...rest,
          ...(known || title === undefined ? {} : { title }),
          sessionUpdate: "tool_call_update",
        }),
        child?.ref,
      );
    }
    this.push(mapper.announce(callId), child?.ref);
    const allowOnce = options.find((o) => o.kind === "allow_once");
    const remembered = view.command !== undefined && this.allowedInJob.has(view.command);
    const allow = this.allowEverything || remembered ? allowOnce : undefined;
    if (allow) return Promise.resolve({ outcome: { outcome: "selected", optionId: allow.id } });
    return new Promise((resolve) => {
      this.permissions.set(approvalId, {
        approvalId,
        callId,
        ...(child ? { child: child.ref.key } : {}),
        offered: new Set(options.map((o) => o.id)),
        rejectIds: new Set(options.filter((o) => o.kind.startsWith("reject")).map((o) => o.id)),
        ...(view.command ? { command: view.command } : {}),
        ...(allowOnce ? { allowOnce: allowOnce.id } : {}),
        resolve: (optionId) =>
          resolve(
            optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } },
          ),
      });
      this.push(
        [
          {
            kind: "approval.requested",
            data: {
              approvalId,
              ...(callId ? { callId } : {}),
              ...view,
              ...(target ? { [readTarget]: target } : {}),
              ...(target ||
              permissionTarget(name, known?.rawInput) ||
              permissionTarget(name, toolCall?.rawInput)
                ? { delegatedRead: true as const }
                : {}),
              options,
              ...(planned ? { plan: true } : {}),
            },
          },
        ],
        child?.ref,
      );
    });
  }

  /**
   * An elicitation from the harness (ACP's `elicitation/create`, which carries MCP's form and URL modes): held until
   * a person answers, or answered `cancel` when the turn is stopped. A mode ACP may add later is declined out loud.
   */
  private elicit(params: Json): Promise<Json> {
    if (this.job.backgroundCompletion) return Promise.resolve({ action: "cancel" });
    const mode = str(params, "mode") ?? "form";
    const url = str(params, "url");
    const message = str(params, "message") ?? "";
    const callId = str(params, "toolCallId");
    if (mode !== "form" && !(mode === "url" && url)) {
      this.events.push({
        kind: "notice",
        data: {
          level: "warning",
          code: "unsupported_request",
          text: `The harness asked for input in a way TurnPanel doesn't know yet (${mode}), so it was declined: ${message}`,
        },
      });
      return Promise.resolve({ action: "decline" });
    }
    const asked = mode === "form" ? questionsOfForm(params) : undefined;
    if (asked) return this.askForm(asked, this.children.get(str(params, "sessionId") ?? "")?.ref);
    const elicitationId = newId("request");
    return new Promise((resolve) => {
      this.elicitations.set(elicitationId, { resolve });
      this.events.push({
        kind: "elicitation.requested",
        data: {
          elicitationId,
          server: this.options.entry.label,
          message,
          ...(mode === "url" && url
            ? { mode: "url" as const, url }
            : { mode: "form" as const, requestedSchema: obj(params, "requestedSchema") ?? {} }),
          ...(callId ? { callId } : {}),
        },
      });
    });
  }

  /** Asks a form's questions as questions (job-events.md `question.asked`), answered together. */
  private askForm(asked: FormQuestion[], subagent: SubagentRef | undefined): Promise<Json> {
    return new Promise((resolve) => {
      const questions = asked.map((q) => ({ ...q, questionId: newId("request") }));
      const pending: PendingForm = { questions, content: {}, answered: new Set(), resolve };
      for (const q of questions) this.forms.set(q.questionId, pending);
      const groupId = questions.length > 1 ? questions[0]?.questionId : undefined;
      this.push(
        questions.map((q) => ({
          kind: "question.asked" as const,
          data: {
            questionId: q.questionId,
            text: q.text,
            choices: q.choices.map((c) => c.label),
            ...(q.choices.some((c) => c.description)
              ? { choiceDescriptions: q.choices.map((c) => c.description) }
              : {}),
            allowFreeText: Boolean(q.noteKey),
            ...(q.header ? { header: q.header } : {}),
            ...(q.multi ? { multiSelect: true } : {}),
            ...(groupId ? { groupId } : {}),
          },
        })),
        subagent,
      );
    });
  }

  private settleForm(pending: PendingForm, result: Json): void {
    for (const q of pending.questions) this.forms.delete(q.questionId);
    pending.resolve(result);
  }

  /**
   * Cursor's own question request (`cursor/ask_question`, an ACP extension): each question with its options, one or
   * several to pick (`allowMultiple`), and no typed answer of its own. Held until every question in it is answered,
   * then answered with the ids of the options picked. One with nothing to pick from is skipped at once, so the turn
   * never waits on it.
   */
  private askQuestion(params: Json): Promise<Json> {
    const title = str(params, "title");
    const questions = list(params, "questions")
      .filter(isObject)
      .map((q) => ({
        questionId: newId("request"),
        cursorId: str(q, "id") ?? "",
        text: str(q, "prompt") ?? "",
        options: list(q, "options")
          .filter(isObject)
          .map((o) => ({ id: str(o, "id") ?? "", label: str(o, "label") ?? "" }))
          .filter((o) => o.id && o.label),
        multi: q.allowMultiple === true,
      }))
      .filter((q) => q.cursorId && q.text && q.options.length > 0);
    if (questions.length === 0) {
      this.events.push({
        kind: "notice",
        data: {
          level: "warning",
          code: "unsupported_request",
          text: `${this.options.entry.label} asked a question TurnPanel couldn't show, so it was skipped.`,
        },
      });
      return Promise.resolve({
        outcome: { outcome: "skipped", reason: "The question had no options to show." },
      });
    }
    return new Promise((resolve) => {
      const pending: PendingQuestions = {
        questions: questions.map(({ questionId, cursorId, options, multi }) => ({
          questionId,
          cursorId,
          options,
          multi,
        })),
        answers: new Map(),
        resolve,
      };
      for (const q of questions) this.questions.set(q.questionId, pending);
      for (const q of questions) {
        this.events.push({
          kind: "question.asked",
          data: {
            questionId: q.questionId,
            text: q.text,
            choices: q.options.map((o) => o.label),
            allowFreeText: false,
            ...(q.multi ? { multiSelect: true } : {}),
            ...(title ? { header: title } : {}),
            ...(questions.length > 1 ? { groupId: questions[0]?.questionId ?? "" } : {}),
          },
        });
      }
    });
  }

  /** Settles a question request with `result` and forgets every question in it. */
  private settleQuestions(pending: PendingQuestions, result: Json): void {
    for (const q of pending.questions) this.questions.delete(q.questionId);
    pending.resolve(result);
  }

  /** Answers what waits for a person with `cancel`: nobody is left to answer it. */
  private cancelElicitations(): void {
    for (const pending of new Set(this.forms.values())) this.settleForm(pending, { action: "cancel" });
    for (const e of this.elicitations.values()) e.resolve({ action: "cancel" });
    this.elicitations.clear();
    for (const pending of new Set(this.questions.values()))
      this.settleQuestions(pending, { outcome: { outcome: "cancelled" } });
  }

  private async content(message: UserMessage): Promise<unknown[]> {
    const blocks: unknown[] = [];
    const named: string[] = [];
    for (const a of message.attachments) {
      named.push(`- ${a.path} (${a.name}, ${a.mime})`);
      if (a.mime.startsWith("image/") && a.bytes <= fileTools.FILE_READ_MAX_BYTES && this.options.readFile) {
        const bytes = await this.options.readFile(a.path);
        blocks.push({ type: "image", mimeType: a.mime, data: Buffer.from(bytes).toString("base64") });
      }
    }
    let text = named.length ? `${message.text}\n\nAttached files:\n${named.join("\n")}` : message.text;
    // Grok trims whitespace before it looks for a command, but not a zero-width space.
    if (this.profile.escapeSlashCommands && /^\s*\//.test(text)) text = `​${text}`;
    return [{ type: "text", text }, ...blocks];
  }

  async send(message: UserMessage, turn: { turnId: string; messageId: string }): Promise<void> {
    await this.mcpReady();
    if (this.sessionLost) {
      try {
        await this.reopen();
      } catch (err) {
        throw new ApiError(
          "unavailable",
          `${this.options.entry.label} lost this conversation and couldn't open it again: ${err instanceof Error ? err.message : "no answer"}`,
        );
      }
    }
    message = await this.expandProjectCommand(message);
    const content = await this.content(message);
    // An agent looks for a slash command at the start of the prompt, so a first message that runs one goes first.
    const command = this.commands.some((c) => c.name === parseSlashCommand(message.text)?.name);
    const prompt = this.startingInstructions
      ? command
        ? [...content, { type: "text", text: this.startingInstructions }]
        : [{ type: "text", text: this.startingInstructions }, ...content]
      : content;
    this.startingInstructions = undefined;
    // A turn Claude Code started by itself gives way to the person's.
    this.closeOwnTurn({ stopReason: "end_turn" });
    this.steered = [];
    this.mapper.beginTurn(turn.turnId);
    this.cancelAfterPrompt = false;
    try {
      this.prompt(prompt);
    } catch (err) {
      this.mapper.abandonTurn();
      throw err;
    }
  }

  /**
   * A message that runs one of the project's own Claude Code commands (`/name args`, a name the harness itself
   * doesn't have) is sent as that command's prompt: the harness starts with only the person's own settings, so it
   * doesn't read the project's commands (project-commands.ts, `acp.projectCommands`).
   */
  private async expandProjectCommand(message: UserMessage): Promise<UserMessage> {
    const slash = this.profile.projectCommands ? parseSlashCommand(message.text) : undefined;
    if (!slash) return message;
    if (
      this.commands.some((c) => c.name.toLowerCase() === slash.name.toLowerCase() && c.source !== "project")
    )
      return message;
    const path = projectCommandPath(this.job.workdir, slash.name);
    if (!path) return message;
    let text: string | undefined;
    try {
      const bytes = this.options.readFile
        ? await this.options.readFile(path)
        : await this.job.launcher.readFile?.({ user: this.job.user, path });
      text = bytes ? new TextDecoder().decode(bytes) : undefined;
    } catch {
      text = undefined;
    }
    return text === undefined ? message : { ...message, text: expandProjectCommand(text, slash.args) };
  }

  /** Sends one prompt of the running turn; its answer arrives when the harness is done with it. */
  private prompt(prompt: unknown[], reopened = false, takeover = false): void {
    const previous = { gen: this.promptGen, current: this.current };
    this.promptInFlight = true;
    const gen = ++this.promptGen;
    this.handingOverFrom = takeover ? previous.gen : undefined;
    // Another prompt took the turn over: this one's answer (agy's `end_turn` as it hands over) ends nothing.
    const superseded = () => {
      if (gen === this.promptGen) return false;
      if (this.handingOverFrom === gen) this.handingOverFrom = undefined;
      return true;
    };
    this.current = { prompt, shown: false };
    let pending: Promise<Json>;
    try {
      pending = this.request("session/prompt", { sessionId: this.sessionId, prompt });
    } catch (err) {
      this.promptInFlight = false;
      throw err;
    }
    // A stop that came before the prompt went out goes right after it.
    if (this.cancelAfterPrompt) void this.cancel();
    // A message being steered in as the prompt ends is settled first: it may have to go as the next prompt.
    const settled = async () => {
      await this.steeringNow;
    };
    void pending.then(
      async (response) => {
        await settled();
        if (superseded()) return;
        // Cancelled by TurnPanel before it showed anything, because TurnPanel's tools weren't connected: sent again
        // in the same turn once they are, so the whole turn has them.
        const retry = this.retryAfterReconnect;
        this.retryAfterReconnect = undefined;
        if (retry && str(response, "stopReason") === "cancelled" && !this.closing) {
          await this.reconnectMcp();
          try {
            this.prompt(retry, reopened);
            return;
          } catch {
            // The process is going away: the turn ends as cancelled.
          }
        }
        this.promptEnded({
          stopReason: str(response, "stopReason") ?? "end_turn",
          // Grok gives it under `_meta`.
          usage: obj(response, "usage") ?? obj(obj(response, "_meta"), "usage"),
        });
      },
      async (err: unknown) => {
        await settled();
        if (superseded()) return;
        // The harness refused to take the turn over (agy does while the running prompt waits for an approval) and
        // the running prompt goes on: the message waits until it can go.
        if (takeover && this.handingOverFrom === previous.gen && this.promptGen === gen && !this.closing) {
          this.promptGen = previous.gen;
          this.handingOverFrom = undefined;
          this.current = previous.current;
          this.steered.push(prompt);
          return;
        }
        const label = this.options.entry.label;
        const code = err instanceof RequestError ? err.code : undefined;
        let message = err instanceof Error ? err.message : "The harness didn't answer.";
        const lost = this.closing ? undefined : lostSession(err);
        // The harness's own logging is the only record of why; it's kept in the node log, never shown in the job.
        const tail = this.stderr.text(2000);
        this.options.log?.(
          `${label} prompt failed in job ${this.job.jobId} (session ${this.sessionId}): ${message}${tail ? `\n${label} stderr: ${tail}` : ""}`,
        );
        if (lost === "not_found" && !reopened) {
          // The harness never took the prompt: open the session again and send it once more.
          try {
            await this.reopen();
            this.prompt(prompt, true);
            return;
          } catch (reopenErr) {
            this.sessionLost = true;
            message = `${label} lost this conversation and couldn't open it again: ${reopenErr instanceof Error ? reopenErr.message : "no answer"}`;
          }
        } else if (lost) {
          this.sessionLost = true;
          if (lost === "died")
            message = `${label} stopped unexpectedly during this turn, often because the space ran out of memory. Send a message to continue the conversation.`;
        }
        const failure = this.failureOf(err, message);
        this.promptEnded({ error: { code, message, ...(failure ? { failure } : {}) } });
      },
    );
  }

  /**
   * What a failed prompt means, where the harness says it in data rather than words: claude-agent-acp gives the
   * error's kind (`errorKind`) and, for a usage limit, when it resets (`rateLimit.resetsAt`), as Claude Code's own
   * result would (ticket #114).
   */
  private failureOf(err: unknown, message: string): TurnFailure | undefined {
    if (!(err instanceof RequestError)) return undefined;
    return this.failureOfData(isObject(err.data) ? err.data : undefined, message);
  }

  private failureOfData(data: Json | undefined, message: string): TurnFailure | undefined {
    // codex-acp: Codex's own error kind.
    const codex = str(data, "codexErrorInfo");
    if (codex === "usageLimitExceeded" || codex === "rateLimitExceeded")
      return {
        code: "rate_limited",
        message: str(data, "message") ?? message,
        retryable: true,
      };
    if (codex === "unauthorized") return classifyPromptError(-32000, message);
    if (!this.profile.claudeSdkMessages) return undefined;
    const kind = str(data, "errorKind");
    if (!kind) return undefined;
    const resetsAt = rejectedResetsAt(obj(data, "rateLimit")) ?? this.limitResetsAt;
    return classifyFailure(kind, { result: message }, resetsAt);
  }

  private promptEnded(result: Parameters<AcpEventMapper["finish"]>[0]): void {
    this.codexReads.endPrompt();
    this.promptInFlight = false;
    this.current = undefined;
    this.retryAfterReconnect = undefined;
    // A message steered too late for the prompt that ended goes next, in the same turn.
    const next = this.steered;
    this.steered = [];
    let ended = false;
    if (next.length > 0 && "stopReason" in result && result.stopReason !== "cancelled") {
      this.push(this.mapper.finish(result, { keepTurn: true }));
      ended = true;
      if (this.mapper.turnActive) {
        try {
          this.prompt(next.flat());
          return;
        } catch {
          // The process is going away: the turn ends with what it had.
          this.push(this.mapper.finish({ stopReason: "end_turn" }));
        }
      }
    }
    // Nobody is left to answer what the job's own session was waiting on. A sub-agent's requests stay with it.
    for (const [id, p] of this.permissions) {
      if (p.child) continue;
      this.permissions.delete(id);
      p.resolve(undefined);
    }
    this.cancelElicitations();
    if (!ended) this.push(this.mapper.finish(result));
    // The rows of calls that started sub-agents still working in the background: the calls themselves are done.
    for (const child of this.children.values()) if (!child.ref.parentKey) this.endLaunch(child, "ok");
    // TurnPanel's tools went down during the turn: reconnected now, before the next prompt.
    if (this.mcpDown && this.mcpTries === 0) void this.reconnectMcp();
  }

  /**
   * Messages held for the running turn go to a harness that steers by prompt (`acp.steerByPrompt`) as a prompt that
   * takes the turn over, unless the turn waits on an approval or a question, which agy won't take a prompt during:
   * they go once it is answered, or as the next prompt when the turn's prompt ends.
   */
  private sendHeldMessagesSoon(): void {
    // After the answer has gone out, so the harness isn't still waiting on it when the prompt arrives.
    if (this.profile.steerByPrompt && this.steered.length > 0) setTimeout(() => this.sendHeldMessages(), 0);
  }

  private sendHeldMessages(): void {
    if (!this.profile.steerByPrompt || !this.promptInFlight || this.steered.length === 0) return;
    if ([...this.permissions.values()].some((p) => !p.child) || this.elicitations.size > 0) return;
    const next = this.steered;
    this.steered = [];
    this.prompt(next.flat(), false, true);
  }

  /**
   * A message for the running turn (`_session/steering`). One the harness can no longer take into its prompt (the
   * prompt was ending) is sent as the turn's next prompt.
   */
  async steer(message: UserMessage, _turn: { turnId: string; messageId: string }): Promise<void> {
    if (!this.steering && this.profile.steerByPrompt) {
      await this.reconnecting;
      const content = await this.content(message);
      // The harness takes the message as a prompt that carries on the running one's work; with none running (the
      // turn ended as the message came), it goes as a prompt in a turn the job sees.
      if (this.promptInFlight) {
        this.steered.push(content);
        this.sendHeldMessages();
        return;
      }
      if (!this.mapper.turnActive) {
        const turnId = newId("turn");
        this.events.push({ kind: "harness.turn_started", turnId, data: {} });
        this.mapper.beginTurn(turnId);
      }
      this.prompt(content);
      return;
    }
    if (!this.steering) {
      throw new ApiError("conflict", `${this.options.entry.label} can't take a message while it works.`);
    }
    await this.reconnecting;
    const content = await this.content(message);
    if (!this.promptInFlight) {
      // No prompt of TurnPanel's runs: a turn Claude Code started by itself (it may take the message in), or none
      // any more (the turn ended as the message came). Either way it goes as a prompt, in a turn the job sees.
      const answer = this.ownTurn
        ? await this.request("_session/steering", {
            sessionId: this.sessionId,
            prompt: content,
            _meta: { steering: { idleBehavior: "promptRequired" } },
          }).catch(() => undefined)
        : undefined;
      const outcome = str(answer, "outcome");
      if (outcome === "injected" || outcome === "startedNewTurn") return;
      if (this.promptInFlight) {
        this.steered.push(content);
        return;
      }
      this.ownTurn = false;
      if (!this.mapper.turnActive) {
        const turnId = newId("turn");
        this.events.push({ kind: "harness.turn_started", turnId, data: {} });
        this.mapper.beginTurn(turnId);
      }
      this.prompt(content);
      return;
    }
    const steering = (async () => {
      const answer = await this.request("_session/steering", {
        sessionId: this.sessionId,
        prompt: content,
        _meta: { steering: { idleBehavior: "promptRequired" } },
      }).catch(() => undefined);
      const outcome = str(answer, "outcome");
      if (outcome !== "injected" && outcome !== "startedNewTurn") this.steered.push(content);
    })();
    const before = this.steeringNow;
    this.steeringNow = Promise.all([before, steering]).then(() => {});
    await steering;
  }

  /**
   * The harness said TurnPanel's MCP server didn't connect (harnesses.md section 5c): shown and logged with what it
   * said, and reconnected with the harness's own command. A prompt that has shown nothing yet is cancelled, and sent
   * again once the tools are back, so its turn has them; one that has is left to finish, and the reconnect follows it.
   */
  private mcpFailed(said: string): void {
    const label = this.options.entry.label;
    this.options.log?.(
      `${label} says TurnPanel's MCP server isn't connected in job ${this.job.jobId} (session ${this.sessionId}): ${said}`,
    );
    if (this.mcpDown) return;
    this.mcpDown = true;
    this.mcpTries = 0;
    const command = this.profile.mcpReconnectCommand;
    this.events.push({
      kind: "notice",
      data: {
        level: "warning",
        code: "mcp_unavailable",
        text: command
          ? `TurnPanel's tools aren't connected in this ${label} session (${said}). Reconnecting them.`
          : `TurnPanel's tools aren't available in this session: ${said}`,
      },
    });
    if (!command) return;
    if (this.promptInFlight && this.current && !this.current.shown && !this.retryAfterReconnect) {
      this.retryAfterReconnect = this.current.prompt;
      void this.cancel().catch(() => {});
      return;
    }
    if (!this.promptInFlight && !this.ownTurn) void this.reconnectMcp();
  }

  /** Before a prompt: a reconnect running is waited for, and tools still down after one that failed are tried again. */
  private async mcpReady(): Promise<void> {
    await this.reconnecting;
    if (this.mcpDown && this.profile.mcpReconnectCommand) await this.reconnectMcp();
  }

  /**
   * Reconnects TurnPanel's MCP server with the harness's command, out of the job's sight: up to three tries the first
   * time, one each time after. The outcome is a notice in the job (the harness's own error when it failed) and a line
   * in the server's log.
   */
  private reconnectMcp(): Promise<void> {
    const command = this.profile.mcpReconnectCommand;
    if (!command) return Promise.resolve();
    this.reconnecting ??= (async () => {
      const label = this.options.entry.label;
      const first = this.mcpTries === 0;
      const waits = first ? [0, ...MCP_RECONNECT_WAITS_MS] : [0];
      let error = "";
      for (const wait of waits) {
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        if (this.closing) return;
        this.mcpTries++;
        const result = await this.quietPrompt(command.replaceAll("{server}", MCP_SERVER_NAME)).then(
          reconnectResult,
          (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
        );
        if (result.ok) {
          this.mcpDown = false;
          this.options.log?.(
            `${label} reconnected TurnPanel's MCP server in job ${this.job.jobId} after ${this.mcpTries} ${this.mcpTries === 1 ? "try" : "tries"}.`,
          );
          this.events.push({
            kind: "notice",
            data: { level: "info", code: "mcp_reconnected", text: "TurnPanel's tools are connected again." },
          });
          this.mcpTries = 0;
          return;
        }
        error = result.error;
        this.options.log?.(
          `${label} couldn't reconnect TurnPanel's MCP server in job ${this.job.jobId} (try ${this.mcpTries}): ${error}`,
        );
      }
      if (first)
        this.events.push({
          kind: "notice",
          data: {
            level: "warning",
            code: "mcp_unavailable",
            text: `TurnPanel's tools couldn't be reconnected: ${error} TurnPanel tries again before the next message.`,
          },
        });
    })().finally(() => {
      this.reconnecting = undefined;
    });
    return this.reconnecting;
  }

  /** Sends a prompt whose output the job never sees, and answers with the text the harness gave for it. */
  private async quietPrompt(text: string): Promise<string> {
    const quiet = { text: "" };
    this.quiet = quiet;
    try {
      await withTimeout(
        this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }),
        MCP_RECONNECT_TIMEOUT_MS,
        "The reconnect didn't answer in time.",
      );
      return quiet.text;
    } finally {
      if (this.quiet === quiet) this.quiet = undefined;
    }
  }

  /** Compacts the conversation: the harness's compact command, as a turn of its own (harnesses.md section 2). */
  async compact(): Promise<void> {
    const command = this.profile.compactCommand;
    if (!command) throw new ApiError("conflict", `${this.options.entry.label} can't compact from TurnPanel.`);
    await this.reconnecting;
    if (this.promptInFlight || this.mapper.turnActive) {
      throw new ApiError("conflict", "Wait for the turn to end, then compact.");
    }
    const turnId = newId("turn");
    this.events.push({ kind: "harness.turn_started", turnId, data: {} });
    this.mapper.beginTurn(turnId);
    this.prompt([{ type: "text", text: command }]);
  }

  /**
   * Stops one of Claude Code's background commands: the processes that write its output, stopped as the job's user
   * (claude-sdk.ts). Claude Code then reports the task killed.
   */
  async stopTask(taskId: string): Promise<void> {
    const file = this.claudeTasks?.stoppable(taskId);
    if (!file) throw new ApiError("conflict", `${this.options.entry.label} can't stop this task.`);
    const stopper = await this.job.launcher.start({
      user: this.job.user,
      argv: ["/bin/sh", "-c", STOP_TASK_SCRIPT, "sh", file],
      cwd: this.job.workdir,
      env: {},
      label: `${this.options.entry.id} stop task`,
      jobId: this.job.jobId,
    });
    const drain = async (stream: AsyncIterable<Uint8Array>) => {
      for await (const _ of stream) {
        /* nothing to read */
      }
    };
    const [exit] = await withTimeout(
      Promise.all([stopper.exited, drain(stopper.stdout), drain(stopper.stderr)]),
      10_000,
      "Stopping the task took too long.",
    );
    if (exit.code !== 0) throw new ApiError("conflict", "That task isn't running any more.");
  }

  /** Stops one sub-agent's work on its own (`session/cancel` with its session), where the harness allows it. */
  async stopSubagent(key: string): Promise<void> {
    const child = this.children.get(key);
    if (!child?.open) throw new ApiError("not_found", "That sub-agent isn't working.");
    if (!child.cancellable) {
      throw new ApiError("conflict", `${this.options.entry.label} can't stop this sub-agent on its own.`);
    }
    await this.connection.agent.notify("session/cancel", { sessionId: key });
  }

  async setModel(model: string, options?: ModelOptions): Promise<"now" | "restart"> {
    try {
      if (this.options.entry.id !== "codex" || model !== HARNESS_DEFAULT_MODEL)
        await this.applyModel(this.modelId(model, options));
    } catch (err) {
      // A model the running harness won't switch to, where a new process starts on it (`acp.modelEnv`).
      if (this.profile.modelEnv && err instanceof ApiError && err.code === "invalid_input") return "restart";
      throw err;
    }
    this.model = model;
    this.modelOptions = options;
    await this.applyEffort(options);
    return "now";
  }

  async respond(requestId: string, answer: RequestAnswer): Promise<void> {
    const form = this.forms.get(requestId);
    if (form) {
      const question = form.questions.find((q) => q.questionId === requestId);
      if (answer.kind !== "question" || !question)
        throw new ApiError("invalid_input", `${this.options.entry.label} asked a question. Answer it.`);
      const content = formAnswer(question, answer.answer);
      if (!content)
        throw new ApiError(
          "invalid_input",
          `${this.options.entry.label} offers ${question.choices.map((c) => `"${c.label}"`).join(", ")}; pick ${question.multi ? "one or more of them" : "one of them"}.`,
        );
      Object.assign(form.content, content);
      form.answered.add(requestId);
      if (form.answered.size < form.questions.length) return;
      this.settleForm(form, { action: "accept", content: form.content });
      return;
    }
    const asked = this.questions.get(requestId);
    if (asked) {
      if (answer.kind !== "question")
        throw new ApiError(
          "invalid_input",
          `${this.options.entry.label} asked a question. Answer it with its options.`,
        );
      const question = asked.questions.find((q) => q.questionId === requestId);
      const picked = question && pickedOptions(question.options, answer.answer, question.multi);
      if (!question || !picked)
        throw new ApiError(
          "invalid_input",
          `${this.options.entry.label} offers ${question?.options.map((o) => `"${o.label}"`).join(", ")}; pick ${question?.multi ? "one or more of them" : "one of them"}.`,
        );
      asked.answers.set(requestId, picked);
      if (asked.answers.size < asked.questions.length) return;
      this.settleQuestions(asked, {
        outcome: {
          outcome: "answered",
          answers: asked.questions.map((q) => ({
            questionId: q.cursorId,
            selectedOptionIds: asked.answers.get(q.questionId) ?? [],
          })),
        },
      });
      return;
    }
    const elicitation = this.elicitations.get(requestId);
    if (elicitation) {
      if (answer.kind !== "elicitation")
        throw new ApiError(
          "invalid_input",
          "The harness asked for input. Answer with accept, decline or cancel.",
        );
      this.elicitations.delete(requestId);
      elicitation.resolve(
        answer.action === "accept"
          ? { action: "accept", content: answer.content ?? {} }
          : { action: answer.action },
      );
      return;
    }
    const pending = this.permissions.get(requestId);
    if (!pending) throw new ApiError("not_found", "That approval isn't waiting any more.");
    if (answer.kind !== "approval") {
      throw new ApiError(
        "invalid_input",
        `${this.options.entry.label} asks approvals, not questions. Answer with one of the options.`,
      );
    }
    if (!pending.offered.has(answer.optionId)) {
      throw new ApiError(
        "invalid_input",
        `${this.options.entry.label} offers ${[...pending.offered].map((o) => `"${o}"`).join(", ")}, not "${answer.optionId}".`,
      );
    }
    this.permissions.delete(requestId);
    if (pending.rejectIds.has(answer.optionId)) this.mapperOf(pending).markRejected(pending.callId);
    if (answer.optionId === JOB_ALWAYS) {
      if (pending.command) this.allowedInJob.add(pending.command);
      pending.resolve(pending.allowOnce);
      this.sendHeldMessagesSoon();
      return;
    }
    pending.resolve(answer.optionId);
    this.sendHeldMessagesSoon();
    const note = answer.feedback?.trim();
    if (note && pending.rejectIds.has(answer.optionId) && this.steering && this.promptInFlight)
      await this.steer({ text: `I declined that. ${note}`, attachments: [] }, { turnId: "", messageId: "" });
  }

  private mapperOf(pending: PendingPermission): AcpEventMapper {
    return (pending.child ? this.children.get(pending.child)?.mapper : undefined) ?? this.mapper;
  }

  /** Skips Cursor's question: the person replied in the conversation instead, and that message is the reply. */
  async declineQuestion(requestId: string): Promise<void> {
    const form = this.forms.get(requestId);
    if (form) {
      // The person replied in the conversation instead: the harness is told the questions went unanswered.
      this.settleForm(form, { action: "decline" });
      return;
    }
    const asked = this.questions.get(requestId);
    if (!asked) return;
    this.settleQuestions(asked, {
      outcome: { outcome: "skipped", reason: "The person replied in the conversation instead." },
    });
  }

  private async cancel(): Promise<void> {
    await this.connection.agent.notify("session/cancel", { sessionId: this.sessionId });
  }

  async stop(): Promise<void> {
    this.codexReads.endPrompt();
    this.mapper.noteStopRequested();
    this.steered = [];
    this.retryAfterReconnect = undefined;
    // Answer what waits for a person as cancelled, then cancel the turn: the prompt returns `cancelled`. A sub-agent
    // the turn waited on stops with it and withdraws its own requests; one in the background goes on with them.
    for (const [id, p] of this.permissions) {
      if (p.child) continue;
      this.permissions.delete(id);
      this.mapper.markRejected(p.callId);
      p.resolve(undefined);
    }
    this.cancelElicitations();
    if (this.ownTurn) {
      // Claude Code's own turn has no prompt of TurnPanel's to cancel: the session's cancel interrupts it.
      await this.cancel().catch(() => {});
      return;
    }
    if (!this.promptInFlight) {
      this.cancelAfterPrompt = true;
      return;
    }
    try {
      await this.cancel();
    } catch (err) {
      if (!this.closing)
        throw new ApiError("conflict", err instanceof Error ? err.message : "The harness didn't stop.");
    }
  }

  async close(): Promise<void> {
    if (this.closing) {
      await this.process.exited;
      return;
    }
    this.closing = true;
    for (const p of this.permissions.values()) p.resolve(undefined);
    this.permissions.clear();
    this.cancelElicitations();
    // Ending stdin is how an ACP agent finishes; SIGTERM and SIGKILL only if it lingers.
    await endProcess(this.process, this.options.killAfterMs ?? 5000);
    this.connection.close();
    this.events.close();
  }
}
