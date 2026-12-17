import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import type { EngineHost, EngineInit, EngineSession, VoiceEngine, VoiceSink } from "./types.js";

type Request = { pcm: string } | { text: string; voice: string };

// A single warm worker bounds resident model memory. Only one request can own its pipes.
// Closing an unfinished request kills the worker so no samples can leak into the next session.
export class LocalEngine implements VoiceEngine {
  readonly id = "local";
  private child?: ChildProcessWithoutNullStreams;
  private active?: VoiceSink;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly executable: string) {}

  availability() {
    if (isAbsolute(this.executable)) {
      try {
        accessSync(this.executable, constants.X_OK);
        return { available: true as const };
      } catch {
        /* Worker removed or not executable. */
      }
    }
    return { available: false as const, reason: "Check the local speech worker path and permissions." };
  }

  shutdown() {
    clearTimeout(this.timer);
    this.active = undefined;
    const child = this.child;
    this.child = undefined;
    child?.kill("SIGKILL");
  }

  private start() {
    const child = spawn(this.executable, [], {
      env: { PATH: "/usr/bin:/bin", PYTHONUTF8: "1", TOKENIZERS_PARALLELISM: "false" },
    });
    this.child = child;
    const fail = () => {
      if (this.child !== child) return;
      const sink = this.active;
      this.shutdown();
      sink?.error("worker_failed", "Local speech failed. Check the worker installation.");
    };
    child.once("error", fail);
    child.once("exit", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.resume();
    createInterface({ input: child.stdout }).on("line", (line) => {
      const sink = this.active;
      if (this.child !== child || !sink) return;
      try {
        const result = JSON.parse(line);
        if (typeof result.audio === "string") {
          const bytes = Buffer.from(result.audio, "base64");
          sink.audio(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2), 24000);
          return;
        }
        if (result.done !== true) return fail();
        clearTimeout(this.timer);
        this.active = undefined;
        this.timer = setTimeout(() => this.shutdown(), 300000).unref();
        if (typeof result.text === "string") sink.transcript("user", result.text, true);
        sink.state("listening");
      } catch {
        fail();
      }
    });
    return child;
  }

  private run(sink: VoiceSink, request: Request) {
    if (this.active) return sink.error("busy", "Local speech is busy. Try again in a moment.");
    const child = this.child ?? this.start();
    this.active = sink;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.shutdown();
      sink.error("timeout", "Local speech timed out. Try a shorter message.");
    }, 90000).unref();
    sink.state("pcm" in request ? "thinking" : "speaking");
    child.stdin.write(`${JSON.stringify(request)}\n`);
  }

  async open(_init: EngineInit, { sink }: EngineHost): Promise<EngineSession> {
    let samples: Int16Array | undefined;
    let length = 0;
    let muted = false;
    const interrupt = () => {
      length = 0;
      samples = undefined;
      if (this.active === sink) this.shutdown();
    };
    return {
      pushAudio(pcm) {
        if (muted || !pcm.length) return;
        samples ??= new Int16Array(35 * 16000);
        if (length + pcm.length > samples.length) {
          length = samples.length + 1;
          sink.error("too_long", "Record up to 35 seconds.");
          return;
        }
        samples.set(pcm, length);
        length += pcm.length;
      },
      commit: () => {
        if (!samples || length > samples.length || length < 3200)
          return sink.error("bad_audio", "Record between 0.2 and 35 seconds.");
        const pcm = Buffer.from(samples.buffer, 0, length * 2).toString("base64");
        samples = undefined;
        length = 0;
        this.run(sink, { pcm });
      },
      speak: (text, voice = "female") => this.run(sink, { text, voice }),
      interrupt,
      setMuted(value) {
        muted = value;
      },
      turnEnded() {},
      async close() {
        interrupt();
      },
    };
  }
}
