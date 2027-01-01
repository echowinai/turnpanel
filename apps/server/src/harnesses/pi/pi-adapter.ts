import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { ApiError, fileTools, type JobEventDraft, type UserMessage } from "@turnpanel/api";
import { CARRIED_OVER, historyFor, transcriptPreamble } from "../history.js";
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessProcess,
  HarnessSession,
  JobLaunch,
  PastMessage,
  PermissionSwitch,
  RequestAnswer,
} from "../types.js";
import { piAttachmentSnapshots } from "./attachment-snapshots.js";
import { piCommands } from "./commands.js";
import { CONFIRM_CHOICES, PiEventMapper } from "./map-events.js";
import { AsyncQueue, RpcChannel, RpcCommandError } from "./rpc.js";

/** One endpoint entry for pi's `models.json`: the server's model manager decides these (harnesses.md §4). */
export interface PiProvider {
  id: string;
  baseUrl: string;
  api: "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
  /** The name of the environment variable that holds the key; the key itself never touches disk. */
  apiKeyEnv: string;
  models: PiModel[];
}

/** One model in pi's `models.json`, with what TurnPanel knows it can do (harnesses.md §4). */
export interface PiModel {
  id: string;
  name?: string;
  /** Whether pi offers thinking levels for it. */
  reasoning?: boolean;
  /** `["text", "image"]` for a model that sees images. */
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
  /** US dollars per million tokens, for pi's own cost figures. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface PiAdapterOptions {
  /** The command that starts pi, for example `["pi"]` or `["node", "<path>/pi/dist/cli.js"]`. */
  command: string[];
  /** Path of TurnPanel's pi extension (`packages/pi-extension/src/index.ts`) as the job's process sees it. */
  extension: string;
  /** The endpoints and models this job may use. */
  models(job: JobLaunch): PiProvider[] | Promise<PiProvider[]>;
  /** Where pi keeps sessions: `/space/.pi/sessions` in a VM; a temporary folder in tests and the Super Space. */
  sessionDir?: string;
  /** Reads an attached image so it can be sent as image content; without it, attachments are named in the message. */
  readFile?(path: string): Promise<Uint8Array>;
  /** How long `close` waits after SIGTERM before SIGKILL. */
  killAfterMs?: number;
  /** How long `start` waits for pi to answer its first command. */
  startTimeoutMs?: number;
}

const CAPABILITIES: HarnessCapabilities = {
  steering: true,
  modelSwitch: true,
  anyModel: true,
  approvals: true,
  questions: true,
  compaction: true,
  resume: true,
  rewind: true,
  images: true,
  nativeSkills: true,
  hooks: true,
  permissionSwitch: "now",
};

/**
 * TurnPanel's pi extension changes its permission mode when it gets this command (packages/pi-extension). Kept
 * here as text: the extension is loaded by pi, not imported by the server.
 */
const PERMISSION_MODE_COMMAND = "turnpanel-permission-mode";

export const PI_PERMISSION_MODES = ["approve", "auto"] as const;
const DEFAULT_SESSION_DIR = "/space/.pi/sessions";

interface ModelRef {
  provider: string;
  modelId: string;
}

function resolveModel(providers: PiProvider[], wanted: string): ModelRef | undefined {
  const slash = wanted.indexOf("/");
  if (slash > 0) {
    const provider = providers.find((p) => p.id === wanted.slice(0, slash));
    const modelId = wanted.slice(slash + 1);
    if (provider?.models.some((m) => m.id === modelId)) return { provider: provider.id, modelId };
  }
  for (const p of providers)
    if (p.models.some((m) => m.id === wanted)) return { provider: p.id, modelId: wanted };
  return undefined;
}

export class PiAdapter implements HarnessAdapter {
  readonly id = "pi";
  readonly label = "pi";
  readonly capabilities = CAPABILITIES;
  /** "approve": the approvals extension holds bash and file writes. The other mode is "auto". */
  readonly defaultPermissionMode = "approve";

  constructor(private readonly options: PiAdapterOptions) {
    if (options.command.length === 0) throw new Error("PiAdapter needs the command that starts pi.");
  }

  async start(job: JobLaunch): Promise<HarnessSession> {
    if (!(PI_PERMISSION_MODES as readonly string[]).includes(job.permissionMode)) {
      throw new ApiError(
        "invalid_input",
        `Pi has the permission modes ${PI_PERMISSION_MODES.join(" and ")}, not "${job.permissionMode}".`,
      );
    }
    const providers = await this.options.models(job);
    const model = job.model ? resolveModel(providers, job.model) : undefined;
    if (job.model && !model) {
      throw new ApiError(
        "invalid_input",
        `The model "${job.model}" isn't available to this space any more: its provider may have been removed, or the space may no longer use it. Choose another model from the picker.`,
      );
    }

    // Per-job agent dir: models.json and settings. Keys stay in the environment ("$NAME"), never on disk,
    // so these files hold nothing secret and aren't tied to the process (a launcher removing a job's files
    // when its process exits could race the next process of a resumed job).
    const agentDir = `${job.home}/.pi-turnpanel/${job.jobId}`;
    const encoder = new TextEncoder();
    // Pi normally reserves 16K tokens for compaction. Small windows would compact on every turn.
    const modelOverrides: Record<string, { reserveTokens: number; keepRecentTokens: number }> = {};
    for (const p of providers) {
      for (const m of p.models) {
        if (!m.contextWindow || m.contextWindow >= 32768) continue;
        const tokens = Math.floor(m.contextWindow / 4);
        modelOverrides[`${p.id}/${m.id}`] = { reserveTokens: tokens, keepRecentTokens: tokens };
      }
    }
    const settings = {
      enableInstallTelemetry: false,
      checkForUpdates: false,
      cacheWarming: "streaming",
      ...(Object.keys(modelOverrides).length ? { compaction: { modelOverrides } } : {}),
    };
    const modelsJson = {
      providers: Object.fromEntries(
        providers.map((p) => [
          p.id,
          {
            baseUrl: p.baseUrl,
            api: p.api,
            apiKey: `$${p.apiKeyEnv}`,
            models: p.models.map((m) => ({ ...m, name: m.name ?? m.id })),
          },
        ]),
      ),
    };
    await job.launcher.writeFile({
      user: job.user,
      path: `${agentDir}/models.json`,
      bytes: encoder.encode(`${JSON.stringify(modelsJson, null, 2)}\n`),
      mode: 0o600,
    });
    await job.launcher.writeFile({
      user: job.user,
      path: `${agentDir}/settings.json`,
      bytes: encoder.encode(`${JSON.stringify(settings, null, 2)}\n`),
      mode: 0o600,
    });

    // A job with a transcript but no pi session (one imported from v1) gets a session written from the
    // transcript, so pi resumes with the conversation in context. It is opened by path: pi matches a session id
    // to a working folder, and the folder pi sees may be spelled differently from the one the job names.
    const sessionDir = this.options.sessionDir ?? DEFAULT_SESSION_DIR;
    const history = historyFor(job);
    // A folder on a Windows computer (the Super Space) is joined with that system's separators; a VM's is POSIX.
    const seeded =
      history && sessionDir
        ? (/^[A-Za-z]:|\\/.test(sessionDir) ? win32 : posix).join(sessionDir, `${job.jobId}.jsonl`)
        : undefined;
    if (history && seeded) {
      await job.launcher.writeFile({
        user: job.user,
        path: seeded,
        bytes: encoder.encode(sessionFromHistory(job, history, model)),
        mode: 0o600,
      });
    }

    const argv = [
      ...this.options.command,
      "--mode",
      "rpc",
      // A fork copies the source session into a new one for this job; it never combines with --session.
      ...(job.backgroundCompletion
        ? ["--no-session"]
        : job.forkFrom
          ? ["--fork", job.forkFrom, "--session-id", job.jobId]
          : job.resumeFrom
            ? ["--session", job.resumeFrom]
            : seeded
              ? ["--session", seeded]
              : ["--session-id", job.jobId]),
      "--session-dir",
      sessionDir,
      // Only our extension: pi's built-in MCP, codemode and tool-search extensions would add tools of their own.
      "--no-extensions",
      ...(job.backgroundCompletion
        ? ["--no-tools", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files"]
        : ["-e", this.options.extension]),
      // The space folder is untrusted, so project-local pi files are ignored.
      "--no-approve",
      "--offline",
      // The space's skills, read where they are: a skill pi saves or edits there is the space's.
      ...(job.skillsDir ? ["--skill", job.skillsDir] : []),
      ...(model ? ["--provider", model.provider, "--model", model.modelId] : []),
    ];
    const env: Record<string, string> = {
      ...job.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_TELEMETRY: "0",
      PI_OFFLINE: "1",
      // The extension calls `<url>/api/v1/tools/...`, so this is the API's address, not the MCP endpoint's.
      ...(job.backgroundCompletion
        ? {}
        : {
            TURNPANEL_URL: job.env.TURNPANEL_URL ?? job.mcp.url,
            TURNPANEL_TOKEN: job.mcp.token,
            TURNPANEL_PERMISSION_MODE: job.permissionMode,
          }),
    };
    const process = await job.launcher.start({
      user: job.user,
      argv,
      cwd: job.workdir,
      env,
      label: `Pi ${job.jobId}`,
      jobId: job.jobId,
    });
    const session = new PiSession(process, providers, this.options, {
      ref: seeded ?? job.resumeFrom ?? job.jobId,
      // A session opened by path is resumed by that path.
      keepRef: Boolean(seeded) || Boolean(job.resumeFrom && /[\\/]/.test(job.resumeFrom)),
      ...(history ? { continuedFrom: history.length } : {}),
      // Without a session folder to write into, the transcript goes ahead of the first message instead.
      ...(history && !seeded ? { preamble: transcriptPreamble(history) } : {}),
    });
    try {
      await session.ready(this.options.startTimeoutMs ?? 60_000);
      if (!job.backgroundCompletion) await session.reportCommands();
      if (job.rewindTo !== undefined) await session.rewindTo(job.rewindTo);
    } catch (err) {
      await session.close().catch(() => {});
      throw err;
    }
    return session;
  }
}

class PiSession implements HarnessSession {
  resumeRef: string | undefined;
  readonly continuedFrom: number | undefined;
  private readonly keepRef: boolean;
  private preamble: string | undefined;
  readonly events = new AsyncQueue<JobEventDraft>();
  private readonly rpc: RpcChannel;
  private readonly mapper = new PiEventMapper();
  private readonly stderrTail: string[] = [];
  private closing = false;
  /** Pi's command names, for running a skill by its "/" name; undefined until asked. */
  private commands: Set<string> | undefined;
  /** Whether the loaded extension has the permission mode command; undefined until asked. */
  private modeCommand: boolean | undefined;
  /** Commands that depend on each other go through here, one at a time (spike gap 4). */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly process: HarnessProcess,
    private readonly providers: PiProvider[],
    private readonly options: PiAdapterOptions,
    start: { ref: string; keepRef: boolean; continuedFrom?: number; preamble?: string },
  ) {
    this.resumeRef = start.ref;
    this.keepRef = start.keepRef;
    this.continuedFrom = start.continuedFrom;
    this.preamble = start.preamble;
    this.rpc = new RpcChannel(process);
    void this.drainStderr();
    void this.pump();
  }

  /** Waits until pi answers, so a bad flag or a crash at start fails `start` with pi's own message. */
  async ready(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Pi didn't start in time.")), timeoutMs);
    });
    try {
      const state = await Promise.race([this.rpc.command("get_state"), timeout]);
      const id = (state as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof id === "string" && id && !this.keepRef) this.resumeRef = id;
    } catch (err) {
      await this.process.exited.catch(() => {});
      // The error names what failed; pi's stderr comes after it, never in place of it (as for ACP harnesses).
      const reason = err instanceof Error ? err.message : "";
      const tail = this.stderrTail.join("").trim().slice(-500);
      const detail = [reason, tail && tail !== reason ? `Its output: ${tail}` : ""]
        .filter(Boolean)
        .join("\n");
      throw new ApiError("unavailable", `Pi didn't start: ${detail || "no output"}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Continues from before the user message with this ordinal: pi forks its session there (a new session file
   * without that message), and the new session becomes the one to resume.
   */
  async rewindTo(ordinal: number): Promise<void> {
    const listed = (await this.rpc.command("get_fork_messages").catch((err) => {
      throw failure(err);
    })) as { messages?: { entryId?: unknown }[] } | undefined;
    const entryId = listed?.messages?.[ordinal]?.entryId;
    if (typeof entryId !== "string") {
      throw new ApiError(
        "conflict",
        "Pi's history doesn't have that message any more, so it can't continue from there. Start a new job instead.",
      );
    }
    const forked = (await this.rpc.command("fork", { entryId }).catch((err) => {
      throw failure(err);
    })) as { cancelled?: boolean } | undefined;
    if (forked?.cancelled) {
      throw new ApiError("conflict", "Pi declined to continue from that message. Start a new job instead.");
    }
    const state = (await this.rpc.command("get_state")) as { sessionId?: unknown } | undefined;
    if (typeof state?.sessionId === "string" && state.sessionId) this.resumeRef = state.sessionId;
  }

  private async drainStderr(): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of this.process.stderr) {
        this.stderrTail.push(decoder.decode(chunk, { stream: true }));
        while (this.stderrTail.join("").length > 4000) this.stderrTail.shift();
      }
    } catch {
      // stderr is only for error messages
    }
  }

  private async pump(): Promise<void> {
    try {
      for await (const record of this.rpc.records) {
        const { drafts, replies } = this.mapper.map(record);
        for (const reply of replies) await this.rpc.send(reply).catch(() => {});
        for (const draft of drafts) this.events.push(draft);
      }
      const exit = await this.process.exited;
      if (this.closing || exit.code === 0) {
        this.events.close();
        return;
      }
      const tail = this.stderrTail.join("").trim().slice(-500);
      this.events.close(
        new Error(
          `Pi stopped unexpectedly (${exit.signal ?? `exit code ${exit.code}`})${tail ? `: ${tail}` : "."}`,
        ),
      );
    } catch (err) {
      this.events.close(err);
    }
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }

  private async content(message: UserMessage): Promise<{ message: string; images?: unknown[] }> {
    // A person's message that starts with the extension's command would change the mode past the access check;
    // a leading space keeps pi from treating it as a command, and the model reads the same words.
    let text = message.text.startsWith(`/${PERMISSION_MODE_COMMAND}`)
      ? ` ${message.text}`
      : await this.skillCommand(message.text);
    const images: unknown[] = [];
    const named: string[] = [];
    for (const a of message.attachments) {
      named.push(`- ${a.path} (${a.name}, ${a.mime})`);
      if (a.mime.startsWith("image/") && a.bytes <= fileTools.FILE_READ_MAX_BYTES) {
        const bytes = piAttachmentSnapshots.get(a) ?? (await this.options.readFile?.(a.path));
        if (!bytes) continue;
        piAttachmentSnapshots.delete(a);
        images.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: a.mime });
      }
    }
    if (named.length) text += `\n\nAttached files:\n${named.join("\n")}`;
    return { message: text, ...(images.length ? { images } : {}) };
  }

  /**
   * Pi runs a skill as `/skill:<name>`, while TurnPanel's "/" menu (and every other harness) writes `/<name>`: a
   * message that starts with a skill's name and isn't a command of pi's own is sent as pi's skill command.
   */
  private async skillCommand(text: string): Promise<string> {
    const m = /^\/([a-z0-9][a-z0-9_-]*)(?=\s|$)/i.exec(text);
    if (!m?.[1]) return text;
    const names = await this.commandNames();
    return !names.has(m[1]) && names.has(`skill:${m[1]}`) ? `/skill:${text.slice(1)}` : text;
  }

  /** Reports pi's commands for the "/" menu (harnesses.md section 10); a pi that can't list them lists none. */
  async reportCommands(): Promise<void> {
    const listed = await this.serial(() => this.rpc.command("get_commands")).catch(() => undefined);
    if (!listed) return;
    this.commands = new Set(
      ((listed as { commands?: { name?: unknown }[] }).commands ?? [])
        .map((c) => c.name)
        .filter((n): n is string => typeof n === "string"),
    );
    this.events.push({
      kind: "commands.available",
      data: { commands: piCommands(listed, [PERMISSION_MODE_COMMAND]) },
    });
  }

  /** The names of pi's commands (extension commands, prompt templates and `skill:<name>`), asked once. */
  private async commandNames(): Promise<Set<string>> {
    if (!this.commands) {
      const listed = (await this.serial(() => this.rpc.command("get_commands")).catch(() => undefined)) as
        | { commands?: { name?: unknown }[] }
        | undefined;
      this.commands = new Set(
        (listed?.commands ?? []).map((c) => c.name).filter((n): n is string => typeof n === "string"),
      );
    }
    return this.commands;
  }

  async send(message: UserMessage, turn: { turnId: string; messageId: string }): Promise<void> {
    const fields = await this.content(message);
    if (this.preamble) {
      fields.message = `${this.preamble}\n\n${fields.message}`;
      this.preamble = undefined;
    }
    this.mapper.beginTurn(turn.turnId);
    try {
      await this.serial(() => this.rpc.command("prompt", fields));
    } catch (err) {
      this.mapper.abandonTurn();
      throw err;
    }
  }

  /** The job service records `steer.user` itself, so nothing is emitted here. */
  async steer(message: UserMessage): Promise<void> {
    const fields = await this.content(message);
    await this.serial(() => this.rpc.command("steer", fields));
  }

  /**
   * Sends the extension's command as a `prompt`: pi runs an extension command at once, even mid-turn, and the
   * model never sees it. The next held tool call is judged by the new mode. An extension too old to have the
   * command (an image that wasn't rebuilt) would let pi pass the text to the model, so it is looked up first.
   */
  async setPermissionMode(mode: string): Promise<PermissionSwitch> {
    if (!(PI_PERMISSION_MODES as readonly string[]).includes(mode)) {
      throw new ApiError(
        "invalid_input",
        `Pi has the permission modes ${PI_PERMISSION_MODES.join(" and ")}, not "${mode}".`,
      );
    }
    if (this.modeCommand === undefined) {
      const listed = (await this.serial(() => this.rpc.command("get_commands")).catch((err) => {
        throw failure(err);
      })) as { commands?: { name?: unknown; source?: unknown }[] } | undefined;
      this.modeCommand = (listed?.commands ?? []).some(
        (c) => c.name === PERMISSION_MODE_COMMAND && c.source === "extension",
      );
    }
    // Without the command the mode is launch config: the next turn starts a new process in it.
    if (!this.modeCommand) return "restart";
    await this.serial(() =>
      this.rpc.command("prompt", { message: `/${PERMISSION_MODE_COMMAND} ${mode}` }),
    ).catch((err) => {
      throw failure(err);
    });
    return "now";
  }

  async setModel(model: string): Promise<"now"> {
    const ref = resolveModel(this.providers, model);
    if (!ref) {
      throw new ApiError(
        "conflict",
        `Pi can only switch to the models this job started with. Start a new job with ${model} to use it.`,
      );
    }
    await this.serial(() =>
      this.rpc.command("set_model", { provider: ref.provider, modelId: ref.modelId }),
    ).catch((err) => {
      throw failure(err);
    });
    return "now";
  }

  async respond(requestId: string, answer: RequestAnswer): Promise<void> {
    const dialog = this.mapper.pendingDialogs().find((d) => d.questionId === requestId);
    if (dialog) {
      if (answer.kind !== "question")
        throw new ApiError("invalid_input", "Pi asked a question. Answer it with text.");
      this.mapper.takeDialog(requestId);
      await this.rpc.send(
        dialog.method === "confirm"
          ? {
              type: "extension_ui_response",
              id: dialog.piRequestId,
              confirmed: answer.answer === CONFIRM_CHOICES[0],
            }
          : { type: "extension_ui_response", id: dialog.piRequestId, value: answer.answer },
      );
      return;
    }
    if (answer.kind !== "approval") throw new ApiError("not_found", "That question isn't waiting any more.");
    const approval = this.mapper.peekApproval(requestId);
    if (!approval) throw new ApiError("not_found", "That approval isn't waiting any more.");
    const allow = answer.optionId === "allow_once";
    if (!allow && answer.optionId !== "reject_once") {
      throw new ApiError(
        "invalid_input",
        `Pi offers "allow_once" and "reject_once", not "${answer.optionId}".`,
      );
    }
    this.mapper.takeApproval(requestId);
    if (!allow && approval.callId) this.mapper.markRejected(approval.callId);
    await this.rpc.send({
      type: "extension_ui_response",
      id: approval.piRequestId,
      value: allow ? approval.allow : approval.reject,
    });
  }

  /** The person replied in the chat instead: the dialog is cancelled, as pi's own escape does. */
  async declineQuestion(requestId: string): Promise<void> {
    const dialog = this.mapper.takeDialog(requestId);
    if (!dialog) return;
    await this.rpc.send({ type: "extension_ui_response", id: dialog.piRequestId, cancelled: true });
  }

  async compact(): Promise<void> {
    await this.serial(() => this.rpc.command("compact")).catch((err) => {
      throw failure(err);
    });
  }

  async stop(): Promise<void> {
    await this.serial(async () => {
      // A queued steer would otherwise survive the abort (spike gap 12).
      await this.rpc.command("clear_queue").catch(() => {});
      // pi answers abort only once the run has unwound, and a run held in an approval can't unwind, so the
      // abort is not awaited until the waiting approvals are cancelled. They are cancelled after the abort is
      // sent, so the held tool calls unblock into an aborted run rather than letting the model carry on.
      const aborting = this.rpc.command("abort");
      for (const approval of this.mapper.pendingApprovals()) {
        this.mapper.takeApproval(approval.approvalId);
        if (approval.callId) this.mapper.markRejected(approval.callId);
        await this.rpc
          .send({ type: "extension_ui_response", id: approval.piRequestId, cancelled: true })
          .catch(() => {});
      }
      for (const dialog of this.mapper.pendingDialogs()) {
        this.mapper.takeDialog(dialog.questionId);
        await this.rpc
          .send({ type: "extension_ui_response", id: dialog.piRequestId, cancelled: true })
          .catch(() => {});
      }
      await aborting;
    }).catch((err) => {
      if (!this.closing) throw failure(err);
    });
  }

  async close(): Promise<void> {
    if (this.closing) {
      await this.process.exited;
      return;
    }
    this.closing = true;
    // pi in RPC mode finishes when stdin ends; SIGTERM, then SIGKILL, only if it lingers.
    const killAfter = this.options.killAfterMs ?? 5000;
    const exitedWithin = async (ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      });
      const done = await Promise.race([this.process.exited.then(() => true), late]);
      clearTimeout(timer);
      return done;
    };
    await this.process.closeStdin().catch(() => {});
    if (!(await exitedWithin(Math.min(2000, killAfter)))) {
      await this.process.signal("SIGTERM").catch(() => {});
      if (!(await exitedWithin(killAfter))) {
        await this.process.signal("SIGKILL").catch(() => {});
        await this.process.exited;
      }
    }
    this.events.close();
  }
}

function failure(err: unknown): Error {
  if (err instanceof RpcCommandError) return new ApiError("conflict", err.message);
  return err instanceof Error ? err : new Error("Pi didn't answer.");
}

/**
 * A pi session file (pi's JSONL session format, version 3: a header, then entries chained by `parentId`) holding
 * a job's transcript, so pi resumes it like a session of its own.
 */
export function sessionFromHistory(
  job: Pick<JobLaunch, "jobId" | "workdir">,
  history: readonly PastMessage[],
  model: { provider: string; modelId: string } | undefined,
): string {
  const time = (at: string) => {
    const t = Date.parse(at);
    return Number.isFinite(t) ? t : Date.now();
  };
  const first = history[0]?.at ?? new Date().toISOString();
  const lines: unknown[] = [
    { type: "session", version: 3, id: job.jobId, timestamp: first, cwd: job.workdir },
  ];
  let parentId: string | null = null;
  const add = (entry: Record<string, unknown>, at: string) => {
    const id = randomUUID().slice(0, 8);
    lines.push({ ...entry, id, parentId, timestamp: new Date(time(at)).toISOString() });
    parentId = id;
  };
  add(
    { type: "custom_message", customType: "turnpanel-history", content: CARRIED_OVER, display: false },
    first,
  );
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (const m of history) {
    const content = [{ type: "text", text: m.text }];
    add(
      {
        type: "message",
        message:
          m.role === "user"
            ? { role: "user", content, timestamp: time(m.at) }
            : {
                role: "assistant",
                content,
                api: "openai-completions",
                provider: model?.provider ?? "turnpanel",
                model: model?.modelId ?? "earlier-model",
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zero },
                stopReason: "stop",
                timestamp: time(m.at),
              },
      },
      m.at,
    );
  }
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}
