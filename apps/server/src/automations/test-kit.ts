import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditRecordInput } from "@turnpanel/api";
import type { HarnessProcess, ProcessLauncher } from "../harnesses/types.js";
import { TokenIssuer } from "../identity/tokens.js";
import { JobEventStore } from "../jobs/event-store.js";
import { type JobAccounts, JobService } from "../jobs/job-service.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FAKE_CAPABILITIES, FakeHarness } from "../testing/fake-harness.js";
import { RunExecutor, type RunnerDeps, readRunTurn } from "./runner.js";
import { type AutomationNotice, AutomationService, type AutomationServiceDeps } from "./service.js";

/** Test doubles for automations: a launcher whose processes the test finishes by hand, a clock, and the usual fakes. */

export interface FakeProcess extends HarnessProcess {
  argv: string[];
  user: string;
  env: Record<string, string>;
  cwd: string;
  /** The key its secret files and proxy bindings are released with when it ends. */
  jobId: string | undefined;
  signals: string[];
  /** Whether SIGTERM ends it. A stubborn program sets this false and needs SIGKILL. */
  obeysTerm: boolean;
  /** Writes output the program "printed". */
  print(text: string, stream?: "stdout" | "stderr"): void;
  /** Ends the program. */
  exit(code: number | null, signal?: string): void;
}

function channel() {
  const items: Uint8Array[] = [];
  const waiters: ((r: IteratorResult<Uint8Array>) => void)[] = [];
  let done = false;
  return {
    push(chunk: Uint8Array) {
      const w = waiters.shift();
      if (w) w({ value: chunk, done: false });
      else items.push(chunk);
    },
    end() {
      done = true;
      for (const w of waiters.splice(0)) w({ value: undefined, done: true });
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next: (): Promise<IteratorResult<Uint8Array>> => {
            const item = items.shift();
            if (item) return Promise.resolve({ value: item, done: false });
            if (done) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => waiters.push(resolve));
          },
        };
      },
    } as AsyncIterable<Uint8Array>,
  };
}

export class FakeLauncher implements ProcessLauncher {
  readonly processes: FakeProcess[] = [];
  /** When set, the next start throws it. */
  failWith: Error | undefined;

  async start(opts: Parameters<ProcessLauncher["start"]>[0]): Promise<HarnessProcess> {
    if (this.failWith) {
      const e = this.failWith;
      this.failWith = undefined;
      throw e;
    }
    const out = channel();
    const err = channel();
    let resolveExit: (v: { code: number | null; signal: string | null }) => void = () => {};
    const exited = new Promise<{ code: number | null; signal: string | null }>((r) => {
      resolveExit = r;
    });
    const enc = new TextEncoder();
    const p: FakeProcess = {
      argv: opts.argv,
      user: opts.user,
      env: opts.env,
      cwd: opts.cwd,
      jobId: opts.jobId,
      signals: [],
      write: async () => {},
      closeStdin: async () => {},
      stdout: out.iterable,
      stderr: err.iterable,
      signal: async (s) => {
        p.signals.push(s);
        // A program that obeys SIGTERM; tests that need a stubborn one don't call exit.
        if (s === "SIGKILL" || p.obeysTerm) p.exit(null, s);
      },
      exited,
      obeysTerm: true,
      print: (text, stream = "stdout") => (stream === "stdout" ? out : err).push(enc.encode(text)),
      exit: (code, signal) => {
        out.end();
        err.end();
        resolveExit({ code, signal: signal ?? null });
      },
    };
    this.processes.push(p);
    return p;
  }

  async writeFile(): Promise<void> {}

  get last(): FakeProcess {
    const p = this.processes.at(-1);
    if (!p) throw new Error("no process started");
    return p;
  }
}

export class TestClock {
  constructor(public ms: number) {}
  now = () => new Date(this.ms);
  advance(ms: number) {
    this.ms += ms;
  }
  set(iso: string) {
    this.ms = Date.parse(iso);
  }
}

export const MEMBERS = {
  sam: "usr_sam",
  priya: "usr_priya",
  admin: "usr_admin",
};

export class FakeMembers {
  shortIds = new Map<string, string>([
    ["sam", MEMBERS.sam],
    ["priya", MEMBERS.priya],
    ["ada", MEMBERS.admin],
  ]);
  inSpace = new Set<string>([MEMBERS.sam, MEMBERS.priya, MEMBERS.admin]);
  resolveShortId = (s: string) => this.shortIds.get(s);
  shortIdOf = (p: string) => [...this.shortIds].find(([, id]) => id === p)?.[0];
  isMember = (p: string) => this.inSpace.has(p);
  admins = () => [MEMBERS.admin];
  linuxUser = (p: string) => `m-${p.replace("usr_", "")}`;
  displayName = (p: string) =>
    ({ usr_sam: "Sam Rivera", usr_priya: "Priya Shah", usr_admin: "Ada Admin" })[p] ?? p;
}

export interface Harness {
  dir: string;
  svc: AutomationService;
  db: Database;
  hub: Hub;
  clock: TestClock;
  launcher: FakeLauncher;
  audit: { events: AuditRecordInput[]; record(i: AuditRecordInput): void; actions(): string[] };
  notices: AutomationNotice[];
  members: FakeMembers;
  jobs: JobService;
  harness: FakeHarness;
  tokens: TokenIssuer;
  paused: { value: boolean };
  /** Writes a definition file as a person or an agent would. */
  write(file: string, text: string): void;
  remove(file: string): void;
  close(): void;
}

export function setup(
  opts: {
    startup?: AutomationServiceDeps["startup"];
    startupGraceSeconds?: AutomationServiceDeps["startupGraceSeconds"];
    maxConcurrent?: number;
    zone?: string;
    start?: string;
    consentDecided?: AutomationServiceDeps["consentDecided"];
    observeEvent?: AutomationServiceDeps["observeEvent"];
    /** What a program run gets of the secrets (RunnerDeps.prepare). */
    prepare?: RunnerDeps["prepare"];
    /** The jobs' accounts and continuing by itself after a usage limit (harnesses.md section 6). */
    accounts?: JobAccounts;
    autoContinue?: { enabled: boolean; limit: number };
    /** Jobs the space runs at once (jobs.md §7); more wait for a free slot. */
    jobSlots?: number;
    /** A harness that takes messages mid-turn, as pi, Claude Code and Codex do. */
    steering?: boolean;
  } = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), "tp-automations-"));
  const folderDir = join(dir, "folder");
  const automationsDir = join(folderDir, "automations");
  mkdirSync(automationsDir, { recursive: true });
  mkdirSync(join(folderDir, "bin"), { recursive: true });
  for (const program of ["sync-notes", "handle", "react", "other", "something-else"]) {
    writeFileSync(join(folderDir, "bin", program), `#!/bin/sh\n# ${program}\n`, { mode: 0o755 });
  }
  const db = Database.openMemory("space");
  const hub = new Hub();
  const clock = new TestClock(Date.parse(opts.start ?? "2026-06-01T12:00:00Z"));
  const launcher = new FakeLauncher();
  const harness = new FakeHarness("fake", { ...FAKE_CAPABILITIES, steering: opts.steering ?? false });
  const events = new JobEventStore(db, "spc_alpha", hub);
  const members = new FakeMembers();
  const paused = { value: false };
  const tokens = new TokenIssuer(new Uint8Array(32).fill(7), () => clock.ms);
  const audit = {
    events: [] as AuditRecordInput[],
    record(i: AuditRecordInput) {
      this.events.push(i);
    },
    actions() {
      return this.events.map((e) => e.action);
    },
  };
  const notices: AutomationNotice[] = [];
  let svc: AutomationService | undefined;
  const jobs = new JobService({
    spaceId: "spc_alpha",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "fake", model: null }),
      permissionMode: () => undefined,
      concurrentLimit: () => opts.jobSlots ?? 4,
      idleTimeoutMs: () => 600_000,
      ...(opts.autoContinue
        ? { autoContinue: () => opts.autoContinue as { enabled: boolean; limit: number } }
        : {}),
    },
    ...(opts.accounts ? { accounts: opts.accounts } : {}),
    adapter: (id) => (id === harness.id ? harness : undefined),
    launchFor: async (job) => ({
      spaceId: "spc_alpha",
      jobId: job.id,
      user: job.ownerId === "space" ? "space-runner" : `m-${job.ownerId}`,
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_alpha", token: "tp_job_x" },
      launcher,
      home: "/home/x",
    }),
    isSpaceAdmin: (id) => id === MEMBERS.admin,
    approvalTimeoutMs: (job) => svc?.approvalTimeoutMs(job),
    clock: clock.now,
    stopGraceMs: 20,
  });
  const executor = new RunExecutor({
    spaceId: "spc_alpha",
    hub,
    jobs,
    tokens,
    launcher,
    layout: {
      dataDir: dir,
      binHostDir: join(folderDir, "bin"),
      binGuestDir: "/space/bin",
      programCwd: "/work",
    },
    apiUrl: "http://turnpanel.internal",
    ...(opts.prepare ? { prepare: opts.prepare } : {}),
    onJob: (runId, jobId) => svc?.store.updateRun(runId, { jobId }),
    onOutput: (runId, blobId) => svc?.store.updateRun(runId, { outputBlobId: blobId }),
    runTurn: readRunTurn(db),
    clock: clock.now,
    killGraceMs: 50,
  });
  const deps: AutomationServiceDeps = {
    spaceId: "spc_alpha",
    secretKey: Buffer.alloc(32, 9),
    db,
    hub,
    executor,
    audit,
    automationsDir,
    folderDir,
    guestFolder: "/space",
    dataDir: dir,
    members,
    defaultTimeZone: () => opts.zone ?? "UTC",
    notify: (n) => notices.push(n),
    ...(opts.consentDecided ? { consentDecided: opts.consentDecided } : {}),
    ...(opts.observeEvent ? { observeEvent: opts.observeEvent } : {}),
    isPaused: () => paused.value,
    ...(opts.startup ? { startup: opts.startup } : {}),
    ...(opts.startupGraceSeconds ? { startupGraceSeconds: opts.startupGraceSeconds } : {}),
    clock: clock.now,
    maxConcurrent: opts.maxConcurrent ?? 2,
  };
  svc = new AutomationService(deps);
  return {
    dir,
    svc,
    db,
    hub,
    clock,
    launcher,
    audit,
    notices,
    members,
    jobs,
    harness,
    tokens,
    paused,
    write: (file, text) => writeFileSync(join(automationsDir, file), text),
    remove: (file) => rmSync(join(automationsDir, file)),
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const PROGRAM_EVERY_15M = `
name = "Sync notes"
[trigger]
every = "15m"
[action]
type = "program"
program = "sync-notes"
args = ["--since", "7d"]
`;

export const programAt = (cron: string, run = "", name = "Nightly") => `
name = "${name}"
[trigger]
schedule = "${cron}"
timezone = "America/Chicago"
[action]
type = "program"
program = "sync-notes"
${run}
`;
