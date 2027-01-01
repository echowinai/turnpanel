import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import { ApiError, type Job, type Principal, terminalTools } from "@turnpanel/api";
import { TerminalScreen } from "../harnesses/terminal-screen.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { GuestUsers } from "../runtime/guest-users.js";
import type { GuestAgentClient, GuestProcess } from "../runtime/types.js";
import type { TerminalTopicHooks } from "../stream/server.js";

import { matchPattern } from "./pattern.js";

const MAX_PER_PERSON = 5;
const MAX_PER_SPACE = 32;
const MAX_PER_JOB = 5;
const READ_LIMIT = 32_768;
type OpenOptions = {
  cols: number;
  rows: number;
  cwd?: string | undefined;
  command?: string | undefined;
  title?: string | undefined;
  env?: Record<string, string> | undefined;
};

type ReadOptions = {
  since?: number | undefined;
  snapshot?: boolean | undefined;
  waitFor?: string | undefined;
  regex?: boolean | undefined;
  timeoutMs: number;
};

interface Session {
  /** A one-shot command never accepts subscribers or input. */
  transient: boolean;
  director?: { spaceId: string; jobId: string };
  id: string;
  jobId?: string;
  title: string;
  controller: string | null;
  waiting?: string;
  activityAt: string;
  options: OpenOptions;
  cols: number;
  rows: number;
  cursor: number;
  readCursor: number;
  chunks: { cursor: number; text: string }[];
  outputBytes: number;
  lostThrough: number;
  decoder: TextDecoder;
  agentScreen: TerminalScreen;
  hidden: boolean;
  promptWaiting: boolean;
  /** A sensitive handoff the person hasn't finished yet (terminal.handToPerson). */
  handoff?: Handoff;
  promptTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  spaceId: string;
  personId: string;
  user: string;
  cwd: string;
  openedAt: string;
  proc: GuestProcess;
  /** What the terminal shows, kept by a real emulator so a page that attaches again gets the screen back exactly. */
  screen: TerminalScreen;
  listeners: Set<(event: terminalTools.TerminalEvent) => void>;
  exit: { code: number | null; signal: string | null } | undefined;
  /** Settles once `exit` is set and everyone was told, so a stop can wait for the process to be gone. */
  ended: Promise<void>;
  settle: () => void;
  idleTimer: NodeJS.Timeout | undefined;
  /** People attached to the screen now (a sidebar's Terminal page), apart from agent reads waiting on output. */
  viewers: number;
  /** Why it was stopped, for activity, once something asked it to stop. */
  stopReason?: TerminalStopReason;
}

/**
 * Why a terminal was stopped, as activity records it: the job's own `terminal.stop`, a person, the end-of-turn
 * cleanup of an idle session (terminal.md, "When the job is done"), the job being archived or deleted, or a
 * personal shell nobody watched.
 */
export type TerminalStopReason = "agent" | "person" | "idle-after-turn" | "job-archived" | "idle";

/** A running job terminal as the end-of-turn cleanup sees it (terminal.md, "When the job is done"). */
export interface JobTerminal {
  terminalId: string;
  title: string;
  /** Milliseconds since its last output (or since it started). */
  quietMs: number;
  /** Someone has its screen open. */
  watched: boolean;
  /** A person controls it, or a `terminal.handToPerson` is waiting on them: never closed, never asked about. */
  personHas: boolean;
  /** Its last line looks like a question. */
  waiting: boolean;
}

/** How a handoff ended: the person said they were done, turned it down, or the terminal ended first. */
export type HandoffOutcome = "finished" | "declined" | "ended";

interface Handoff {
  done: Promise<HandoffOutcome>;
  resolve(outcome: HandoffOutcome): void;
  /** Withdraws the request panel's question once the handoff ends some other way. */
  abort: AbortController;
}

/**
 * How long one terminal.handToPerson call waits for the person before it answers "still waiting". It stays well
 * under the tool-call timeouts harnesses apply, so the agent never loses track of a handoff that outlives one call.
 */
export const HANDOFF_WAIT_MS = 45_000;

/** How long a stop waits after SIGHUP before it sends SIGKILL, and how long it waits for the end after that. */
const STOP_GRACE_MS = 1000;
const STOP_WAIT_MS = 3000;

export interface TerminalDeps {
  /** The space's guest agent, or undefined when the space has no running VM (or runs on the host, which has no guest). */
  job?(spaceId: string, jobId: string): Job;
  mayControl?(principal: Principal, spaceId: string): boolean;
  /**
   * Asks the person, in the job's request panel, to finish in the terminal. Settles with their answer, or with
   * "cancelled" when the question was withdrawn (the signal aborted, or the job's turn ended).
   */
  handoff?(
    spaceId: string,
    jobId: string,
    terminalId: string,
    reason: string,
    signal: AbortSignal,
  ): Promise<"finished" | "declined" | "cancelled">;
  mayRun?(principal: Principal, target: string): boolean;
  approve?(spaceId: string, jobId: string, action: string, target?: string): Promise<void>;
  /**
   * A job's terminals changed (one started, changed state or ended), so open sidebars list them again. Bursts are
   * coalesced per space; personal shells never call it.
   */
  changed?(spaceId: string): void;
  activity?(
    spaceId: string,
    jobId: string | undefined,
    action: "terminal.started" | "terminal.stopped",
    terminalId: string,
    reason?: TerminalStopReason,
  ): void;
  agent(spaceId: string): GuestAgentClient | undefined;
  /** The person's Linux user in the space; a terminal never runs as anyone else. */
  linuxUser(personId: string, spaceId: string): string;
  /** Makes the person's user in the VM when it doesn't exist yet, the same way jobs and files do. */
  users: GuestUsers;
  /** No VM (Computer, a local space): there is no guest to open a terminal in. */
  onHost(spaceId: string): boolean;
  /** How long a terminal nobody watches lives. */
  idleMs?: number;
  /**
   * What the person's own shell gets besides the terminal's basics: what a job of theirs in the space gets, the
   * space's and their variables and secrets and their GitHub sign-in (secrets.md §2, §6). Called on every open, so
   * a variable added or changed since takes effect in the next terminal, without restarting the VM. File secrets
   * follow `processJobId`, the same lifetime the guest counts for the PTY. Egress bindings remain terminal-specific.
   */
  env?(o: {
    spaceId: string;
    personId: string;
    user: string;
    terminalId: string;
    processJobId: string;
  }): Record<string, string> | Promise<Record<string, string>>;
  /** The terminal's shell ended (or never started): what `env` set up for it can go. */
  ended?(terminalId: string): void;
}

/**
 * Terminals in a space's VM (screens.md section 5): a pty through the guest agent as the person's own Linux
 * user. Personal shells are private; job terminals share the screen with members and gate control.
 */
export class TerminalService implements TerminalTopicHooks {
  private readonly sessions = new Map<string, Session>();
  private readonly recovered = new Map<string, Promise<void>>();
  private readonly pending = new Set<{ spaceId: string; personId: string; jobId?: string }>();
  private readonly changeTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly d: TerminalDeps) {}

  private mine(principal: Principal, spaceId: string, terminalId: string, write = false): Session {
    const s = this.sessions.get(terminalId);
    if (
      !s ||
      s.transient ||
      s.spaceId !== spaceId ||
      !this.currentOwner(s) ||
      (principal.caller === "director"
        ? !principal.jobId ||
          s.director?.jobId !== principal.jobId ||
          s.director.spaceId !== principal.directorSpaceId ||
          s.personId !== principal.personId
        : principal.jobId
          ? s.jobId !== principal.jobId
          : !s.jobId && s.personId !== principal.personId)
    )
      throw new ApiError("not_found", "That terminal doesn't exist, or it isn't yours. Open a new one.");
    if (write && !principal.jobId && !this.writable(principal, s))
      throw new ApiError("forbidden", "This terminal is read-only until its owner hands you control.");
    if (write && principal.jobId && s.controller)
      throw new ApiError("conflict", "The person controls this terminal. Wait for them to give it back.");
    return s;
  }

  private currentOwner(s: Session): boolean {
    if (!s.jobId) return true;
    try {
      return this.d.job?.(s.spaceId, s.jobId).ownerId === s.personId;
    } catch {
      return false;
    }
  }

  /** The server cannot rehydrate old screens after a server restart; reap only PTYs it no longer owns. */
  recoverSpace(spaceId: string): Promise<void> {
    const existing = this.recovered.get(spaceId);
    if (existing) return existing;
    const agent = this.d.agent(spaceId);
    if (!agent) return Promise.resolve();
    const recovery = (async () => {
      const owned = new Set(
        [...this.sessions.values()]
          .filter((s) => s.spaceId === spaceId && !s.exit && this.currentOwner(s))
          .map((s) => s.proc.procId),
      );
      for (const proc of await agent.listProcesses())
        if (proc.label === "terminal" && proc.pty && !proc.exited && !owned.has(proc.procId))
          await agent.signal(proc.procId, "SIGKILL");
    })().catch((error) => {
      this.recovered.delete(spaceId);
      throw error;
    });
    this.recovered.set(spaceId, recovery);
    return recovery;
  }

  private writable(principal: Principal, s: Session): boolean {
    return (
      s.personId === principal.personId ||
      s.controller === principal.personId ||
      (s.personId === "space" && Boolean(this.d.mayControl?.(principal, s.spaceId)))
    );
  }

  async open(
    principal: Principal,
    spaceId: string,
    opts: OpenOptions,
  ): Promise<{ terminalId: string; topic: string }> {
    const session = await this.launch(principal, spaceId, opts, false);
    return { terminalId: session.id, topic: `terminal:${spaceId}:${session.id}` };
  }

  async run(principal: Principal, spaceId: string, opts: { command: string; cwd?: string | undefined }) {
    if (principal.caller !== "director" && principal.caller !== "session")
      throw new ApiError("forbidden", "Quick commands run as a signed-in person.");
    if (principal.caller === "director" && spaceId === principal.directorSpaceId)
      throw new ApiError("invalid_input", "Pass the target project space to terminal.run.");
    const s = await this.launch(
      principal,
      spaceId,
      {
        ...opts,
        cols: terminalTools.DEFAULT_COLS,
        rows: terminalTools.DEFAULT_ROWS,
      },
      true,
    );
    const timedOut = !(await this.untilEnded(s, 30_000));
    if (timedOut) {
      await this.closeSession(s, "agent");
      await this.untilEnded(s);
    }
    try {
      const { output, exitCode, truncated } = await this.readSession(s, { timeoutMs: 0 });
      return { output, exitCode, timedOut, truncated };
    } finally {
      void s.ended.then(() => {
        s.screen.dispose();
        s.agentScreen.dispose();
      });
    }
  }

  private async launch(
    principal: Principal,
    spaceId: string,
    opts: OpenOptions,
    transient: boolean,
  ): Promise<Session> {
    // A Director job is local to its home space. Only ordinary jobs own a guest process in this space.
    if (principal.caller === "director" && spaceId === principal.directorSpaceId)
      throw new ApiError("invalid_input", "Choose a target project space.");
    const jobId = transient || principal.caller === "director" ? undefined : principal.jobId;
    const job = jobId ? this.d.job?.(spaceId, jobId) : undefined;
    if (jobId && (!job || job.archivedAt)) throw new ApiError("conflict", "The job is no longer active.");
    const personId = job?.ownerId ?? principal.personId;
    if (!personId) throw new ApiError("unauthenticated", "Sign in first.");
    if (this.d.onHost(spaceId))
      throw new ApiError(
        "conflict",
        "This space runs directly on the host and has no VM. Open a terminal on the machine itself.",
      );
    const agent = this.d.agent(spaceId);
    if (!agent)
      throw new ApiError(
        "space_offline",
        "The space's VM isn't running, so there is no terminal to open. It starts on its own; try again shortly.",
      );
    let director: Session["director"];
    if (principal.caller === "director") {
      if (!principal.jobId || !principal.directorSpaceId || !this.d.approve)
        throw new ApiError("forbidden", "Use terminal.run for short commands in a project space.");
      if (opts.env && Object.keys(opts.env).length)
        throw new ApiError(
          "invalid_input",
          "Put non-secret environment assignments in the command so they appear in the approval.",
        );
      director = { spaceId: principal.directorSpaceId, jobId: principal.jobId };
      await this.d.approve(
        director.spaceId,
        director.jobId,
        `Run in ${spaceId} (directory: ${opts.cwd ?? "home"})\n${opts.command ?? "Open interactive shell"}`,
        spaceId,
      );
      if (!this.d.mayRun?.(principal, spaceId))
        throw new ApiError("forbidden", "Director no longer has access to run this command.");
    }
    if (principal.caller === "job" && jobId)
      await this.d.approve?.(spaceId, jobId, `Start terminal: ${opts.command ?? "shell"}`);
    const spaceOpen = [...this.sessions.values()].filter((s) => s.spaceId === spaceId && !s.exit).concat([]);
    const pending = [...this.pending].filter((s) => s.spaceId === spaceId);
    if (
      spaceOpen.length + pending.length >= MAX_PER_SPACE ||
      (jobId &&
        spaceOpen.filter((s) => s.jobId === jobId).length + pending.filter((s) => s.jobId === jobId).length >=
          MAX_PER_JOB)
    )
      throw new ApiError("quota_exceeded", "Too many terminals. Stop an existing session first.");
    const open = [...this.sessions.values()].filter(
      (s) => s.personId === personId && s.spaceId === spaceId && !s.exit,
    );
    if (open.length + pending.filter((s) => s.personId === personId).length >= MAX_PER_PERSON)
      throw new ApiError(
        "quota_exceeded",
        `You have ${MAX_PER_PERSON} terminals open in this space. Close one first.`,
      );
    const reservation = { spaceId, personId, ...(jobId ? { jobId } : {}) };
    this.pending.add(reservation);
    try {
      await this.recoverSpace(spaceId);
      const size = terminalTools.clampTerminalSize(opts.cols, opts.rows);
      const user = this.d.linuxUser(personId, spaceId);
      const cwd = opts.cwd ?? job?.workdir ?? `/home/${user}`;
      // The person may never have run anything here, so their user may not exist yet; this does nothing when it does.
      await this.d.users.ensure(spaceId, agent, user);
      const id = `term_${randomUUID().slice(0, 12)}`;
      let proc: GuestProcess;
      try {
        const env = await this.d.env?.({
          spaceId,
          personId,
          user,
          terminalId: id,
          processJobId: jobId ?? id,
        });
        proc = await this.d.users.as(spaceId, agent, user, () =>
          agent.startProcess({
            user,
            argv: opts.command ? ["/bin/bash", "-lc", opts.command] : ["/bin/bash", "-l"],
            cwd,
            env: { ...opts.env, ...env, TERM: "xterm-256color", LANG: "C.UTF-8" },
            pty: size,
            jobId: jobId ?? id,
            label: "terminal",
          }),
        );
      } catch (error) {
        this.d.ended?.(id);
        throw error;
      }
      let settle = () => {};
      const ended = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const session: Session = {
        id,
        transient,
        ...(director ? { director } : {}),
        ...(jobId ? { jobId } : {}),
        title: opts.title?.trim() || opts.command?.slice(0, 160) || "bash",
        controller: null,
        activityAt: new Date().toISOString(),
        options: { ...opts, cwd },
        ...size,
        cursor: 0,
        readCursor: 0,
        chunks: [],
        outputBytes: 0,
        lostThrough: 0,
        decoder: new TextDecoder(),
        agentScreen: new TerminalScreen(size, { unicode11: true }),
        hidden: false,
        promptWaiting: false,
        spaceId,
        personId,
        user,
        cwd,
        openedAt: new Date().toISOString(),
        proc,
        screen: new TerminalScreen(size, { unicode11: true }),
        listeners: new Set(),
        exit: undefined,
        ended,
        settle,
        idleTimer: undefined,
        viewers: 0,
      };
      let activeOwner = director ? Boolean(this.d.mayRun?.(principal, spaceId)) : true;
      if (jobId) {
        try {
          const current = this.d.job?.(spaceId, jobId);
          activeOwner = Boolean(current && !current.archivedAt && current.ownerId === personId);
        } catch {
          activeOwner = false;
        }
      }
      if (!activeOwner) {
        await agent.signal(proc.procId, "SIGKILL").catch(() => {});
        session.screen.dispose();
        session.agentScreen.dispose();
        this.d.ended?.(id);
        throw new ApiError(
          "conflict",
          "The job moved, was archived or changed owner while the terminal started.",
        );
      }
      this.sessions.set(session.id, session);
      this.d.activity?.(spaceId, session.jobId, "terminal.started", id);
      this.notifyChanged(session);
      void this.pump(session);
      if (!transient) this.armIdle(session);
      return session;
    } finally {
      this.pending.delete(reservation);
    }
  }

  /** The caller's terminals in a space that are still held, oldest first, so a reloaded page can attach again. */
  list(principal: Principal, spaceId: string): terminalTools.TerminalSummary[] {
    return [...this.sessions.values()]
      .filter(
        (s) =>
          !s.transient &&
          s.spaceId === spaceId &&
          this.currentOwner(s) &&
          (principal.caller === "director"
            ? s.personId === principal.personId || Boolean(s.jobId)
            : principal.jobId
              ? s.jobId === principal.jobId
              : s.personId === principal.personId || Boolean(s.jobId)),
      )
      .map((s) => this.summary(s));
  }

  private summary(s: Session): terminalTools.TerminalSummary {
    return {
      terminalId: s.id,
      topic: `terminal:${s.spaceId}:${s.id}`,
      cwd: s.cwd,
      openedAt: s.openedAt,
      running: !s.exit,
      title: s.title,
      personId: s.personId,
      ...(s.jobId ? { jobId: s.jobId } : {}),
      controller: s.controller,
      ...(s.waiting || s.promptWaiting ? { waiting: s.waiting ?? "Waiting for input" } : {}),
      activityAt: s.activityAt,
      cols: s.cols,
      rows: s.rows,
      exitCode: s.exit?.code ?? null,
    };
  }

  private state(s: Session, typing?: "agent" | "person"): void {
    const event: terminalTools.TerminalEvent = {
      type: "state",
      session: this.summary(s),
      ...(typing ? { typing } : {}),
    };
    for (const l of s.listeners) l(event);
    this.notifyChanged(s);
  }

  /** Tells open sidebars a job's terminals changed, at most once per 100 ms per space (a person types fast). */
  private notifyChanged(s: Session, now = false): void {
    if (!s.jobId || !this.d.changed) return;
    const pending = this.changeTimers.get(s.spaceId);
    if (pending && !now) return;
    clearTimeout(pending);
    const fire = () => {
      this.changeTimers.delete(s.spaceId);
      this.d.changed?.(s.spaceId);
    };
    if (now) {
      fire();
      return;
    }
    const timer = setTimeout(fire, 100);
    timer.unref();
    this.changeTimers.set(s.spaceId, timer);
  }

  private async pump(s: Session): Promise<void> {
    try {
      for await (const chunk of s.proc.output) {
        // The screen takes the bytes first and the listeners hear them once the screen has parsed them, so a
        // subscriber that attaches between two chunks gets a replay that already holds exactly the chunks before it.
        const data = Buffer.from(chunk).toString("base64");
        s.activityAt = new Date().toISOString();
        if (s.promptWaiting) {
          s.promptWaiting = false;
          this.state(s);
        }
        // Keep a separate agent screen. No bytes produced during person control enter it, including echo.
        const text = s.decoder.decode(chunk, { stream: true });
        if (!s.hidden) {
          s.agentScreen.write(chunk);
          s.cursor++;

          const kept = Buffer.byteLength(text) > 131072 ? text.slice(-32768) : text;
          if (kept !== text) s.lostThrough = s.cursor;
          s.chunks.push({ cursor: s.cursor, text: kept });
          s.outputBytes += Buffer.byteLength(kept);
          while (s.outputBytes > 131072 && s.chunks.length) {
            const dropped = s.chunks.shift();
            s.outputBytes -= Buffer.byteLength(dropped?.text ?? "");
            s.lostThrough = dropped?.cursor ?? s.lostThrough;
          }
        }
        s.screen.write(chunk, () => {
          for (const l of s.listeners) l({ type: "output", data });
          clearTimeout(s.promptTimer);
          if (s.jobId && !s.hidden && !s.exit) {
            s.promptTimer = setTimeout(() => {
              const last = s.agentScreen.text().split("\n").at(-1) ?? "";
              if (!s.hidden && !s.exit && /(?:[?:]\s*$|\[y\/n\]|press (?:enter|any key))/i.test(last)) {
                s.promptWaiting = true;
                this.state(s);
              }
            }, 750);
            s.promptTimer.unref();
          }
        });
      }
    } catch {
      // The connection to the VM dropped: the terminal ends below with whatever exit the agent reported.
    }
    await s.screen.settled();
    clearTimeout(s.promptTimer);
    // A pending SIGKILL from a stop still goes out: the guest sends it to whatever the shell left running.
    s.promptWaiting = false;
    delete s.waiting;
    this.endHandoff(s, "ended");
    s.exit = (await s.proc.exited) ?? { code: null, signal: null };
    this.d.ended?.(s.id);
    this.d.activity?.(s.spaceId, s.jobId, "terminal.stopped", s.id, s.stopReason);
    this.state(s);
    // The sidebar shows the end straight away rather than with the next coalesced change.
    this.notifyChanged(s, true);
    for (const l of s.listeners) l({ type: "exit", code: s.exit.code, signal: s.exit.signal });
    s.settle();
    // A quick command has no subscribers. Its caller still holds the session for the final read.
    if (s.transient) {
      this.sessions.delete(s.id);
      return;
    }
    // Keep the session for a short while so a late subscriber sees the end, then forget it.
    setTimeout(() => {
      this.sessions.delete(s.id);
      s.screen.dispose();
      s.agentScreen.dispose();
      this.notifyChanged(s, true);
    }, 60_000).unref();
  }

  private armIdle(s: Session): void {
    clearTimeout(s.idleTimer);
    if (s.jobId || s.listeners.size > 0 || s.exit) return;
    s.idleTimer = setTimeout(() => void this.closeSession(s, "idle"), this.d.idleMs ?? 15 * 60_000);
    s.idleTimer.unref();
  }

  attach(
    principal: Principal,
    spaceId: string,
    terminalId: string,
    send: (event: unknown) => void,
  ): () => void {
    const s = this.mine(principal, spaceId, terminalId);
    clearTimeout(s.idleTimer);
    const writable = () => this.writable(principal, s);
    const listener = (e: terminalTools.TerminalEvent) =>
      send(e.type === "state" ? { ...e, writable: writable() } : e);
    // Replay and registration happen in one step: the screen holds every chunk whose listeners have been told, and
    // the next chunk's listeners include this one, so nothing is sent twice or skipped.
    send({
      type: "replay",
      data: Buffer.from(s.screen.serialize()).toString("base64"),
    } satisfies terminalTools.TerminalEvent);
    if (s.jobId) send({ type: "state", session: this.summary(s), writable: writable() });
    if (s.exit)
      send({ type: "exit", code: s.exit.code, signal: s.exit.signal } satisfies terminalTools.TerminalEvent);
    s.listeners.add(listener);
    s.viewers++;
    let gone = false;
    return () => {
      s.listeners.delete(listener);
      if (!gone) s.viewers--;
      gone = true;
      this.armIdle(s);
    };
  }

  input(principal: Principal, spaceId: string, terminalId: string, input: unknown): void {
    const s = this.mine(principal, spaceId, terminalId, true);
    const parsed = terminalTools.terminalInput.safeParse(clampResize(input));
    if (!parsed.success)
      throw new ApiError("invalid_input", "A terminal takes {data} to type or {resize} to resize.");
    const agent = this.d.agent(spaceId);
    if (!agent || s.exit) return;
    if ("data" in parsed.data) {
      if (parsed.data.data.length > 16384)
        throw new ApiError("invalid_input", "Paste at most 16 KB at once.");
      // Human input travels directly to the PTY, never through job events or tool calls.
      if (s.jobId && !s.hidden) {
        s.hidden = true;
        s.controller = principal.personId ?? null;
      }
      s.promptWaiting = false;
      clearTimeout(s.promptTimer);
      this.state(s, "person");
      void agent.input(s.proc.procId, parsed.data.data).catch(() => {});
    } else {
      const { cols, rows } = parsed.data.resize;
      s.cols = cols;
      s.rows = rows;
      s.screen.resize(cols, rows);
      s.agentScreen.resize(cols, rows);
      void agent.resize(s.proc.procId, cols, rows).catch(() => {});
      if (s.jobId) this.state(s);
    }
  }

  /** Stops a terminal and waits until its process is gone, so the caller's next look shows it ended. */
  async close(principal: Principal, spaceId: string, terminalId: string): Promise<void> {
    const s = this.mine(principal, spaceId, terminalId, true);
    await this.closeSession(s, principal.jobId ? "agent" : "person");
    await this.untilEnded(s);
  }

  /** Waits for a stopped session's process to be gone, at most the stop's grace and wait. */
  private async untilEnded(s: Session, timeout = STOP_GRACE_MS + STOP_WAIT_MS): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      s.ended,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeout);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    return Boolean(s.exit);
  }

  async send(
    principal: Principal,
    spaceId: string,
    id: string,
    input: string,
    keys: Array<keyof typeof terminalTools.TERMINAL_KEYS> = [],
  ): Promise<void> {
    const s = this.mine(principal, spaceId, id, true);
    if (principal.caller === "director" && s.director) {
      if (!this.d.approve) throw new ApiError("forbidden", "Terminal approval is unavailable.");
      await this.d.approve(
        s.director.spaceId,
        s.director.jobId,
        `Send to ${spaceId} in ${s.title}\n${input} ${keys.join(" ")}`,
        spaceId,
      );
      if (!this.d.mayRun?.(principal, spaceId))
        throw new ApiError("forbidden", "Director no longer has access.");
    }
    if (principal.caller === "job" && principal.jobId)
      await this.d.approve?.(spaceId, principal.jobId, `Type into terminal: ${s.title}`);
    this.mine(principal, spaceId, id, true);
    if (s.exit) throw new ApiError("conflict", "The terminal has exited.");
    await this.d
      .agent(spaceId)
      ?.input(s.proc.procId, input + keys.map((k) => terminalTools.TERMINAL_KEYS[k]).join(""));
    s.promptWaiting = false;
    clearTimeout(s.promptTimer);
    this.state(s, "agent");
  }

  control(principal: Principal, spaceId: string, id: string, take: boolean, personId?: string): void {
    const s = this.mine(principal, spaceId, id, true);
    if (
      personId &&
      s.personId !== principal.personId &&
      !(s.personId === "space" && this.d.mayControl?.(principal, spaceId))
    )
      throw new ApiError("forbidden", "Only the owner can hand this terminal to another member.");
    if (!take) {
      this.endHandoff(s, "finished");
      this.release(s);
      return;
    }
    s.controller = personId ?? principal.personId ?? null;
    s.hidden = true;
    this.state(s);
  }

  /** Control goes back to the agent, which sees only what the terminal prints from now on. */
  private release(s: Session): void {
    s.controller = null;
    s.hidden = false;
    delete s.waiting;
    // Discard sensitive screen cells rather than copying the person's screen into agent reads.
    s.agentScreen.dispose();
    s.agentScreen = new TerminalScreen({ cols: s.cols, rows: s.rows }, { unicode11: true });
    s.chunks = [];
    s.outputBytes = 0;
    s.readCursor = s.cursor;
    s.decoder = new TextDecoder();
    this.state(s);
  }

  /**
   * Hides the terminal from the agent and asks its person to finish in it. The person ends the handoff with I'm done,
   * in the request panel or on the terminal itself. The call waits at most `waitMs` and then answers that the person
   * is still busy, so a slow person never outlasts the harness's tool timeout; calling again keeps waiting on the same
   * handoff rather than starting a second one.
   */
  async handToPerson(
    principal: Principal,
    spaceId: string,
    id: string,
    reason: string,
    waitMs = HANDOFF_WAIT_MS,
  ): Promise<{ finished: boolean; outcome?: HandoffOutcome }> {
    const found = this.mine(principal, spaceId, id);
    const s = found.handoff ? found : this.mine(principal, spaceId, id, true);
    if (s.exit) throw new ApiError("conflict", "The terminal has exited.");
    let h = s.handoff;
    if (!h) {
      let resolve!: (outcome: HandoffOutcome) => void;
      const done = new Promise<HandoffOutcome>((r) => {
        resolve = r;
      });
      const started: Handoff = { done, resolve, abort: new AbortController() };
      h = started;
      s.handoff = started;
      s.waiting = reason;
      s.controller = s.personId;
      s.hidden = true;
      this.state(s);
      if (s.jobId && this.d.handoff) {
        void this.d
          .handoff(spaceId, s.jobId, id, reason, started.abort.signal)
          .then((answer) => {
            // Withdrawn questions (the turn ended) leave the terminal waiting: I'm done on the terminal still ends it.
            if (s.handoff !== started || answer === "cancelled") return;
            this.giveBack(s, answer);
          })
          .catch(() => {});
      }
    }
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      h.done,
      new Promise<undefined>((r) => {
        timer = setTimeout(() => r(undefined), waitMs);
      }),
    ]);
    clearTimeout(timer);
    return outcome ? { finished: true, outcome } : { finished: false };
  }

  /** The handoff is over: the request panel's question goes and a waiting handToPerson call answers. */
  private endHandoff(s: Session, outcome: HandoffOutcome): void {
    const h = s.handoff;
    if (!h) return;
    delete s.handoff;
    h.abort.abort();
    h.resolve(outcome);
  }

  /** Control returns to the agent after a handoff the person answered in the request panel. */
  private giveBack(s: Session, outcome: "finished" | "declined"): void {
    this.endHandoff(s, outcome);
    this.release(s);
  }

  async read(principal: Principal, spaceId: string, opts: ReadOptions & { sessionId: string }) {
    return this.readSession(this.mine(principal, spaceId, opts.sessionId), opts);
  }

  private async readSession(s: Session, opts: ReadOptions) {
    const since = opts.since ?? s.readCursor;

    const until = Date.now() + opts.timeoutMs;
    let lastCursor = s.cursor;
    let idleSince = Date.now();
    let output = "";
    let matched = false;
    let renderedCursor = -1;
    let renderedCols = 0;
    let renderedRows = 0;
    do {
      await s.agentScreen.settled();
      if (s.hidden) {
        // Wait for the person to give it back (a state change), up to the read's timeout.
        output = "[Output hidden while the person controls this terminal]";
        renderedCursor = -1;
        if (s.exit || Date.now() >= until) break;
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            s.listeners.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, Math.max(0, until - Date.now()));
          s.listeners.add(wake);
        });
        idleSince = Date.now();
        continue;
      }
      if (s.cursor !== lastCursor) {
        idleSince = Date.now();
        lastCursor = s.cursor;
      }
      if (renderedCursor !== s.cursor || renderedCols !== s.cols || renderedRows !== s.rows) {
        renderedCursor = s.cursor;
        renderedCols = s.cols;
        renderedRows = s.rows;
        if (opts.snapshot) output = s.agentScreen.text();
        else {
          const temp = new TerminalScreen({ cols: s.cols, rows: s.rows }, { unicode11: true });
          for (const c of s.chunks) if (c.cursor > since) temp.write(c.text);
          await temp.settled();
          output = temp.text();
          temp.dispose();
        }
        matched =
          opts.waitFor !== undefined &&
          (opts.regex ? await matchPattern(output, opts.waitFor) : output.includes(opts.waitFor));
      }
      if (matched || s.exit || (!opts.waitFor && Date.now() - idleSince >= 150) || Date.now() >= until) break;
      if (s.cursor !== renderedCursor) continue;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          s.listeners.delete(wake);
          resolve();
        };
        const idleWait = opts.waitFor
          ? until - Date.now()
          : Math.min(until - Date.now(), 150 - (Date.now() - idleSince));
        const timer = setTimeout(wake, Math.max(0, idleWait));
        s.listeners.add(wake);
      });
    } while (Date.now() <= until);
    const truncated = output.length > READ_LIMIT || (s.lostThrough > 0 && since <= s.lostThrough);
    if (truncated) output = `[Earlier output truncated]\n${output.slice(-READ_LIMIT)}`;
    s.readCursor = s.cursor;
    return {
      output,
      cursor: s.cursor,
      matched,
      timedOut: !matched && Boolean(opts.waitFor) && Date.now() >= until,
      truncated,
      running: !s.exit,
      exitCode: s.exit?.code ?? null,
      hidden: s.hidden,
      ...(s.handoff ? { waitingForPerson: true } : {}),
    };
  }

  async restart(principal: Principal, spaceId: string, id: string) {
    const s = this.mine(principal, spaceId, id, true);
    await this.closeSession(s);
    const exit = await s.proc.exited;
    await s.screen.settled();
    s.exit ??= exit ?? { code: null, signal: null };
    const opened = await this.open(
      { ...principal, ...(s.jobId ? { jobId: s.jobId } : {}) },
      spaceId,
      s.options,
    );
    return { ...opened, sessionId: opened.terminalId };
  }

  async closeJob(spaceId: string, jobId: string): Promise<void> {
    for (const s of this.sessions.values())
      if (
        (s.spaceId === spaceId && s.jobId === jobId) ||
        (s.director?.spaceId === spaceId && s.director.jobId === jobId)
      )
        await this.closeSession(s, "job-archived");
  }

  /** The job's running terminals, for the end-of-turn cleanup (terminal.md, "When the job is done"). */
  jobTerminals(spaceId: string, jobId: string, now = Date.now()): JobTerminal[] {
    return [...this.sessions.values()]
      .filter((s) => s.spaceId === spaceId && s.jobId === jobId && !s.exit && !s.stopReason)
      .map((s) => ({
        terminalId: s.id,
        title: s.title,
        quietMs: Math.max(0, now - Date.parse(s.activityAt)),
        watched: s.viewers > 0,
        personHas: Boolean(s.controller || s.waiting || s.handoff),
        waiting: s.promptWaiting,
      }));
  }

  /**
   * Stops one of a job's terminals for the end-of-turn cleanup or the person's answer to it, and waits for it to end.
   * Never one a person controls or a handoff waits on: false then, and for one that is gone or not the job's.
   */
  async stopForJob(
    spaceId: string,
    jobId: string,
    terminalId: string,
    reason: "idle-after-turn" | "person",
  ): Promise<boolean> {
    const s = this.sessions.get(terminalId);
    if (!s || s.spaceId !== spaceId || s.jobId !== jobId || s.exit) return false;
    if (s.controller || s.waiting || s.handoff) return false;
    await this.closeSession(s, reason);
    await this.untilEnded(s);
    return true;
  }

  private async closeSession(s: Session, reason?: TerminalStopReason): Promise<void> {
    clearTimeout(s.idleTimer);
    clearTimeout(s.promptTimer);
    if (s.exit) return;
    const agent = this.d.agent(s.spaceId);
    if (!agent) return;
    if (reason) s.stopReason ??= reason;
    await agent.signal(s.proc.procId, "SIGHUP").catch(() => {});
    if (!s.exit) {
      clearTimeout(s.killTimer);
      // The delayed signal still targets this guest if the space lookup has shut down.
      s.killTimer = setTimeout(() => {
        void agent.signal(s.proc.procId, "SIGKILL").catch(() => {});
      }, STOP_GRACE_MS);
      s.killTimer.unref();
    }
  }

  /** The space's VM stopped or was removed: its terminals end with it. */
  closeSpace(spaceId: string): void {
    this.recovered.delete(spaceId);
    for (const s of this.sessions.values()) if (s.spaceId === spaceId) clearTimeout(s.idleTimer);
  }

  async stopAll(): Promise<void> {
    for (const s of this.sessions.values()) await this.closeSession(s);
  }
}

/** A resize that is out of range or not whole is brought inside the limits instead of being refused. */
function clampResize(input: unknown): unknown {
  const resize = (input as { resize?: { cols?: unknown; rows?: unknown } } | null)?.resize;
  if (!resize || typeof resize !== "object") return input;
  return { resize: terminalTools.clampTerminalSize(resize.cols, resize.rows) };
}

/** What the agent should do next after one terminal.handToPerson call. */
function handoffNote(outcome: HandoffOutcome | undefined): string {
  if (outcome === "finished")
    return "The person is done and gave the terminal back. Read on with terminal.read; earlier output stays hidden.";
  if (outcome === "declined")
    return "The person declined and gave the terminal back. Ask them in chat how to continue; don't retry the sensitive step yourself.";
  if (outcome === "ended") return "The terminal ended before the person finished.";
  return "The person hasn't finished yet. Call terminal.handToPerson again with the same sessionId to keep waiting, or terminal.read with a timeout; don't type in the meantime.";
}

export function registerTerminalTools(registry: ToolRegistry, deps: { terminals: TerminalService }): void {
  registry.implement(terminalTools.terminalRun, (input, ctx) =>
    deps.terminals.run(ctx.principal, ctx.spaceId as string, input),
  );
  registry.implement(terminalTools.terminalStart, async (input, ctx) => {
    const opened = await deps.terminals.open(ctx.principal, ctx.spaceId as string, input);
    return { ...opened, sessionId: opened.terminalId };
  });
  registry.implement(terminalTools.terminalSend, async (input, ctx) => {
    await deps.terminals.send(ctx.principal, ctx.spaceId as string, input.sessionId, input.input, input.keys);
    return { ok: true as const };
  });
  registry.implement(terminalTools.terminalRead, (input, ctx) =>
    deps.terminals.read(ctx.principal, ctx.spaceId as string, input),
  );
  registry.implement(terminalTools.terminalStop, async (input, ctx) => {
    await deps.terminals.close(ctx.principal, ctx.spaceId as string, input.sessionId);
    return { ok: true as const };
  });
  registry.implement(terminalTools.terminalControl, (input, ctx) => {
    deps.terminals.control(ctx.principal, ctx.spaceId as string, input.sessionId, input.take, input.personId);
    return { ok: true as const };
  });
  registry.implement(terminalTools.terminalHandToPerson, async (input, ctx) => {
    const r = await deps.terminals.handToPerson(
      ctx.principal,
      ctx.spaceId as string,
      input.sessionId,
      input.reason,
    );
    return { ok: true as const, ...r, note: handoffNote(r.finished ? r.outcome : undefined) };
  });
  registry.implement(terminalTools.terminalRestart, (input, ctx) =>
    deps.terminals.restart(ctx.principal, ctx.spaceId as string, input.sessionId),
  );
  registry.implement(terminalTools.terminalOpen, (input, ctx) =>
    deps.terminals.open(ctx.principal, ctx.spaceId as string, input),
  );
  registry.implement(terminalTools.terminalList, async (_input, ctx) => ({
    items: deps.terminals.list(ctx.principal, ctx.spaceId as string),
  }));
  registry.implement(terminalTools.terminalClose, async (input, ctx) => {
    await deps.terminals.close(ctx.principal, ctx.spaceId as string, input.terminalId);
    return { ok: true as const };
  });
}
