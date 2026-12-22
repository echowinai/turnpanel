import { join } from "node:path";
import { ApiError, type Job } from "@turnpanel/api";
import { instructionsGuidance } from "../agent/guidance.js";
import { restorePaused } from "../backups/marks.js";
import type { HarnessAdapter, ProcessLauncher } from "../harnesses/types.js";
import type { TokenIssuer } from "../identity/tokens.js";
import { type DraftRedactor, JobEventStore } from "../jobs/event-store.js";
import { type JobAccounts, JobService } from "../jobs/job-service.js";
import { SPACE_OWNER, SPACE_RUNNER_USER } from "../jobs/space-owner.js";
import type { BackgroundModel } from "../models/background.js";
import type { JobModelChoice } from "../models/job-model.js";
import { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import type { UsageEnvironment } from "../usage/ledger.js";
import {
  DEFAULT_CONCURRENT_JOBS,
  readAlwaysAllow,
  readAutoContinue,
  readDefaultHarnessModel,
} from "./settings-tools.js";
import { mkdirShared } from "./shared-files.js";

/** One space's open state on its home node. */
export interface SpaceContext {
  spaceId: string;
  db: Database;
  events: JobEventStore;
  jobs: JobService;
}

export interface SpaceContextsDeps {
  toolDisplay?(
    spaceId: string,
    jobId: string,
    name: string,
    input?: unknown,
  ): import("@turnpanel/api").ToolDisplay | undefined;
  dataDir: string;
  usageEnvironment?: UsageEnvironment;
  /** Whether the organization lets jobs use Always allow (`always_allow`, harnesses.md §7). Absent: it does. */
  alwaysAllow?(): boolean;
  hub: Hub;
  tokens: TokenIssuer;
  /** Harnesses installed in a space (the Super Space and the base image always have pi). */
  adapters(spaceId: string): ReadonlyMap<string, HarnessAdapter>;
  launcher(spaceId: string): ProcessLauncher;
  spaceRuntime?(spaceId: string): "container" | "vm" | "host";
  /** The space's base image version, when it has one. */
  spaceImage?(spaceId: string): string | undefined;
  /** Where TurnPanel's API is from the harness's side: http://turnpanel.internal in a VM, the local listener on the host. */
  apiUrl(spaceId: string): string;
  /** `m-<shortid>` for a person (guest-agent.md §4). */
  linuxUser(personId: string): string;
  isSpaceAdmin(personId: string, spaceId: string): boolean;
  /** A person's name as others see it, for a helper's report of who can answer it (jobs.md section 3). */
  personName?(personId: string): string;
  /** How long an approval in this job may wait before it is rejected: set for automation jobs that say so (jobs.md §4). */
  approvalTimeoutMs?(spaceId: string, job: Job): number | undefined;
  /** Where a person's home is from the harness's side. */
  home(spaceId: string, linuxUser: string): string;
  /**
   * The launcher a job's processes start through. The credential broker wraps the space's launcher so the owner's
   * processes of the job's harness get the owner's own account (harnesses.md §6). Default: the space's launcher.
   */
  launcherFor?(input: {
    job: Job;
    spaceId: string;
    user: string;
    home: string;
    launcher: ProcessLauncher;
  }): ProcessLauncher;
  /** A job's harness said its owner isn't signed in (an authentication error). */
  signedOut?(spaceId: string, personId: string, harness: string): void;
  harnessStarted?(spaceId: string, harness: string, problem: string | null): void;
  /** A job owner's several accounts, and automatic switching between them (harnesses.md §6). */
  accounts?(spaceId: string): JobAccounts;
  checkUsage?(spaceId: string, job: Job): Promise<void>;
  /** A job's working folder as its harness sees it. Default: as given. */
  workdir?(spaceId: string, path: string): string;
  /** The host folder holding a space's database and folder. Default `<data>/spaces/<id>`; the Super Space differs. */
  dir?(spaceId: string): string;
  /**
   * The space's instruction files (AGENTS.md, SOUL.md, USER.md, HEARTBEAT.md, and the memory index when jobs are
   * given memory), read at every process start of a job so an edit reaches the next one.
   */
  instructions?(spaceId: string): { file: string; text: string }[];
  /**
   * What a job gets beyond its token: its secrets (written as files and returned as variables), the certificate
   * trust of its space, and the redactor for its events. Called at every process start of a job.
   */
  prepare?(input: {
    job: Job;
    spaceId: string;
    user: string;
    launcher: ProcessLauncher;
  }): Promise<{ env: Record<string, string>; redactor?: DraftRedactor; guidance?: string[] }>;
  /** Starts loading a local model a job just chose, reporting progress for `model.loading`. */
  prewarm?(
    spaceId: string,
    model: string,
    report: (e: { model: string; node: string; progress?: number; queuePosition?: number }) => void,
  ): Promise<void>;
  /** Whether a job's model is one the space has, and what stands in when it isn't (jobs.md section 3). */
  chooseModel?(spaceId: string, job: Job): Promise<JobModelChoice>;
  /** The space's background model, for suggesting job titles; undefined while it has none. */
  titleModel?(spaceId: string, job: Job): BackgroundModel | undefined;
  /** Called once when a space is opened on this node, after its context exists. */
  opened?(ctx: SpaceContext): void;
  /** Where startup repairs report their progress and failures. */
  log?(line: string, level?: "info" | "error"): void;
  /**
   * A person's Director job (director.md section 3): its token acts as the person in every space, its harness reaches
   * TurnPanel at `/mcp` with the short tool list, and it gets the Director's guidance. Absent: no job is one.
   */
  director?: {
    readGuidance?(job: Job): string[];
    publicRead?(
      person: string,
      space: string,
      job: string,
      url: string,
    ): import("@turnpanel/api").DirectorAnswer | undefined;
    isDirectorJob(spaceId: string, jobId: string): boolean;
    guidance(personId: string): string[];
  };
}

const JOB_TOKEN_TTL_MS = 24 * 3600 * 1000;
/** Folders of `/space` every job may work in beside its working folder (apps.md section 1, skills). */
const SPACE_DIRS = ["apps", "bin", "skills"] as const;

/** Opens each space's database and job service on first use, and keeps them open. */
export class SpaceContexts {
  private readonly open = new Map<string, SpaceContext>();
  private readonly redactors = new Map<string, DraftRedactor>();
  /** Spaces' one-time repairs run one space at a time, and only once `startRepairs` says the server is up. */
  private repairs: Promise<void>;
  private letRepairsStart: () => void = () => {};

  constructor(private readonly deps: SpaceContextsDeps) {
    this.repairs = new Promise((resolve) => {
      this.letRepairsStart = resolve;
    });
  }

  /**
   * Lets the open spaces' startup repairs run, and those of spaces opened later. The server calls it once it
   * listens, so a slow repair in one large space can't keep the node offline (ticket #134).
   */
  startRepairs(): void {
    this.letRepairsStart();
  }

  private queueRepairs(ctx: SpaceContext): void {
    const log = this.deps.log ?? (() => {});
    const stillOpen = () => this.open.get(ctx.spaceId) === ctx;
    this.repairs = this.repairs.then(async () => {
      if (!stillOpen()) return;
      try {
        while (stillOpen() && !ctx.events.usage.backfillBatch()) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await ctx.jobs.runStartupRepairs({ log: (line) => log(line), stopped: () => !stillOpen() });
      } catch (error) {
        log(
          `Space ${ctx.spaceId}: a startup repair failed and runs again at the next start: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    });
  }

  get(spaceId: string): SpaceContext {
    const existing = this.open.get(spaceId);
    if (existing) return existing;
    const dir = this.deps.dir?.(spaceId) ?? join(this.deps.dataDir, "spaces", spaceId);
    mkdirShared(join(dir, "folder"), dir);
    const db = Database.open(join(dir, "space.db"), { kind: "space" });
    const events = new JobEventStore(
      db,
      spaceId,
      this.deps.hub,
      undefined,
      (jobId, name, input) => this.deps.toolDisplay?.(spaceId, jobId, name, input),
      this.deps.usageEnvironment,
    );
    const settings = (key: string): unknown => {
      const row = db.get<{ value: string }>("select value from space_settings where key = ?", [key]);
      return row ? JSON.parse(row.value) : undefined;
    };
    const adapters = () => this.deps.adapters(spaceId);
    const jobs = new JobService({
      spaceId,
      db,
      events,
      hub: this.deps.hub,
      settings: {
        defaultHarnessModel: () => readDefaultHarnessModel(db) ?? { harness: "pi", model: null },
        permissionMode: (h) => (settings("permission_modes") as Record<string, string> | undefined)?.[h],
        concurrentLimit: () =>
          (settings("concurrent_job_limit") as number | undefined) ?? DEFAULT_CONCURRENT_JOBS,
        maxSubagents: () => (settings("max_subagents") as number | undefined) ?? 0,
        idleTimeoutMs: () => ((settings("idle_timeout_minutes") as number | undefined) ?? 10) * 60_000,
        // A space restored from a backup does nothing by itself until someone starts it (backups.md section 7.3).
        autoContinue: () => (restorePaused(db) ? { enabled: false, limit: 0 } : readAutoContinue(db)),
        alwaysAllow: () => this.deps.alwaysAllow?.() !== false && readAlwaysAllow(db),
      },
      adapter: (id) => adapters().get(id),
      launchFor: async (job: Job) => {
        // A job that runs as the space has no person: `space-runner`, and a token without one (automations.md §4).
        const asSpace = job.ownerId === SPACE_OWNER;
        const user = asSpace ? SPACE_RUNNER_USER : this.deps.linuxUser(job.ownerId);
        const director = !asSpace && this.deps.director?.isDirectorJob(spaceId, job.id) === true;
        const token = this.deps.tokens.issueJobToken(job.id, {
          spaceId,
          ...(asSpace ? {} : { personId: job.ownerId }),
          ttlMs: JOB_TOKEN_TTL_MS,
          ...(director ? { director: true as const } : {}),
        });
        const apiUrl = this.deps.apiUrl(spaceId);
        const home = this.deps.home(spaceId, user);
        const spaceLauncher = this.deps.launcher(spaceId);
        // A job that runs as the space has no person, so no account of one.
        const launcher = asSpace
          ? spaceLauncher
          : (this.deps.launcherFor?.({ job, spaceId, user, home, launcher: spaceLauncher }) ?? spaceLauncher);
        const prepared = await this.deps.prepare?.({ job, spaceId, user, launcher });
        if (prepared?.redactor) this.redactors.set(job.id, prepared.redactor);
        return {
          spaceId,
          spaceRuntime: this.deps.spaceRuntime?.(spaceId),
          ...(this.deps.spaceImage?.(spaceId) ? { spaceImage: this.deps.spaceImage(spaceId) } : {}),
          jobId: job.id,
          user,
          workdir: this.deps.workdir?.(spaceId, job.workdir) ?? job.workdir,
          ...(job.model ? { model: job.model } : {}),
          ...(job.modelOptions ? { modelOptions: job.modelOptions } : {}),
          permissionMode: job.permissionMode,
          // TurnPanel's own variables go last: nothing a space sets may replace them. HOME is the person's home in
          // the space: a VM gives it with the user, a process on the host doesn't.
          env: {
            ...prepared?.env,
            HOME: home,
            TURNPANEL_URL: apiUrl,
            TURNPANEL_TOKEN: token,
          },
          files: [],
          // Every harness gets the space's instruction files at the start, whether or not it calls context_get.
          guidance: [
            ...(director
              ? (this.deps.director?.guidance(job.ownerId) ?? [])
              : (this.deps.director?.readGuidance?.(job) ?? [])),
            ...spaceGuidance(this.deps.instructions?.(spaceId) ?? []),
            ...(prepared?.guidance ?? []),
          ],
          // A Director works across spaces: the organization endpoint, naming a space on each call, with the short list.
          mcp: { url: director ? `${apiUrl}/mcp?tools=core` : `${apiUrl}/mcp/spaces/${spaceId}`, token },
          launcher,
          home,
          // The space's apps and skills are where jobs build them; made here so a harness can be pointed at them.
          spaceDirs: SPACE_DIRS.map((d) => {
            mkdirShared(join(dir, "folder", d), dir);
            return this.deps.workdir?.(spaceId, `/space/${d}`) ?? `/space/${d}`;
          }),
          skillsDir: this.deps.workdir?.(spaceId, "/space/skills") ?? "/space/skills",
        };
      },
      isSpaceAdmin: (personId) => this.deps.isSpaceAdmin(personId, spaceId),
      ...(this.deps.personName ? { personName: this.deps.personName } : {}),
      // Jobs a TurnPanel restart cut off carry on by themselves once the space is back (jobs.md section 6).
      resumeAfterRestart: {
        endLeftovers: async (job) => {
          await this.deps.launcher(spaceId).endJobProcesses?.(job.id);
        },
      },
      // A takeover ends whatever of the job still runs as its previous owner (jobs.md section 9).
      publicRead: (...args) => this.deps.director?.publicRead?.(...args),
      isDirectorJob: (job) => this.deps.director?.isDirectorJob(spaceId, job.id) === true,
      endProcesses: async (job) => {
        await this.deps.launcher(spaceId).endJobProcesses?.(job.id);
      },
      signedOut: (personId, harness) => this.deps.signedOut?.(spaceId, personId, harness),
      harnessStarted: (harness, problem) => this.deps.harnessStarted?.(spaceId, harness, problem),
      ...(this.deps.accounts ? { accounts: this.deps.accounts(spaceId) } : {}),
      ...(this.deps.checkUsage
        ? {
            checkUsage: (job: Job) => this.deps.checkUsage?.(spaceId, job) ?? Promise.resolve(),
            usageAfterTurn: (job: Job) => this.deps.checkUsage?.(spaceId, job) ?? Promise.resolve(),
          }
        : {}),
      ...(this.deps.prewarm
        ? { prewarm: (model, report) => this.deps.prewarm?.(spaceId, model, report) ?? Promise.resolve() }
        : {}),
      ...(this.deps.titleModel ? { titleModel: (job: Job) => this.deps.titleModel?.(spaceId, job) } : {}),
      ...(this.deps.chooseModel
        ? {
            chooseModel: (job: Job) =>
              this.deps.chooseModel?.(spaceId, job) ?? Promise.resolve({ kind: "keep" as const }),
          }
        : {}),
      approvalTimeoutMs: (job) => this.deps.approvalTimeoutMs?.(spaceId, job),
      redactorFor: (job) => this.redactors.get(job.id),
    });
    const ctx = { spaceId, db, events, jobs };
    this.open.set(spaceId, ctx);
    this.queueRepairs(ctx);
    this.deps.opened?.(ctx);
    return ctx;
  }

  /** The spaces open on this node; one that isn't open has no running job. */
  openIds(): string[] {
    return [...this.open.keys()];
  }

  /** The space a job belongs to, among the spaces open on this node. */
  locateJob(jobId: string, candidates: Iterable<string>): string | undefined {
    for (const spaceId of candidates) {
      if (this.get(spaceId).db.get("select 1 as x from jobs where id = ?", [jobId])) return spaceId;
    }
    return undefined;
  }

  requireJobSpace(jobId: string, candidates: Iterable<string>): string {
    const s = this.locateJob(jobId, candidates);
    if (!s) throw new ApiError("not_found", "That job doesn't exist, or you can't see it.");
    return s;
  }

  /** Closes one space's open state, for a space that now lives on another node. A later `get` reopens it. */
  async release(spaceId: string): Promise<void> {
    const ctx = this.open.get(spaceId);
    if (!ctx) return;
    // Keep the context visible while its jobs close, so observers cannot open a second database
    // connection against a folder that a restore is about to move.
    await ctx.jobs.closeAll();
    ctx.db.close();
    this.open.delete(spaceId);
  }

  async closeAll(): Promise<void> {
    for (const ctx of this.open.values()) {
      await ctx.jobs.closeAll({ serverShutdown: true });
      ctx.db.close();
    }
    this.open.clear();
  }
}

/** The space's instruction files as a job's starting instructions, under their paths in /space. */
export function spaceGuidance(files: readonly { file: string; text: string }[]): string[] {
  const block = instructionsGuidance(
    "This space's instruction files (in /space). Follow them; they are the space's own rules, from the people who run it:",
    files.map((f) => ({ path: `/space/${f.file}`, text: f.text })),
  );
  return block ? [block] : [];
}
