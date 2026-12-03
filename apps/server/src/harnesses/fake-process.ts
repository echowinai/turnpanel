import type { SkillsLink } from "./skills-link.js";
import { AsyncQueue, JsonlReader } from "./streams.js";
import type { HarnessProcess, ProcessLauncher } from "./types.js";

/**
 * A harness process driven by a test: it records what an adapter writes and lets the test play the
 * harness's side. Used by the adapter tests that don't need the real binary.
 */
export class FakeProcess implements HarnessProcess {
  /** Everything the adapter wrote, one parsed JSON record per line. */
  readonly written: Record<string, unknown>[] = [];
  private readonly out = new AsyncQueue<Uint8Array>();
  private readonly err = new AsyncQueue<Uint8Array>();
  private readonly reader = new JsonlReader();
  private resolveExit!: (e: { code: number | null; signal: string | null }) => void;
  readonly exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    this.resolveExit = resolve;
  });
  readonly signals: string[] = [];
  stdinClosed = false;
  /** Called with each record the adapter writes, so a test can answer it. */
  onWrite: ((record: Record<string, unknown>, process: FakeProcess) => void) | undefined;

  readonly stdout = this.out;
  readonly stderr = this.err;

  async write(data: string | Uint8Array): Promise<void> {
    if (this.stdinClosed) throw new Error("stdin is closed");
    for (const line of this.reader.push(data)) {
      const record = JSON.parse(line) as Record<string, unknown>;
      this.written.push(record);
      this.onWrite?.(record, this);
    }
  }

  async closeStdin(): Promise<void> {
    this.stdinClosed = true;
    // A well-behaved harness finishes when its input ends.
    this.exit(0);
  }

  async signal(signal: "SIGINT" | "SIGTERM" | "SIGKILL"): Promise<void> {
    this.signals.push(signal);
    if (signal !== "SIGINT") this.exit(null, signal);
  }

  /** The harness prints one JSON record. */
  emit(record: unknown): void {
    this.out.push(new TextEncoder().encode(`${JSON.stringify(record)}\n`));
  }

  /** The harness prints raw text, not a JSON record (a login command's link and code). */
  print(text: string): void {
    this.out.push(new TextEncoder().encode(text));
  }

  emitStderr(text: string): void {
    this.err.push(new TextEncoder().encode(text));
  }

  exit(code: number | null, signal: string | null = null): void {
    this.out.close();
    this.err.close();
    this.resolveExit({ code, signal });
  }

  /** Records written since the start with this `type` or `method`. */
  writtenWhere(match: (r: Record<string, unknown>) => boolean): Record<string, unknown>[] {
    return this.written.filter(match);
  }
}

export interface FakeStart {
  user: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  label: string;
  jobId?: string;
  pty?: { cols: number; rows: number };
}

/** Hands out `FakeProcess`es and records the files adapters write for them. */
export class FakeLauncher implements ProcessLauncher {
  readonly starts: FakeStart[] = [];
  readonly files = new Map<string, { text: string; mode: number; user: string }>();
  readonly processes: FakeProcess[] = [];
  /** Sets up each new process before the adapter sees it. */
  prepare: ((process: FakeProcess, start: FakeStart) => void) | undefined;

  async start(opts: FakeStart): Promise<HarnessProcess> {
    this.starts.push(opts);
    const process = new FakeProcess();
    this.processes.push(process);
    this.prepare?.(process, opts);
    return process;
  }

  async writeFile(opts: { user: string; path: string; bytes: Uint8Array; mode: number }): Promise<void> {
    this.files.set(opts.path, {
      text: new TextDecoder().decode(opts.bytes),
      mode: opts.mode,
      user: opts.user,
    });
  }

  async readFile(opts: { user: string; path: string }): Promise<Uint8Array | undefined> {
    const file = this.files.get(opts.path);
    return file ? new TextEncoder().encode(file.text) : undefined;
  }

  async removeFile(opts: { user: string; path: string }): Promise<void> {
    this.files.delete(opts.path);
  }

  /** The skills links adapters asked for, and the skills each answers as moved. */
  readonly links: SkillsLink[] = [];
  moved: string[] = [];

  async linkSkills(opts: SkillsLink): Promise<string[]> {
    this.links.push(opts);
    return this.moved;
  }
}
