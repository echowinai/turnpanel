import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import type { LocalSpeech } from "@turnpanel/api/tools/voice";
import type { VoiceState } from "@turnpanel/api/voice-live";
import { inspectSpeech } from "@turnpanel/api/voice-live";
import { SpeechGate } from "./speech-gate.js";
import type { EngineHost, EngineInit, EngineSession, VoiceEngine } from "./types.js";

/** One request to the worker: transcribe samples, or say a line. */
interface Task {
  id: number;
  request: { pcm: string } | { text: string; model: LocalSpeech; more?: boolean };
  trace?: import("./trace.js").Trace;
  chunks?: number;
  audio?(pcm: Int16Array, sent?: (seq: number) => void): void;
  done(text: string | undefined): void;
  abort(): void;
  report: EngineHost["sink"]["error"];
  cancelled?: boolean;
}

const REQUEST_TIMEOUT_MS = 90_000;
const IDLE_SHUTDOWN_MS = 300_000;
/** Bound each speech request and share the worker between long replies. */
const MAX_LINE_CHARS = 220;

/** Cuts a sentence that is too long for one line at a clause, else at a space. */
export function speechLines(text: string): string[] {
  const lines: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_LINE_CHARS) {
    const head = rest.slice(0, MAX_LINE_CHARS);
    const clause = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "), head.lastIndexOf(": "));
    const cut = clause > 60 ? clause + 1 : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : MAX_LINE_CHARS;
    lines.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) lines.push(rest);
  return lines;
}

/**
 * Local speech for a hands-free conversation with a job (voice.md section 3, "Local voice"). One warm worker
 * bounds resident model memory and serves one request at a time, so requests from every session wait in one
 * line. A line being spoken can be cancelled without losing the worker.
 */
export class LocalEngine implements VoiceEngine {
  readonly id = "local";
  private child?: ChildProcessWithoutNullStreams;
  private readonly tasks: Task[] = [];
  private nextId = 1;
  private readonly sessions = new Set<EngineHost["sink"]["error"]>();
  private idle?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  constructor(private readonly executable: string) {}

  availability() {
    if (isAbsolute(this.executable)) {
      try {
        accessSync(this.executable, constants.X_OK);
        if (!statSync(this.executable).isFile())
          return { available: false as const, reason: "Expected a speech worker file." };
        return { available: true as const };
      } catch {
        /* Worker removed or not executable. */
      }
    }
    return { available: false as const, reason: "Check the local speech worker path and permissions." };
  }

  shutdown() {
    this.stopWorker("shutdown");
  }

  private stopWorker(reason: "failure" | "timeout" | "shutdown") {
    clearTimeout(this.idle);
    clearTimeout(this.watchdog);
    const child = this.child;
    this.child = undefined;
    child?.kill("SIGKILL");
    // Snapshot before callbacks can close a session or start a new worker.
    // Every request needs cleanup, but each session gets just one error.
    const reports = new Set(reason === "failure" ? this.sessions : []);
    const tasks = this.tasks.splice(0);
    const timedOut = reason === "timeout" && !tasks[0]?.cancelled ? tasks[0]?.report : undefined;
    for (const task of tasks) {
      if (task.cancelled) continue;
      reports.add(task.report);
      task.abort();
    }
    for (const report of reports) {
      if (report === timedOut) report("timeout", "Local speech timed out. Try a shorter message.");
      else report("worker_failed", "Local speech stopped. Check the worker installation.");
    }
  }

  private start(warm?: LocalSpeech) {
    const child = spawn(this.executable, warm ? [warm] : [], {
      env: { PATH: "/usr/bin:/bin", PYTHONUTF8: "1", TOKENIZERS_PARALLELISM: "false" },
    });
    this.child = child;
    const fail = () => {
      if (this.child === child) this.stopWorker("failure");
    };
    child.once("error", fail);
    child.once("exit", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.resume();
    createInterface({ input: child.stdout }).on("line", (line) => {
      const task = this.tasks[0];
      if (this.child !== child || !task) return;
      try {
        const result = JSON.parse(line);
        if (result.id !== task.id) {
          task.trace?.("chunk.drop", { reason: "stale-line", line: task.id });
          return;
        }
        if (result.stats) {
          const { ageMs, cpuMs, peakRssKiB } = result.stats;
          if ([ageMs, cpuMs, peakRssKiB].every(Number.isFinite))
            task.trace?.("worker.start", { line: task.id, ageMs, cpuMs, peakRssKiB, pid: child.pid });
          return;
        }
        if (result.drop || typeof result.audio === "string") {
          const chunk = (task.chunks ?? 0) + 1;
          task.chunks = chunk;
          const ref = {
            line: task.id,
            chunk,
            format: "s16le-mono",
            workerAt: Number(result.emittedAt) || undefined,
          };
          const bytes = Buffer.from(result.audio ?? "", "base64");
          if (
            task.cancelled ||
            !bytes.length ||
            bytes.length % 2 ||
            bytes.length > 3840 ||
            result.sampleRate !== 24000 ||
            result.format !== ref.format ||
            bytes.toString("base64") !== result.audio
          ) {
            task.trace?.("chunk.drop", {
              ...ref,
              bytes: bytes.length,
              reason: task.cancelled ? "cancel" : result.drop ? "invalid" : "format",
            });
            return;
          }
          const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
          const info = inspectSpeech(pcm, result.sampleRate);
          task.trace?.(info.reason ? "chunk.drop" : "chunk.emit", { ...ref, ...info });
          if (!info.reason)
            task.audio?.(
              pcm,
              task.trace ? (seq) => task.trace?.("chunk.sent", { ...ref, ...info, seq }) : undefined,
            );
          return;
        }
        if (result.done !== true) return fail();
        clearTimeout(this.watchdog);
        this.tasks.shift();
        if ("pcm" in task.request && typeof result.speech === "boolean")
          task.trace?.("speech.check", { line: task.id, speech: result.speech, detector: "silero-6.2" });
        task.trace?.("worker.done", {
          line: task.id,
          cancelled: task.cancelled,
          ageMs: Number(result.ageMs),
          cpuMs: Number(result.cpuMs),
          peakRssKiB: Number(result.peakRssKiB),
        });
        if (!task.cancelled)
          task.done(result.speech !== false && typeof result.text === "string" ? result.text : undefined);
        this.next();
      } catch {
        fail();
      }
    });
    return child;
  }

  /** Sends the task at the head of the line, or lets an unused worker go after a while. */
  private next() {
    clearTimeout(this.idle);
    const task = this.tasks[0];
    if (!task) {
      // A session keeps the models warm: a cold start is longer than anyone waits for an answer.
      if (!this.sessions.size) this.idle = setTimeout(() => this.shutdown(), IDLE_SHUTDOWN_MS).unref();
      return;
    }
    const child = this.child ?? this.start();
    this.watchdog = setTimeout(() => this.stopWorker("timeout"), REQUEST_TIMEOUT_MS).unref();
    task.trace?.("worker.open", {
      line: task.id,
      ...("text" in task.request
        ? { model: task.request.model, chars: task.request.text.length, more: task.request.more }
        : {}),
    });
    child.stdin.write(
      `${JSON.stringify({ id: task.id, ...task.request, ...(task.trace ? { debug: true } : {}) })}\n`,
    );
  }

  private submit(task: Omit<Task, "id">): Task {
    const queued: Task = { ...task, id: this.nextId++ };
    this.tasks.push(queued);
    if (this.tasks.length === 1) this.next();
    return queued;
  }

  private cancel(task: Task) {
    if (task.cancelled) return;
    task.cancelled = true;
    task.trace?.("worker.cancel", { line: task.id, queued: this.tasks[0] !== task });
    const at = this.tasks.indexOf(task);
    // The worker still has to answer for the one it is on. The rest never reach it.
    if (at === 0) this.child?.stdin.write(`${JSON.stringify({ cancel: task.id })}\n`);
    else if (at > 0) this.tasks.splice(at, 1);
  }

  async open(
    init: EngineInit,
    { sink, heard, capture, trace, speechStarted }: EngineHost,
  ): Promise<EngineSession> {
    const gate = new SpeechGate(() => {
      trace?.write("speech.detect");
      speechStarted?.();
    });
    const lines = new Set<Task>();
    let transcribing = 0;
    /** Turns of the job this session is waiting on. */
    let awaited = 0;
    /** After Interrupt, the rest of the reply stays on screen only. */
    let hushed = false;
    let muted = false;
    let closed = false;
    let state: VoiceState = "listening";
    const publish = () => {
      const now: VoiceState = lines.size ? "speaking" : transcribing || awaited ? "thinking" : "listening";
      if (closed || now === state) return;
      state = now;
      sink.state(now);
    };
    const failed = (code: string, message: string) => {
      if (!closed) sink.error(code, message);
    };
    let utterance = 0;
    const transcribe = (samples: Int16Array) => {
      trace?.bind({ utterance: ++utterance, turnId: undefined, personMessageId: undefined });
      trace?.write("speech.end", { samples: samples.length });
      const view = capture?.();
      transcribing++;
      publish();
      const settle = () => {
        transcribing--;
        publish();
      };
      this.submit({
        trace: trace?.line("asr"),
        request: {
          pcm: Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64"),
        },
        done: (text) => {
          const words = text?.trim();
          trace?.write("asr.result", { chars: words?.length ?? 0 });
          if (!words || closed || !/[\p{L}\p{N}]/u.test(words)) return settle();
          hushed = false;
          sink.transcript("user", words, true);
          heard(words, view)
            .then((delivered) => {
              // A queued message runs after the turn in progress, whose end is not this one's.
              awaited = delivered === "queued" ? Math.max(awaited, 1) + 1 : Math.max(awaited, 1);
            })
            .catch((err) =>
              failed("not_sent", err instanceof Error ? err.message : "Your message wasn't sent."),
            )
            .finally(settle);
        },
        abort: settle,
        report: failed,
      });
    };
    let current: { id: string; task: Task } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const forget = () => {
      clearTimeout(timer);
      current = undefined;
    };
    const quiet = () => {
      forget();
      for (const line of lines) this.cancel(line);
      lines.clear();
    };
    const finishTask = (task: Task) => {
      if (current?.task === task) forget();
      lines.delete(task);
      publish();
    };
    const extend = (task: Task, text: string, more: boolean) => {
      if (!("text" in task.request)) return;
      const req = task.request;
      req.text = [req.text, text].filter(Boolean).join(" ");
      req.more = more;
      task.trace?.(more ? "worker.append" : "worker.close", {
        line: task.id,
        chars: text.length,
        queued: this.tasks[0] !== task,
      });
      // A queued line hasn't reached Python yet. Its first request carries all accumulated words.
      if (this.tasks[0] === task)
        this.child?.stdin.write(`${JSON.stringify({ append: task.id, text, more })}\n`);
      sink.transcript("assistant", req.text, !more);
      if (!more) forget();
    };
    const endLine = () => {
      if (current) extend(current.task, "", false);
    };
    const part = (id: string, text: string, final: boolean, model: LocalSpeech, alert = false) => {
      trace?.write(closed || (hushed && !alert) ? "part.drop" : "part.send", {
        messageId: id,
        chars: text.length,
        final,
        model,
        reason: closed ? "closed" : hushed && !alert ? "interrupt" : undefined,
      });
      if (closed || (hushed && !alert)) return;
      if (current && current.id !== id && !text.trim()) {
        trace?.write("part.drop", { messageId: id, reason: "late-close" });
        return;
      }
      if (current && current.id !== id) endLine();
      const pieces = speechLines(text);
      if (!pieces.length && final) endLine();
      for (const [i, piece] of pieces.entries()) {
        if (
          current &&
          "text" in current.task.request &&
          current.task.request.text.length + piece.length + 1 > MAX_LINE_CHARS
        )
          endLine();
        const more = !final && i === pieces.length - 1;
        if (current) extend(current.task, piece, more);
        else {
          const task = this.submit({
            request: { text: piece, model, more },
            trace: trace?.line(id),
            audio: (pcm, sent) => (sent ? sink.audio(pcm, 24000, sent) : sink.audio(pcm, 24000)),
            done: () => finishTask(task),
            abort: () => finishTask(task),
            report: failed,
          });
          lines.add(task);
          if (more) current = { id, task };
          sink.transcript("assistant", piece, !more);
        }
        clearTimeout(timer);
        // A tool call or stalled harness must not monopolize the shared decoder.
        if (more) timer = setTimeout(endLine, 1200).unref();
      }
      publish();
    };
    this.sessions.add(failed);
    // Load the models while the person is still drawing breath.
    if (!this.child) this.start(init.localSpeech);
    clearTimeout(this.idle);
    return {
      readyForAlert: () => !closed && !gate.active && !lines.size && !transcribing && !awaited,
      pushAudio(pcm) {
        if (muted || closed || !pcm.length) return;
        // Keep an existing utterance intact if speech is queued during capture.
        if (!speechStarted && lines.size && !gate.active) return;
        const utterance = gate.push(pcm);
        if (utterance) transcribe(utterance);
      },
      commit() {
        if (closed || muted) return;
        const utterance = gate.flush();
        if (utterance) transcribe(utterance);
      },
      speakPart: (id, text, final, model) => part(id, text, final, model),
      speak: (text, model, alert) => part(alert ? "alert" : "", text, true, model, alert),
      supersede() {
        quiet();
        hushed = false;
        sink.flush();
        publish();
      },
      interrupt() {
        hushed = awaited > 0;
        quiet();
        sink.flush();
        publish();
      },
      setMuted(value) {
        muted = value;
        if (value) gate.reset();
      },
      turnEnded() {
        endLine();
        awaited = Math.max(0, awaited - 1);
        if (!awaited) hushed = false;
        publish();
      },
      close: async () => {
        if (closed) return;
        closed = true;
        gate.reset();
        quiet();
        this.sessions.delete(failed);
        if (!this.tasks.length) this.next();
      },
    };
  }
}
