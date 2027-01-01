import {
  ApiError,
  type AuditAction,
  DIRECTOR_DEFAULT_NAME,
  DIRECTOR_QUIET_MARKER,
  type DirectorCanvas,
  type DirectorStatus,
  type directorTools,
  type InboxTask,
  injectSystemNote,
  type Job,
  type ModelOptions,
  newId,
  type PersonRef,
  type Principal,
  type SystemNote,
  type WorkspaceRole,
} from "@turnpanel/api";
import type { SurfaceOutcome } from "@turnpanel/ui-schema";
import { inputHash } from "../registry/director-rule.js";
import type { SpaceRecord } from "../spaces/space-store.js";
import { MODE_TOOL } from "./modes.js";
import { onboardingStartNote, resetStartNote } from "./onboarding.js";
import type { DirectorSettings, DirectorStore } from "./store.js";

/** What the Director needs of a space's jobs (the space's JobService). */
export interface DirectorJobs {
  start(input: {
    owner: string;
    createdBy: PersonRef;
    message: { text: string; attachments: [] };
    harness?: string;
    model?: string;
    modelOptions?: ModelOptions;
    permissionMode?: string;
    title?: string;
  }): Promise<Job>;
  get(jobId: string): Job;
  archive(jobId: string, by: PersonRef, restore: boolean): Promise<Job>;
  switchHarness(jobId: string, harness: string, by: PersonRef): Promise<Job>;
  setModel(jobId: string, model: string, by: PersonRef, options?: ModelOptions): Promise<void>;
  setPermissionMode(
    jobId: string,
    mode: string,
    by: PersonRef,
    describe: { label: string },
  ): Promise<{ applies: "now" | "next_turn"; changed: boolean }>;
  deliverNote(jobId: string, note: SystemNote): void;
  endProcess(jobId: string): Promise<void>;
}

/** One `director_confirm` request still waiting in a Director job (director.md section 4.1). */
export interface OpenConfirm {
  requestId: string;
  jobId: string;
  tool: string;
  spaceId?: string;
  summary: string;
  input: unknown;
  inputHash: string;
}

export interface DirectorDeps {
  store: DirectorStore;
  /** This node: a Director space is homed where it was turned on. */
  nodeId: string;
  space(spaceId: string): SpaceRecord | undefined;
  createSpace(personId: string): SpaceRecord;
  /** Makes the space's folders on the host (space-runtime.md section 8). */
  bringUp(space: SpaceRecord): Promise<void>;
  destroySpace(space: SpaceRecord): Promise<unknown>;
  jobs(spaceId: string): DirectorJobs;
  workspaceRole(personId: string): WorkspaceRole | undefined;
  /** `host_access` (space-runtime.md section 8). */
  hostAccess(): boolean;
  /** The organization setting `director` (config-and-air-gap.md section 1). */
  organizationOn(): boolean;
  personName(personId: string): string;
  /** Harnesses installed in a space (pi always is). */
  installed(spaceId: string, harness: string): boolean;
  /** Open approvals, questions and elicitations in a job. */
  openRequests(spaceId: string, jobId: string): number;
  /** Open `director_confirm` requests in a job. */
  openConfirms(spaceId: string, jobId: string): OpenConfirm[];
  /** Closes one `director_confirm` request (`request.resolved`). */
  closeConfirm(
    spaceId: string,
    jobId: string,
    requestId: string,
    outcome: "approved" | "declined" | "superseded",
    by: PersonRef | "system",
  ): void;
  /**
   * Why a recorded call no longer fits what the person was shown, if it doesn't (director.md section 5.2). Throws
   * when it can't tell right now, such as a node that is offline; the card then stays.
   */
  confirmProblem?(principal: Principal, open: OpenConfirm): Promise<string | undefined>;
  /** Runs a call the person allowed, exactly as recorded, as their Director (the registry's `runConfirmed`). */
  runConfirmed(input: {
    principal: Principal;
    requestId: string;
    tool: string;
    space: string | undefined;
    input: unknown;
  }): Promise<unknown>;
  serviceReviews?(personId: string): NonNullable<DirectorStatus["serviceReviews"]>;
  /** Tokens in the private space across all Director conversations. */
  usage?(spaceId: string, periodStart: Date): DirectorStatus["usage"];
  /** Monthly budget includes delegated work on this node too. */
  spentUsd?(settings: DirectorSettings, periodStart: Date): number;
  notify?(
    personId: string,
    kind: "director.paused" | "director.budget" | "director.needs_you" | "director.answered",
    title: string,
    body?: string,
    route?: string,
  ): void;
  audit?(personId: string, action: DirectorAuditAction, details?: Record<string, unknown>): void;
  /** Best-effort live space snapshot gathered during first-time onboarding (reuses `director.overview`). */
  onboardingOverview?(personId: string): Promise<directorTools.OverviewSpace[]>;
  /** Director's state changed (the rail tile and the Director page read it again). */
  changed?(personId: string): void;
  clock?: () => Date;
}

/** What the Director module records in the audit log (director.md section 13). */
export type DirectorAuditAction = Extract<
  AuditAction,
  | "director.enabled"
  | "director.disabled"
  | "director.paused"
  | "director.resumed"
  | "director.reset"
  | "director.settings_changed"
  | "director.confirm_resolved"
>;

const ADMIN_ROLES: ReadonlySet<WorkspaceRole> = new Set(["owner", "admin"]);
const ONBOARDING_OVERVIEW_TIMEOUT_MS = 1_500;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Each organization admin's Director (director.md): its space, its current job, its settings, and who may have one.
 */
export class DirectorService {
  private readonly clock: () => Date;

  constructor(private readonly d: DirectorDeps) {
    this.clock = d.clock ?? (() => new Date());
  }

  /** Why a person can't have a Director now, if they can't (director.md section 1). */
  unavailable(personId: string): "not_admin" | "host_closed" | "organization_off" | undefined {
    const role = this.d.workspaceRole(personId);
    if (!role || !ADMIN_ROLES.has(role)) return "not_admin";
    if (!this.d.hostAccess()) return "host_closed";
    if (!this.d.organizationOn()) return "organization_off";
    return undefined;
  }

  /**
   * For the credential resolver: the Director space when `jobId` is the person's current Director job and the token
   * may act (director.md section 3); null otherwise.
   */
  current(personId: string, jobId: string): { spaceId: string } | null {
    const s = this.d.store.get(personId);
    if (!s?.enabled || s.jobId !== jobId || !s.spaceId) return null;
    if (s.pausedReason) return null;
    if (this.unavailable(personId)) return null;
    return { spaceId: s.spaceId };
  }

  /** Whether a job is someone's current Director job, for its launch (token claim, MCP address, guidance). */
  isDirectorJob(spaceId: string, jobId: string): boolean {
    // Decided from the space and the job, not the stored job id: a new Director job launches before it is stored.
    const space = this.d.space(spaceId);
    if (space?.kind !== "director" || !space.ownerPersonId) return false;
    const job = this.tryJob(spaceId, jobId);
    return !!job && job.ownerId === space.ownerPersonId && !job.parentJobId && !job.archivedAt;
  }

  /** The person whose Director space this is, if it is one. */
  ownerOf(spaceId: string): string | undefined {
    const space = this.d.space(spaceId);
    return space?.kind === "director" ? (space.ownerPersonId ?? undefined) : undefined;
  }

  status(personId: string, precomputedSpent?: number): DirectorStatus {
    const reason = this.unavailable(personId);
    const s = this.d.store.get(personId);
    const period = this.periodStart();
    const base = {
      available: !reason,
      ...(reason ? { unavailableReason: reason } : {}),
      // Older failed first launches recorded setup before there was a job. Keep sign-in reachable.
      enabled: Boolean(s?.enabled && s.jobId),
      setUp: Boolean(s?.setUpAt && s.jobId),
      name: s?.name || DIRECTOR_DEFAULT_NAME,
      harness: s?.harness ?? "pi",
      model: s?.model ?? null,
      modelOptions: s?.modelOptions ?? {},
      permissionMode: s?.permissionMode ?? null,
      budget: {
        capUsd: s?.budgetUsdMonth ?? null,
        spentUsd: s ? (precomputedSpent ?? this.d.spentUsd?.(s, period) ?? 0) : 0,
        periodStart: period.toISOString(),
      },
      heartbeatMinutes: s ? s.heartbeatMinutes : 60,
      delegateJobDecisions: s?.delegateJobDecisions ?? false,
      publicReads: s?.publicReads ?? [],
      publicReadsRevision: s?.publicReadsRevision ?? 0,
      answerAfterMinutes: s ? s.answerAfterMinutes : 10,
    };
    if (!s?.spaceId) return { ...base, state: "off", attention: 0 };
    const job = s.jobId ? this.tryJob(s.spaceId, s.jobId) : undefined;
    const serviceReviews = !reason && s.enabled && job ? (this.d.serviceReviews?.(personId) ?? []) : [];
    const attention = job
      ? serviceReviews.length +
        this.d.openRequests(s.spaceId, job.id) +
        this.d.openConfirms(s.spaceId, job.id).length
      : 0;
    const usage =
      !reason && this.ownerOf(s.spaceId) === personId ? this.d.usage?.(s.spaceId, period) : undefined;
    const ids = {
      ...(serviceReviews.length ? { serviceReviews } : {}),
      ...(usage ? { usage } : {}),
      spaceId: s.spaceId,
      ...(job ? { jobId: job.id } : {}),
    };
    const pausedReason = s.pausedReason ?? (reason === "not_admin" ? "lost_access" : undefined);
    if (!base.enabled) return { ...base, ...ids, state: "off", attention };
    if (pausedReason) return { ...base, ...ids, state: "paused", pausedReason, attention };
    return { ...base, ...ids, state: stateOf(job), attention };
  }

  /**
   * Makes the Director space the first time and brings it up, without turning Director on (director.md §10), so
   * setup can install harnesses into it and list their models before Director's first turn.
   */
  async prepare(personId: string): Promise<DirectorStatus> {
    const reason = this.unavailable(personId);
    if (reason) throw new ApiError("unavailable", unavailableWords(reason));
    const had = this.d.store.get(personId)?.spaceId;
    await this.ensureSpace(personId);
    if (!had) this.d.changed?.(personId);
    return this.status(personId);
  }

  /** Shows setup again (director.md section 11): only `setUp` changes; settings and a running Director stay. */
  async restartSetup(personId: string): Promise<DirectorStatus> {
    const reason = this.unavailable(personId);
    if (reason) throw new ApiError("unavailable", unavailableWords(reason));
    const s = this.d.store.ensure(personId);
    if (s.setUpAt) {
      this.d.store.update(personId, { setUpAt: null });
      this.d.changed?.(personId);
    }
    return this.status(personId);
  }

  /** Turns Director on: makes its space the first time and a Director job when there is none (director.md §10). */
  async enable(personId: string): Promise<DirectorStatus> {
    const reason = this.unavailable(personId);
    if (reason) throw new ApiError("unavailable", unavailableWords(reason));
    const ensured = await this.ensureSpace(personId);
    const space = ensured.space;
    const s = ensured.s;
    const job = s.jobId ? this.tryJob(space.id, s.jobId) : undefined;
    const wasOff = !s.enabled;
    if (!job || job.archivedAt) await this.startJob(s, space.id, { onboarding: !s.setUpAt || !s.jobId });
    this.d.store.update(personId, {
      enabled: true,
      pausedReason: null,
      ...(s.setUpAt ? {} : { setUpAt: this.clock().toISOString() }),
    });
    if (wasOff) this.d.audit?.(personId, "director.enabled");
    this.d.changed?.(personId);
    return this.status(personId);
  }

  /** Turns Director off: its turn and harness end; its space and conversation stay. */
  async disable(personId: string): Promise<DirectorStatus> {
    const s = this.d.store.get(personId);
    if (!s?.enabled) return this.status(personId);
    this.d.store.update(personId, { enabled: false });
    await this.endProcess(s);
    this.d.audit?.(personId, "director.disabled");
    this.d.changed?.(personId);
    return this.status(personId);
  }

  async pause(personId: string): Promise<DirectorStatus> {
    const s = this.requireOn(personId);
    if (!s.pausedReason) {
      this.d.store.update(personId, { pausedReason: "person" });
      await this.endProcess(s);
      this.d.audit?.(personId, "director.paused", { reason: "person" });
      this.d.changed?.(personId);
    }
    return this.status(personId);
  }

  async resume(personId: string): Promise<DirectorStatus> {
    const reason = this.unavailable(personId);
    if (reason) throw new ApiError("unavailable", unavailableWords(reason));
    const s = this.requireOn(personId);
    if (s.pausedReason === "budget") {
      const spent = this.d.spentUsd?.(s, this.periodStart()) ?? 0;
      if (s.budgetUsdMonth !== null && spent >= s.budgetUsdMonth)
        throw new ApiError(
          "conflict",
          `Your Director has used its budget of $${s.budgetUsdMonth} this month. Raise the budget to resume it.`,
        );
    }
    if (s.pausedReason) {
      this.d.store.update(personId, { pausedReason: null });
      this.d.audit?.(personId, "director.resumed");
      this.d.changed?.(personId);
    }
    return this.status(personId);
  }

  /** Start over: the current conversation is archived and a new one starts (director.md section 3). */
  async reset(personId: string): Promise<DirectorStatus> {
    const reason = this.unavailable(personId);
    if (reason) throw new ApiError("unavailable", unavailableWords(reason));
    const s = this.requireOn(personId);
    if (s.pausedReason) throw new ApiError("conflict", "Resume Director before starting over.");
    const spaceId = s.spaceId as string;
    const by: PersonRef = { type: "person", id: personId };
    if (s.jobId) {
      const job = this.tryJob(spaceId, s.jobId);
      if (job) {
        for (const c of this.d.openConfirms(spaceId, job.id))
          this.d.closeConfirm(spaceId, job.id, c.requestId, "superseded", "system");
        await this.d.jobs(spaceId).endProcess(job.id);
        if (!job.archivedAt) await this.d.jobs(spaceId).archive(job.id, by, false);
      }
    }
    await this.startJob(this.d.store.get(personId) as DirectorSettings, spaceId);
    this.d.audit?.(personId, "director.reset");
    this.d.changed?.(personId);
    return this.status(personId);
  }

  async setSettings(
    personId: string,
    input: {
      name?: string | null | undefined;
      harness?: string | undefined;
      model?: string | null | undefined;
      modelOptions?: Record<string, string> | undefined;
      permissionMode?: string | null | undefined;
      budgetUsdMonth?: number | null | undefined;
      heartbeatMinutes?: number | null | undefined;
      delegateJobDecisions?: boolean | undefined;
      publicReads?: { revision: number; rules: directorTools.PublicReads } | undefined;
      answerAfterMinutes?: number | null | undefined;
    },
  ): Promise<DirectorStatus> {
    const reason = this.unavailable(personId);
    if (reason) throw new ApiError("unavailable", unavailableWords(reason));
    const s = this.d.store.ensure(personId);
    const by: PersonRef = { type: "person", id: personId };
    const job = s.spaceId && s.jobId ? this.tryJob(s.spaceId, s.jobId) : undefined;
    const live = job && !job.archivedAt ? job : undefined;
    const jobs = s.spaceId ? this.d.jobs(s.spaceId) : undefined;
    if (input.publicReads && Object.keys(input).some((key) => key !== "publicReads"))
      throw new ApiError("invalid_input", "Save public read rules separately from other settings.");
    const harnessChanged = input.harness !== undefined && input.harness !== s.harness;
    const name = input.name !== undefined ? input.name?.trim() || null : s.name;
    if (harnessChanged && s.spaceId && !this.d.installed(s.spaceId, input.harness as string))
      throw new ApiError(
        "invalid_input",
        `${input.harness} isn't installed for your Director. Install it from Director settings first.`,
      );
    // A running conversation hears its new name; nothing needs saying back. Never wake off/paused Directors.
    if (name !== s.name && s.enabled && !s.pausedReason && live && jobs)
      jobs.deliverNote(live.id, {
        noteId: newId("message"),
        kind: "director.renamed",
        summary: `Renamed to ${name ?? DIRECTOR_DEFAULT_NAME}`,
        agentText: `Your person now calls you ${name ?? DIRECTOR_DEFAULT_NAME}. Use that name for yourself from now on. No reply is needed: end with only ${DIRECTOR_QUIET_MARKER}.`,
      });
    if (harnessChanged && live && jobs) await jobs.switchHarness(live.id, input.harness as string, by);
    const harness = input.harness ?? s.harness;
    // A new harness starts on its own default model unless one is named with it.
    const model = input.model !== undefined ? input.model : harnessChanged ? null : s.model;
    const modelOptions = input.modelOptions ?? (harnessChanged ? {} : s.modelOptions);
    if (live && jobs && model && (model !== s.model || input.modelOptions !== undefined))
      await jobs.setModel(live.id, model, by, modelOptions);
    if (input.permissionMode !== undefined && input.permissionMode !== null && live && jobs)
      await jobs.setPermissionMode(live.id, input.permissionMode, by, { label: input.permissionMode });
    this.d.store.update(
      personId,
      {
        ...(input.name !== undefined ? { name: input.name?.trim() || null } : {}),
        harness,
        model,
        modelOptions,
        ...(input.permissionMode !== undefined || harnessChanged
          ? { permissionMode: input.permissionMode ?? null }
          : {}),
        ...(input.budgetUsdMonth !== undefined ? { budgetUsdMonth: input.budgetUsdMonth } : {}),
        ...(input.heartbeatMinutes !== undefined ? { heartbeatMinutes: input.heartbeatMinutes } : {}),
        ...(input.delegateJobDecisions !== undefined
          ? { delegateJobDecisions: input.delegateJobDecisions }
          : {}),
        ...(input.answerAfterMinutes !== undefined ? { answerAfterMinutes: input.answerAfterMinutes } : {}),
      },
      input.publicReads,
    );
    // A raised budget lets a Director paused at its cap carry on; a lowered cap pauses immediately if exceeded.
    const after = this.d.store.get(personId) as DirectorSettings;
    if (input.budgetUsdMonth !== undefined) {
      if (after.pausedReason === "budget") {
        const spent = this.d.spentUsd?.(after, this.periodStart()) ?? 0;
        if (after.budgetUsdMonth === null || spent < after.budgetUsdMonth)
          this.d.store.update(personId, { pausedReason: null });
      } else if (after.enabled && !after.pausedReason && after.budgetUsdMonth !== null) {
        await this.checkBudget(personId);
      }
    }
    // Without the delegation, a card that would widen a job's mode has nothing to stand on.
    if (input.delegateJobDecisions === false && s.spaceId && s.jobId)
      for (const open of this.d.openConfirms(s.spaceId, s.jobId))
        if (open.tool === MODE_TOOL)
          this.d.closeConfirm(s.spaceId, s.jobId, open.requestId, "superseded", "system");
    this.d.audit?.(personId, "director.settings_changed", {
      ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
    });
    this.d.changed?.(personId);
    return this.status(personId);
  }

  /**
   * The person allows or denies a call their Director asked them to confirm (director.md §4.1). On allow it runs
   * exactly the recorded call as their Director and the result goes back to the Director as a system note.
   */
  async confirm(
    personId: string,
    input: { requestId: string; allow: boolean; note?: string | undefined },
  ): Promise<{ ok: true; result?: unknown; error?: { code: string; message: string } }> {
    const s = this.d.store.get(personId);
    if (!s?.spaceId || !s.jobId)
      throw new ApiError("not_found", "That request isn't open any more. It may already be decided.");
    const spaceId = s.spaceId;
    const jobId = s.jobId;
    const open = this.d.openConfirms(spaceId, jobId).find((c) => c.requestId === input.requestId);
    if (!open)
      throw new ApiError("not_found", "That request isn't open any more. It may already be decided.");
    const by: PersonRef = { type: "person", id: personId };
    const note = input.note?.trim();
    if (!input.allow) {
      this.d.closeConfirm(spaceId, jobId, open.requestId, "declined", by);
      this.d.audit?.(personId, "director.confirm_resolved", { requestId: open.requestId, allow: false });
      if (s.enabled && !s.pausedReason)
        this.tell(spaceId, jobId, open, `${this.d.personName(personId)} declined: ${open.summary}.`, note);
      this.d.changed?.(personId);
      return { ok: true };
    }
    if (!s.enabled || s.pausedReason)
      throw new ApiError("conflict", "Turn on and resume Director before allowing this action.");
    if (inputHash(open.tool, open.spaceId, open.input) !== open.inputHash) {
      this.d.closeConfirm(spaceId, jobId, open.requestId, "superseded", "system");
      throw new ApiError(
        "conflict",
        "This request changed after it was recorded, so it wasn't run. Ask your Director to make the call again.",
      );
    }
    const reason = this.unavailable(personId);
    if (reason) throw new ApiError("unavailable", unavailableWords(reason));
    const role = this.d.workspaceRole(personId);
    const principal: Principal = {
      caller: "director",
      personId,
      ...(role ? { workspaceRole: role } : {}),
      spaces: "all",
      jobId,
      directorSpaceId: spaceId,
      origin: "internal",
    };
    const problem = await this.d.confirmProblem?.(principal, open);
    // The check may take a moment: a second click or a reset meanwhile must not run the call again.
    const now = this.d.store.get(personId);
    if (
      now?.jobId !== jobId ||
      !now.enabled ||
      now.pausedReason ||
      !this.d.openConfirms(spaceId, jobId).some((c) => c.requestId === open.requestId)
    )
      throw new ApiError("conflict", "That request isn't open any more. It may already be decided.");
    if (problem) {
      this.d.closeConfirm(spaceId, jobId, open.requestId, "superseded", "system");
      this.tell(spaceId, jobId, open, `${open.summary}. It wasn't run: ${problem}`, undefined);
      this.d.changed?.(personId);
      throw new ApiError("conflict", `${problem} Nothing was changed.`);
    }
    this.d.closeConfirm(spaceId, jobId, open.requestId, "approved", by);
    this.d.audit?.(personId, "director.confirm_resolved", { requestId: open.requestId, allow: true });
    let result: unknown;
    let error: { code: string; message: string } | undefined;
    try {
      result = await this.d.runConfirmed({
        principal,
        requestId: open.requestId,
        tool: open.tool,
        space: open.spaceId,
        input: open.input,
      });
    } catch (e) {
      const err = ApiError.from(e);
      error = { code: err.code, message: err.message };
    }
    const name = this.d.personName(personId);
    const outcome = error
      ? `${name} allowed it, but it failed (${error.code}): ${error.message}`
      : `${name} allowed it and it ran. Result: ${clip(JSON.stringify(result ?? null))}`;
    this.tell(spaceId, jobId, open, `${open.summary}. ${outcome}`, note);
    this.d.changed?.(personId);
    return error ? { ok: true, error } : { ok: true, result };
  }

  /**
   * A person's organization role changed or they were removed (director.md section 1): a Director whose person isn't
   * an organization admin any more stops at once; one whose person was removed is deleted.
   */
  async accessChanged(personId: string): Promise<void> {
    const s = this.d.store.get(personId);
    if (!s) return;
    const role = this.d.workspaceRole(personId);
    if (!role) {
      if (s.jobId && s.spaceId) await this.endProcess(s);
      const space = s.spaceId ? this.d.space(s.spaceId) : undefined;
      if (space) await this.d.destroySpace(space).catch(() => {});
      this.d.store.remove(personId);
      this.d.changed?.(personId);
      return;
    }
    if (ADMIN_ROLES.has(role) || !s.enabled || s.pausedReason === "lost_access") return;
    this.d.store.update(personId, { pausedReason: "lost_access" });
    await this.endProcess(s);
    this.d.audit?.(personId, "director.paused", { reason: "lost_access" });
    this.d.notify?.(
      personId,
      "director.paused",
      "Your Director stopped",
      "You aren't an organization admin any more, so your Director can't act for you.",
    );
    this.d.changed?.(personId);
  }

  /** The organization setting `director` changed (config-and-air-gap.md section 1). */
  async organizationChanged(on: boolean): Promise<void> {
    for (const s of this.d.store.all()) {
      if (!s.enabled) continue;
      if (!on && !s.pausedReason) {
        this.d.store.update(s.personId, { pausedReason: "organization" });
        await this.endProcess(s);
        this.d.audit?.(s.personId, "director.paused", { reason: "organization" });
        this.d.notify?.(
          s.personId,
          "director.paused",
          "Your Director stopped",
          "An organization admin turned Director off for the organization.",
        );
        this.d.changed?.(s.personId);
      } else if (on && s.pausedReason === "organization") {
        this.d.store.update(s.personId, { pausedReason: null });
        this.d.changed?.(s.personId);
      }
    }
  }

  /**
   * Whether the Director may be woken now (director.md section 6): on, not paused, its person still able to have one.
   */
  active(personId: string): DirectorSettings | undefined {
    const s = this.d.store.get(personId);
    if (!s?.enabled || s.pausedReason || !s.spaceId || !s.jobId) return undefined;
    if (this.unavailable(personId)) return undefined;
    return s;
  }

  /** The person whose Director job this is, if it is someone's current one. */
  personOfJob(jobId: string): string | undefined {
    return this.d.store.all().find((s) => s.jobId === jobId)?.personId;
  }

  /** Every person with a Director turned on. */
  enabledPeople(): string[] {
    return this.d.store
      .all()
      .filter((s) => s.enabled)
      .map((s) => s.personId);
  }

  setAgentPreferences(personId: string, agentPreferences: directorTools.AgentPreferences) {
    const reason = this.unavailable(personId);
    if (reason) throw new ApiError("unavailable", unavailableWords(reason));
    this.d.store.ensure(personId);
    const saved = this.d.store.update(personId, { agentPreferences });
    this.d.audit?.(personId, "director.settings_changed", { agentPreferenceCount: agentPreferences.length });
    this.d.changed?.(personId);
    return saved.agentPreferences;
  }

  /** The person's settings, if they have ever turned Director on. */
  settings(personId: string): DirectorSettings | undefined {
    return this.d.store.get(personId);
  }

  /**
   * Checks the month's spend against the cap (director.md section 8): one warning at 80% each month, and a pause at
   * 100% that stops the Director's turn. Jobs it started keep running.
   */
  async checkBudget(personId: string): Promise<number | undefined> {
    const s = this.d.store.get(personId);
    if (!s?.enabled || s.budgetUsdMonth === null) return undefined;
    const period = this.periodStart();
    const spent = this.d.spentUsd?.(s, period) ?? 0;
    const cap = s.budgetUsdMonth;
    const month = period.toISOString().slice(0, 7);
    const money = (n: number) => `$${n.toFixed(2)}`;
    if (spent >= cap) {
      if (s.pausedReason) return spent;
      this.d.store.update(personId, { pausedReason: "budget", budgetWarnedPeriod: month });
      await this.endProcess(s);
      this.d.audit?.(personId, "director.paused", { reason: "budget" });
      this.d.notify?.(
        personId,
        "director.budget",
        "Your Director reached its budget",
        `It has used ${money(spent)} of ${money(cap)} this month and is paused. Jobs it started keep running. Raise the budget in Director settings to carry on.`,
        "/settings/director",
      );
      this.d.changed?.(personId);
      return spent;
    }
    if (s.pausedReason === "budget") {
      this.d.store.update(personId, { pausedReason: null });
      this.d.audit?.(personId, "director.resumed");
      this.d.changed?.(personId);
      return spent;
    }
    if (spent >= cap * 0.8 && s.budgetWarnedPeriod !== month) {
      this.d.store.update(personId, { budgetWarnedPeriod: month });
      this.d.notify?.(
        personId,
        "director.budget",
        "Your Director has used 80% of its budget",
        `It has used ${money(spent)} of ${money(cap)} this month. It pauses when it reaches ${money(cap)}.`,
        "/settings/director",
      );
      this.d.changed?.(personId);
    }
    return spent;
  }

  /** Tells the person something about their Director (director.md section 9). */
  tellPerson(
    personId: string,
    kind: "director.needs_you" | "director.answered",
    title: string,
    body?: string,
    route?: string,
  ): void {
    this.d.notify?.(personId, kind, title, body, route);
    this.d.changed?.(personId);
  }

  /** The first day of this month, UTC, from which the budget counts (director.md section 8). */
  periodStart(): Date {
    const now = this.clock();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }

  /** The person's settings and their Director space, made the first time, on this node and brought up. */
  private async ensureSpace(personId: string): Promise<{ s: DirectorSettings; space: SpaceRecord }> {
    let s = this.d.store.ensure(personId);
    let space = s.spaceId ? this.d.space(s.spaceId) : undefined;
    if (!space) {
      space = this.d.createSpace(personId);
      s = this.d.store.update(personId, { spaceId: space.id, jobId: null });
    }
    if (space.homeNodeId !== this.d.nodeId)
      throw new ApiError("conflict", "Your Director lives on another node. Turn it on from that node.");
    await this.d.bringUp(space);
    return { s, space };
  }

  private requireOn(personId: string): DirectorSettings {
    const s = this.d.store.get(personId);
    if (!s?.enabled || !s.spaceId) throw new ApiError("conflict", "Your Director is off. Turn it on first.");
    return s;
  }

  private tryJob(spaceId: string, jobId: string): Job | undefined {
    try {
      return this.d.jobs(spaceId).get(jobId);
    } catch {
      return undefined;
    }
  }

  private async startJob(
    s: DirectorSettings,
    spaceId: string,
    opts: { onboarding?: boolean } = {},
  ): Promise<Job> {
    const harness = this.d.installed(spaceId, s.harness) ? s.harness : "pi";
    const personName = this.d.personName(s.personId);
    const directorName = s.name || DIRECTOR_DEFAULT_NAME;
    const snapshot =
      opts.onboarding && this.d.onboardingOverview
        ? await withTimeout(this.d.onboardingOverview(s.personId), ONBOARDING_OVERVIEW_TIMEOUT_MS)
        : undefined;
    const note = opts.onboarding
      ? onboardingStartNote({ personName, directorName, snapshot })
      : resetStartNote({ personName, directorName });
    const job = await this.d.jobs(spaceId).start({
      owner: s.personId,
      createdBy: { type: "person", id: s.personId },
      message: { text: injectSystemNote(note), attachments: [] },
      harness,
      ...(harness === s.harness && s.model ? { model: s.model } : {}),
      ...(harness === s.harness && Object.keys(s.modelOptions).length
        ? { modelOptions: s.modelOptions }
        : {}),
      ...(harness === s.harness && s.permissionMode ? { permissionMode: s.permissionMode } : {}),
      title: "Director",
    });
    this.d.store.update(s.personId, { jobId: job.id, harness });
    return job;
  }

  private async endProcess(s: DirectorSettings): Promise<void> {
    if (!s.spaceId || !s.jobId || !this.tryJob(s.spaceId, s.jobId)) return;
    await this.d
      .jobs(s.spaceId)
      .endProcess(s.jobId)
      .catch(() => {});
  }

  serviceReviewed(personId: string, spaceId: string, serviceId: string, approved: boolean) {
    this.d.changed?.(personId);
    const s = this.active(personId);
    if (!s?.spaceId || !s.jobId) return;
    const summary = approved ? "Service update approved" : "Service update rejected";
    this.d.jobs(s.spaceId).deliverNote(s.jobId, {
      noteId: newId("message"),
      kind: "director.confirmed",
      summary,
      agentText: `${summary} by the member for ${serviceId} in ${spaceId}. ${approved ? "Check current service status before reporting success." : "Leave the settings alone. Do not retry."}`,
    });
  }

  /** Wakes Director when its person answers or resolves a Director-created item on the Inbox Kanban board. */
  inboxTaskResolved(personId: string, task: InboxTask) {
    this.d.changed?.(personId);
    const s = this.active(personId);
    if (!s?.spaceId || !s.jobId) return;
    const refs = [
      task.spaceId ? `space ${task.spaceId}` : null,
      task.jobId ? `job ${task.jobId}` : null,
      task.outcomeId ? `outcome ${task.outcomeId}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    const summary = `Inbox task resolved: ${task.title}`.slice(0, 160);
    const agentText = [
      `Your person ${task.response ? "responded to" : "completed"} the Inbox ${task.kind} task "${task.title}" (${task.id}${refs ? `, ${refs}` : ""}).`,
      ...(task.response ? ["", `Their response: ${task.response}`] : []),
      "",
      "Act on their input, update your live Canvas with canvas_patch (focus: false) if it tracks this decision or workstream, and follow up on any blocked work, outcome cycle or job. Reply in chat only if there is a result or follow-up question they need to see.",
    ].join("\n");
    this.d.jobs(s.spaceId).deliverNote(s.jobId, {
      noteId: newId("message"),
      kind: "director.inbox_task_resolved",
      summary,
      agentText,
    });
  }

  /** Wakes Director when its person interacts with a button, choice, board, simulator or form on Canvas. */
  canvasInteracted(
    personId: string,
    event: {
      canvas: DirectorCanvas;
      action: string;
      summary: string;
      outcome: SurfaceOutcome;
      stateUpdated: boolean;
    },
  ) {
    const s = this.active(personId);
    if (!s?.spaceId || !s.jobId) return;
    const summary = `Canvas (${event.canvas.title}): ${event.summary}`.slice(0, 160);
    const payload = JSON.stringify(event.outcome);
    const agentText = [
      `Your person interacted with your live Canvas "${event.canvas.title}" (revision ${event.canvas.revision}).`,
      `Action: ${event.action}`,
      `Summary: ${event.summary}`,
      `Outcome payload: ${payload}`,
      ...(event.stateUpdated
        ? [
            "TurnPanel already applied this state update to Canvas surface.data live. Act only if further work or layout adaptation is needed; otherwise end with [quiet].",
          ]
        : [
            "Act on this interaction now (for example dispatch/update work, run checks, or call canvas.patch / canvas.set to adapt the Canvas). Reply in chat only if there is a result or decision they need to see; otherwise end with [quiet].",
          ]),
    ].join("\n");
    this.d.jobs(s.spaceId).deliverNote(s.jobId, {
      noteId: newId("message"),
      kind: "director.canvas_action",
      summary,
      agentText,
    });
  }

  private tell(spaceId: string, jobId: string, open: OpenConfirm, text: string, note: string | undefined) {
    const agentText = `${text}${note ? `\n\nTheir note: ${note}` : ""}\n\n(Request ${open.requestId}, ${open.tool}.)`;
    this.d.jobs(spaceId).deliverNote(jobId, {
      noteId: newId("message"),
      kind: "director.confirmed",
      summary: text.length > 160 ? `${text.slice(0, 157)}...` : text,
      agentText,
    });
  }
}

function stateOf(job: Job | undefined): DirectorStatus["state"] {
  if (!job || job.archivedAt) return "idle";
  switch (job.status) {
    case "queued":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
    case "paused_usage_limit":
      return "running";
    default:
      return "idle";
  }
}

function clip(text: string, max = 4000): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

export function unavailableWords(reason: "not_admin" | "host_closed" | "organization_off"): string {
  switch (reason) {
    case "not_admin":
      return "Director is for organization admins only.";
    case "host_closed":
      return "Director runs on this computer, and this organization keeps the computer closed, so Director isn't available here.";
    default:
      return "An organization admin has turned Director off for this organization.";
  }
}
