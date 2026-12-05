import type {
  ElicitationAction,
  HarnessModel,
  harnessTools,
  JobEventDraft,
  ModelOptions,
  UserMessage,
} from "@turnpanel/api";

/**
 * A sub-agent the harness runs inside a job, as the adapter knows it (jobs.md section 3, "Built-in sub-agents").
 * The job service records it as a read-only child job and moves the events tagged with it there.
 */
export interface SubagentRef {
  /** The adapter's id for it, unique in the session: Claude Code's Agent call id, a Codex agent thread's id. */
  key: string;
  /** Stable harness agent identity across resumed runs, when different from the tool call. */
  agentId?: string;
  /** A message to an existing agent, not evidence that a new agent was spawned. */
  resumeOnly?: boolean;

  /** Immediate spawning agent in this session, absent for an agent started by the root. */
  parentKey?: string;
  /** The parent's tool call that runs it, whose row in the parent links to the child. */
  callId?: string;
  /** What the harness called it (Claude Code's description); else the job service names it from its prompt. */
  title?: string;
  /** The model it runs on, when the harness says; else the parent's. */
  model?: string;
}

/**
 * What a session yields: a job event draft for its own job, or, with `subagent`, one that belongs to a sub-agent the
 * harness runs. A tagged `turn.ended` says the sub-agent finished; the job service opens the child's turn itself.
 */
export type HarnessEvent = (JobEventDraft | HarnessTurnStarted) & { subagent?: SubagentRef };

/**
 * The harness started a turn by itself, with no turn of the job service's open (Claude Code woken by a wake-up that
 * was due or by a background task that ended): the job service records it as a turn (`turn.started`) and the job
 * runs until the harness's `turn.ended` for it. Never stored as it is (harnesses.md section 2).
 */
export interface HarnessTurnStarted {
  kind: "harness.turn_started";
  turnId: string;
  data: Record<string, never>;
}

/** What a harness can do; the UI shows only controls it supports (harnesses.md §3). */
export interface HarnessCapabilities {
  steering: boolean;
  modelSwitch: boolean;
  anyModel: boolean;
  approvals: boolean;
  questions: boolean;
  compaction: boolean;
  resume: boolean;
  /** Can continue from an earlier user message, or from a copy of its session (jobs.md section 5b). */
  rewind: boolean;
  images: boolean;
  nativeSkills: boolean;
  hooks: boolean;
  /** A running job's permission mode can change: inside the running turn, or from the next one (harnesses.md §7). */
  permissionSwitch?: "now" | "next_turn";
}

/**
 * How a session took a new permission mode: "now" inside the running turn, "next_turn" from its next turn, or
 * "restart" when the mode is launch config: the job service ends the process after the turn and the next turn
 * resumes the session in a new one started in that mode. "now_then_restart" is a restart whose mode the session
 * already keeps for the rest of the turn (it answers the harness's own asks itself).
 */
export type PermissionSwitch = "now" | "next_turn" | "restart" | "now_then_restart";

export interface SecretFile {
  path: string;
  bytes: Uint8Array;
  mode: number;
}

/** A process an adapter started, wherever it runs (a space VM through the guest agent, or the host). */
export interface HarnessProcess {
  /** Account sign-in generation bound by the credential broker at process start, never a secret. */
  usageAccountGeneration?: string;
  write(data: string | Uint8Array): Promise<void>;
  /** Ends the process's stdin, the polite way to ask a harness to finish. */
  closeStdin(): Promise<void>;
  /** stdout; ends when the process exits. */
  stdout: AsyncIterable<Uint8Array>;
  /** stderr, kept for error messages. */
  stderr: AsyncIterable<Uint8Array>;
  signal(signal: ProcessSignal): Promise<void>;
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** The process's id where it runs, when the launcher knows it. */
  pid?: number;
  /** The guest agent's handle for it (a VM), which a later server can attach to again. */
  procId?: string;
}

/** Signals a process can be sent. Harnesses use the first three; services may stop with the others. */
export type ProcessSignal = "SIGINT" | "SIGTERM" | "SIGKILL" | "SIGQUIT" | "SIGHUP" | "SIGUSR1" | "SIGUSR2";

/**
 * How adapters start processes, so they don't know whether a job runs in a
 * VM or in the Super Space on the host (harnesses.md §2, guest-agent.md §3).
 */
export interface ProcessLauncher {
  start(opts: {
    user: string;
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    label: string;
    jobId?: string;
    /** Run on a terminal of this size: stdout is the terminal, stderr is empty, and input is typed into it. */
    pty?: { cols: number; rows: number };
    /**
     * Give it a process group of its own and end whatever is left in it once it exits, so a service leaves nothing
     * behind (services.md). Signals already reach the whole group in a VM.
     */
    killGroupOnExit?: boolean;
  }): Promise<HarnessProcess>;
  /**
   * Runs one of TurnPanel's own harness install recipes as root where the launcher can (a space VM, through a
   * dedicated guest agent method). Launchers without it (the host) run the install as the service account.
   */
  installHarness?(recipe: HarnessInstallRecipe): Promise<HarnessProcess>;
  /** Writes a file as the user (configs, file-mode secrets), removed with the job's processes when `removeWithJob`. */
  writeFile(opts: {
    user: string;
    path: string;
    bytes: Uint8Array;
    mode: number;
    removeWithJob?: string;
  }): Promise<void>;
  /**
   * Reads a file as the user, or undefined when there is none; any other failure throws. The credential broker reads
   * back a harness's sign-in file with it (harnesses.md §6).
   */
  readFile?(opts: { user: string; path: string }): Promise<Uint8Array | undefined>;
  /** Removes a file as the user; a missing file is no error. */
  removeFile?(opts: { user: string; path: string }): Promise<void>;
  /**
   * Points a harness's own skills folder at the space's skills, as the user (`SkillsLink`, memory-and-skills.md
   * section 9). Answers the names of the skills it moved into the space's skills from the harness's folder.
   */
  linkSkills?(opts: SkillsLink): Promise<string[]>;
  /**
   * Ends every process still running for a job that a previous server started (a space VM keeps them across a server
   * restart, guest-agent.md section 5). Throws while the space can't be reached. Launchers whose processes go with the
   * server (the host) have nothing to end.
   */
  endJobProcesses?(jobId: string): Promise<void>;
}

import type { HarnessInstallRecipe } from "../runtime/types.js";
import type { SkillsLink } from "./skills-link.js";

export interface JobLaunch {
  /** A text-only turn for server-owned background work. */
  backgroundCompletion?: boolean;
  /** Actual isolation boundary, supplied by the space owner. */
  spaceRuntime?: "container" | "vm" | "host";
  /** The space's base image version, for diagnostics (a space on an older image lacks what a newer one has). */
  spaceImage?: string;
  spaceId: string;
  jobId: string;
  /** The harness's own session reference from an earlier process, to resume. */
  resumeFrom?: string;
  /**
   * Start a new session as a copy of this harness session (a fork, jobs.md section 5b). Never set together
   * with `resumeFrom`. Only for harnesses with `capabilities.rewind`.
   */
  forkFrom?: string;
  /**
   * After the session is open, drop the user message with this zero-based ordinal and everything after it.
   * The session's `resumeRef` is the one to resume from afterwards. Only for harnesses with `capabilities.rewind`.
   */
  rewindTo?: number;
  /**
   * The conversation so far, for a job that has a transcript but no session of this harness's own (one
   * imported from v1). Never set with `resumeFrom` or `forkFrom`. A harness that can take it reports how many
   * messages it took in `HarnessSession.continuedFrom`.
   */
  history?: PastMessage[];
  /** The Linux user: the job owner's `m-<shortid>` or `space-runner`. */
  user: string;
  workdir: string;
  model?: string;
  /** Options for the harness's own model (effort, fast mode), from `harnesses.models`. */
  modelOptions?: ModelOptions;
  permissionMode: string;
  env: Record<string, string>;
  files: SecretFile[];
  mcp: { url: string; token: string };
  /** Where the harness's processes run. */
  launcher: ProcessLauncher;
  /** The owner's home in the space (`/home/m-<shortid>`), for harness config and sessions. */
  home: string;
  /**
   * Folders outside the working folder that belong to the space and that jobs work in (its apps and skills), as
   * the harness sees them. A harness that limits itself to its working folder is told it may use these too.
   */
  spaceDirs?: string[];
  /** The space's skills folder (`/space/skills`) as the harness sees it, for a harness that loads skills natively. */
  skillsDir?: string;
  /**
   * TurnPanel's rules for this job (the same lines as the MCP server's instructions and `context.get`), for a
   * harness that takes system instructions at start, since not every harness reads MCP instructions.
   */
  guidance?: string[];
}

/** One message of a job's transcript, as a harness without its own session receives it (`JobLaunch.history`). */
export interface PastMessage {
  role: "user" | "assistant";
  text: string;
  /** ISO time the message was recorded. */
  at: string;
}

/** `feedback`: the note sent to the agent with a denial, only on an option marked `feedback`. */
export type RequestAnswer =
  | { kind: "approval"; optionId: string; feedback?: string }
  | { kind: "question"; answer: string }
  /** An MCP elicitation's answer; `content` (checked against the form by the job service) only when accepting a form. */
  | { kind: "elicitation"; action: ElicitationAction; content?: Record<string, unknown> };

/**
 * One running harness process for one job (harnesses.md §2). Adapters map the
 * harness's own stream to job event drafts and own nothing else: access,
 * storage, redaction and audit happen around them.
 *
 * Adapters must not emit `approval.resolved`, `question.answered` or `elicitation.resolved` for
 * answers given through `respond`: the job service records who answered.
 */
export interface HarnessSession {
  /** The harness's own session reference, saved so a later process can resume. */
  readonly resumeRef: string | undefined;
  /** How many messages of `JobLaunch.history` the harness took in; unset when it got none. */
  readonly continuedFrom?: number;
  send(message: UserMessage, turn: { turnId: string; messageId: string }): Promise<void>;
  steer?(message: UserMessage, turn: { turnId: string; messageId: string }): Promise<void>;
  /**
   * Switches the model from the next turn on. "restart": the running process can't, and a new one started on the job's
   * model can (`acp.modelEnv`), so the job's next turn gets one.
   */
  setModel?(model: string, options?: ModelOptions): Promise<"now" | "restart">;
  /** Only if capabilities.permissionSwitch. The mode is one of the harness's own, already checked. */
  setPermissionMode?(mode: string): Promise<PermissionSwitch>;
  respond(requestId: string, answer: RequestAnswer): Promise<void>;
  /**
   * Only if capabilities.questions. The person replied in the conversation instead of answering this question:
   * the harness is told it went unanswered, so the message steered after it is read as the reply. A question
   * already answered or declined (one of several asked together) is no error.
   */
  declineQuestion?(requestId: string): Promise<void>;
  compact?(): Promise<void>;
  /** Only if capabilities.stopTask. Stops one running background task (`task.updated`); the turn goes on. */
  stopTask?(taskId: string): Promise<void>;
  /**
   * Stops one of the harness's own sub-agents (`SubagentRef.key`) on its own: the job's turn and its other sub-agents
   * go on. The sub-agent's end comes as its tagged `turn.ended`. Throws when the harness can't stop that one alone.
   */
  stopSubagent?(key: string): Promise<void>;
  /**
   * The harness reports each sub-agent's end itself, also after a stop of the job's turn, which spares the ones running
   * in the background (ACP's sub-agent sessions). The job service then leaves them running when the turn is stopped.
   */
  readonly subagentsOutliveStop?: boolean;
  /** Cancel the current turn. */
  stop(): Promise<void>;
  /** End the process; the session can be resumed later. */
  close(): Promise<void>;
  /** Mapped events. Ends when the process exits; a thrown error means it crashed. */
  events: AsyncIterable<HarnessEvent>;
}

export interface HarnessAdapter {
  id: string;
  label: string;
  capabilities: HarnessCapabilities;
  /** The permission mode a space uses when it hasn't chosen one: the safest interactive mode. */
  defaultPermissionMode: string;
  start(job: JobLaunch): Promise<HarnessSession>;
}

/** A harness's own models as a running process reported them, so `harnesses.models` can offer them (harnesses.md section 3). */
export interface ReportedModels {
  items: HarnessModel[];
  defaultModel: string | null;
}

/** Where adapters hand the models a harness reported; the composition root keeps them per space. */
export type ModelReporter = (spaceId: string, harness: string, models: ReportedModels) => void;

/** Where adapters hand the account allowances a job reported, by the job's Linux user, for `harnesses.usage`. */
export type UsageReporter = (
  user: string,
  harness: string,
  windows: harnessTools.HarnessUsageWindow[],
  accountGeneration?: string,
) => void;
