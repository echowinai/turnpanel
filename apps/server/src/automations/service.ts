import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  type FSWatcher,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ApiError, type AuditRecordInput, automationTools, type Job, newId } from "@turnpanel/api";
import { keyOf, type NodeKey, open, seal } from "../secrets/cipher.js";
import { mkdirShared, shareInSpace } from "../spaces/shared-files.js";
import type { Database } from "../storage/database.js";
import { watchPath } from "../storage/watch-path.js";
import type { Hub } from "../stream/hub.js";
import {
  checked,
  groupKeyOf,
  hashText,
  type ParsedDefinition,
  parseDefinition,
  serializeDefinition,
  setEnabledInText,
} from "./definition.js";
import type { RunAs, RunExecutor, RunHandle, RunOutcome, RunPayload } from "./runner.js";
import { nextRun } from "./schedule.js";
import { isStartupFailure } from "./startup.js";
import { type AutomationRow, AutomationStore, type RunRow } from "./store.js";

type AutomationDefinition = automationTools.AutomationDefinition;
type AutomationRunView = automationTools.AutomationRunView;
type AutomationView = automationTools.AutomationView;
const automationDefinition = automationTools.automationDefinition;
const { DEFAULT_STARTUP_GRACE_SECONDS, MAX_STARTUP_GRACE_SECONDS } = automationTools;
type RunStatus = automationTools.RunStatus;

export interface AutomationMembers {
  /** The person a short id names, or undefined. */
  resolveShortId(shortId: string): string | undefined;
  /** A person's short id, or undefined. */
  shortIdOf(personId: string): string | undefined;
  /** Whether the person is a current member of this space. */
  isMember(personId: string): boolean;
  /** Everyone who administers this space. */
  admins(): string[];
  linuxUser(personId: string): string;
  displayName(personId: string): string;
}

export interface AutomationNotice {
  to: string[];
  kind:
    | "automation.failed"
    | "automation.finished"
    | "automation.needs_approval"
    | "automation.consent"
    | "automation.blocked";
  title: string;
  body: string;
  /** The automation this is about. */
  automationId: string;
}

export interface AutomationServiceDeps {
  spaceId: string;
  /** Encrypts webhook secrets (the node secret key, or one derived from it). */
  secretKey: NodeKey;
  db: Database;
  hub: Hub;
  executor: Pick<RunExecutor, "start">;
  audit: { record(input: AuditRecordInput): unknown };
  /** Host path of `<space>/folder/automations`. */
  automationsDir: string;
  /** Host path of `<space>/folder`: run payload files go under `.runs/`. */
  folderDir: string;
  /** Where that folder is from the process's side: `/space` in a VM. */
  guestFolder: string;
  /** Host path of the space's data folder, where output blobs live. */
  dataDir: string;
  members: AutomationMembers;
  /** The workspace's time zone, for schedules that don't name one. */
  defaultTimeZone(): string;
  notify?(notice: AutomationNotice): void;
  /**
   * An automation's consent was decided or ended: `approved` and `declined` by the member, `superseded` when the
   * change or removal of the automation made a pending consent request moot. The requests module closes the
   * requests jobs left for it (job-events.md, `request.resolved`).
   */
  consentDecided?(
    automationId: string,
    outcome: "approved" | "declined" | "superseded",
    personId?: string,
  ): void;
  /** Hears every space event, whether or not an automation waits for it (Director's self-wakes, director.md §6.1). */
  observeEvent?(event: SpaceEvent): void;
  /** True while the space is archived or paused by an admin: its automations don't run (automations.md §5). */
  isPaused?(): boolean;
  /** Current sandbox boot and health; absent for host spaces. */
  startup?(): { startedAt: number; ready: boolean };
  startupGraceSeconds?(): number;
  /** Where a failure in a timer or event handler is written; it must never escape the handler. */
  log?(line: string): void;
  clock?: () => Date;
  /** Runs allowed at once in the space; more queue (automations.md §7). */
  maxConcurrent?: number;
}

export type RunTrigger = "schedule" | "webhook" | "event" | "manual";

export interface RunRequest {
  trigger: RunTrigger;
  scheduledFor?: string;
  payload?: { bytes: Uint8Array; contentType: string };
  /** Who asked, for the audit log; scheduled and event runs are the system's. */
  actor?: AuditRecordInput["actor"];
  attempt?: number;
  /** A webhook call's `trigger.group_by` value: runs with the same one continue one job. */
  groupKey?: string;
  /** History annotation retained when a queued or retried run finishes. */
  startupNote?: string;
  startupRetried?: boolean;
}

/** What came of a webhook call that passed its check. */
export type WebhookResult = (RunResult & { duplicate?: false }) | { duplicate: true; runId: string | null };

export interface RunResult {
  runId: string;
  status: RunStatus;
  reason: string | null;
}

export interface SpaceEvent {
  type: "job.finished" | "file.created" | "app.event";
  /** For `app.event`: the event's name and the app that emitted it. */
  name?: string;
  app?: string;
  /** For `file.created`: the path relative to the space folder. */
  path?: string;
  data?: Record<string, unknown>;
}

interface Registered {
  parsed: ParsedDefinition;
}

/** How long a delivery's id is remembered, and a body's hash with `dedupe_body` (automations.md §3). */
const DELIVERY_ID_MS = 24 * 60 * 60_000;
const BODY_HASH_MS = 10 * 60_000;
const DELIVERIES_KEPT = 500;
/** A group quiet this long starts a new job on its next call. */
const GROUP_QUIET_MS = 30 * 24 * 60 * 60_000;
const GROUPS_KEPT = 500;

/** A run later than this after its time counts as missed (automations.md §5). */
export const MISSED_GRACE_MS = 2 * 60_000;
const TICK_MS = 15_000;
const DEBOUNCE_MS = 300;
const SYSTEM_ACTOR: AuditRecordInput["actor"] = { type: "system", id: "automations" };

interface Active {
  runId: string;
  automationId: string;
  handle: RunHandle;
}

interface Waiting {
  runId: string;
  automationId: string;
  /** Waits for the same automation's earlier run to end (overlap = "queue"), not only for a free slot. */
  behindOwn: boolean;
  /** A grouped webhook call: it waits for the runs of its group before it (`trigger.group_by`). */
  group?: string;
  notBefore?: number;
  start: () => void;
}

/**
 * One space's automations on its home node: the folder of definition files, their state, the
 * scheduler and the runs (automations.md). The files are the truth; this keeps the table in step.
 */
/** What is bound into an automation's encrypted webhook secret. Also used when the node key is rotated. */
export function webhookAad(spaceId: string, automationId: string): string {
  return `webhook:${spaceId}:${automationId}`;
}

export class AutomationService {
  readonly store: AutomationStore;
  private readonly defs = new Map<string, Registered>();
  private readonly active = new Map<string, Active>();
  private readonly waiting: Waiting[] = [];
  /** The group of each grouped run that is waiting or going: one group's runs go one at a time, in order. */
  private readonly runGroups = new Map<string, { automationId: string; key: string }>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly lastJobStatus = new Map<string, string>();
  private readonly told = new Set<string>();
  private readonly clock: () => Date;
  private watcher: FSWatcher | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Who file changes are attributed to: the system for edits found by the watcher, the person for tool calls. */
  private actor: AuditRecordInput["actor"] = SYSTEM_ACTOR;

  /** Set by `stop`: timers and events that fire after it do nothing (the space's database may be closed). */
  private stopped = false;

  constructor(private readonly deps: AutomationServiceDeps) {
    this.store = new AutomationStore(deps.db);
    this.clock = deps.clock ?? (() => new Date());
  }

  /**
   * Runs work a timer, watcher or the hub started. An exception there would end the whole server, and one can come
   * when the space's database closes under it (a restore replacing the space), so it is written down instead.
   */
  private background(what: string, fn: () => void): void {
    if (this.stopped) return;
    try {
      fn();
    } catch (e) {
      this.deps.log?.(
        `Automations of space ${this.deps.spaceId}: ${what} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // Lifecycle

  /** Reads the folder, ends runs a previous process left going, catches up, and starts watching. */
  start(): void {
    mkdirShared(this.deps.automationsDir, this.deps.folderDir);
    // A webhook call whose run a restart cut off can be delivered again.
    this.store.forgetDeliveries(this.store.interruptStale(this.now()));
    this.sync();
    this.tick();
    try {
      this.watcher = watch(watchPath(this.deps.automationsDir), { persistent: false }, () =>
        this.scheduleSync(),
      );
      this.watcher.on("error", () => {});
    } catch {
      // Without a watcher the periodic tick still picks changes up.
    }
    this.ticker = setInterval(() => {
      this.background("the scheduler", () => {
        this.sync();
        this.tick();
      });
    }, TICK_MS);
    this.ticker.unref?.();
    this.unsubscribe = this.deps.hub.subscribe(`space:${this.deps.spaceId}:jobs`, (e) =>
      this.background("a job event", () => this.onJobEvent(e)),
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.watcher?.close();
    this.watcher = undefined;
    if (this.debounce) clearTimeout(this.debounce);
    if (this.ticker) clearInterval(this.ticker);
    this.unsubscribe?.();
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    await Promise.all([...this.active.values()].map((a) => a.handle.stop().catch(() => {})));
    // Give stopped runs a moment to record how they ended; a job that won't settle must not hold shutdown.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.idle(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3000);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /** Resolves when no run is being started or finished. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  private scheduleSync(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      this.background("reading the automations folder", () => this.sync());
    }, DEBOUNCE_MS);
    this.debounce.unref?.();
  }

  // The folder (automations.md §1)

  /** Brings the table and the in-memory definitions in line with the files. Cheap when nothing changed. */
  sync(): void {
    const zone = this.deps.defaultTimeZone();
    let names: string[] = [];
    try {
      names = readdirSync(this.deps.automationsDir).filter((n) => n.endsWith(".toml") && !n.startsWith("."));
    } catch {
      // No folder yet means no automations.
    }
    const seen = new Set<string>();
    for (const file of names) {
      let text: string;
      try {
        text = readFileSync(join(this.deps.automationsDir, file), "utf8");
      } catch {
        continue;
      }
      seen.add(file);
      const existing = this.store.byFile(file);
      const hash = hashText(text);
      if (
        existing &&
        existing.definition_hash === hash &&
        (this.defs.has(existing.id) || existing.valid === 0)
      ) {
        continue;
      }
      this.register(existing, text, zone, file);
    }
    for (const row of this.store.all()) {
      if (seen.has(row.file)) continue;
      this.defs.delete(row.id);
      this.store.delete(row.id);
      this.deps.audit.record({
        actor: this.actor,
        action: "automation.changed",
        outcome: "success",
        target: { type: "automation", id: row.id, name: row.file, space: this.deps.spaceId },
        context: { space: this.deps.spaceId, automation: row.id },
        details: { change: "deleted", file: row.file },
      });
    }
  }

  private register(existing: AutomationRow | undefined, text: string, zone: string, file?: string): void {
    const result = parseDefinition(text, zone);
    const now = this.clock();
    const previous = existing ? this.defs.get(existing.id)?.parsed : undefined;
    let row = existing;
    const enabledWish = result.ok
      ? result.value.definition.enabled
      : existing
        ? existing.enabled === 1
        : true;
    if (!row) {
      const id = newId("automation");
      this.store.insert({
        id,
        file: file as string,
        definition_hash: result.ok ? result.value.hash : result.hash,
        valid: result.ok ? 1 : 0,
        error: result.ok ? null : result.error,
        enabled: enabledWish ? 1 : 0,
        created_at: now.toISOString(),
      });
      row = this.store.get(id) as AutomationRow;
      this.deps.audit.record({
        actor: this.actor,
        action: "automation.created",
        outcome: "success",
        target: {
          type: "automation",
          id,
          name: result.ok ? result.value.definition.name : row.file,
          space: this.deps.spaceId,
        },
        context: { space: this.deps.spaceId, automation: id },
        details: { file: row.file, valid: result.ok },
      });
    }
    if (!result.ok) {
      this.defs.delete(row.id);
      this.store.setDefinition(row.id, {
        hash: result.hash,
        valid: false,
        error: result.error,
        enabled: row.enabled === 1,
        nextRunAt: null,
      });
      return;
    }
    const value = result.value;
    this.defs.set(row.id, { parsed: value });

    // A next run set before still stands if the schedule is the same: it may be due, which is how missed runs are found.
    const sameSchedule =
      previous !== undefined
        ? JSON.stringify(previous.definition.trigger) === JSON.stringify(value.definition.trigger)
        : existing !== undefined && existing.definition_hash === value.hash;
    let next: string | null = null;
    if (value.schedule && enabledWish) {
      next =
        sameSchedule && existing?.next_run_at
          ? existing.next_run_at
          : iso(nextRun(value.schedule, now.getTime()));
    }
    this.store.setDefinition(row.id, {
      hash: value.hash,
      valid: true,
      error: null,
      enabled: enabledWish,
      nextRunAt: next,
    });

    if (existing && (existing.enabled === 1) !== enabledWish) {
      this.deps.audit.record({
        actor: this.actor,
        action: enabledWish ? "automation.enabled" : "automation.disabled",
        outcome: "success",
        target: { type: "automation", id: row.id, name: value.definition.name, space: this.deps.spaceId },
        context: { space: this.deps.spaceId, automation: row.id },
      });
    }
    if (existing && existing.definition_hash !== value.hash) {
      this.deps.audit.record({
        actor: this.actor,
        action: "automation.changed",
        outcome: "success",
        target: { type: "automation", id: row.id, name: value.definition.name, space: this.deps.spaceId },
        context: { space: this.deps.spaceId, automation: row.id },
        details: { file: row.file, change: "edited" },
      });
    }
    // A changed definition needs consent again (automations.md §4).
    const consent = this.store.consentOf(row);
    if (consent && consent.definitionHash !== value.consentHash) {
      // The member it runs as made the change themselves, so their consent covers it.
      if (
        this.consentingPerson() === consent.member &&
        this.runsAsPerson(value.definition) === consent.member
      ) {
        this.store.setConsent(row.id, { member: consent.member, definitionHash: value.consentHash });
        return;
      }
      this.store.setConsent(row.id, null);
      this.consentChanged(row.id, "superseded");
      this.notifyMember(
        row.id,
        consent.member,
        value.definition.name,
        "automation.consent",
        `"${value.definition.name}" changed`,
        "An automation that runs as you was changed, so it is waiting for you to approve it again.",
      );
    }
  }

  private fileOf(id: string): string {
    const row = this.store.get(id);
    if (!row)
      throw new ApiError(
        "not_found",
        "That automation doesn't exist in this space. List automations to see them.",
      );
    return join(this.deps.automationsDir, row.file);
  }

  private writeFileAtomic(path: string, text: string): void {
    mkdirShared(this.deps.automationsDir, this.deps.folderDir);
    const tmp = join(this.deps.automationsDir, `.${Date.now()}-${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(tmp, text);
    shareInSpace(tmp);
    renameSync(tmp, path);
  }

  // Reading

  list(): AutomationView[] {
    return this.store.all().map((r) => this.view(r));
  }

  get(id: string): AutomationView {
    const row = this.store.get(id);
    if (!row)
      throw new ApiError(
        "not_found",
        "That automation doesn't exist in this space. List automations to see them.",
      );
    return this.view(row);
  }

  definitionOf(id: string): ParsedDefinition | undefined {
    return this.defs.get(id)?.parsed;
  }

  /** The program a run executes, so `state` can default to `shared:<program>` for it. */
  programOfRun(runId: string): string | undefined {
    const run = this.store.run(runId);
    const def = run ? this.defs.get(run.automation_id)?.parsed.definition : undefined;
    return def?.action.type === "program" ? def.action.program : undefined;
  }

  private view(row: AutomationRow): AutomationView {
    const parsed = this.defs.get(row.id)?.parsed;
    const def = parsed?.definition;
    const gate = parsed ? this.gate(row, parsed, false) : undefined;
    const last = this.store.lastRun(row.id);
    const consent = this.store.consentOf(row);
    return {
      id: row.id,
      file: row.file,
      name: def?.name ?? row.file.replace(/\.toml$/, ""),
      description: def?.description ?? null,
      enabled: row.enabled === 1,
      status: !row.valid ? "invalid" : (gate?.status ?? "active"),
      statusReason: !row.valid ? row.error : (gate?.reason ?? null),
      triggerSummary: parsed?.triggerSummary ?? "Not running: the file has an error",
      triggerKind: parsed?.triggerKind ?? null,
      actionType: def?.action.type ?? null,
      runAs: def?.run.as ?? "space",
      ...(parsed && def?.run.as !== "space" ? { consentRevision: parsed.consentHash } : {}),
      consented:
        def && def.run.as !== "space"
          ? consent !== null &&
            consent.member === this.runsAsPerson(def) &&
            consent.definitionHash === parsed?.consentHash
          : null,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: last?.status ?? null,
      webhookPath: parsed?.triggerKind === "webhook" ? this.webhookPath(row.id) : null,
      hasWebhookSecret: row.webhook_secret_hash !== null,
      definition: def ?? null,
      createdVia: row.created_via ?? null,
    };
  }

  webhookPath(id: string): string {
    return `/hooks/${this.deps.spaceId}/${id}`;
  }

  /** Why an automation can't run right now, or null. `manual` runs ignore the enabled flag. */
  private gate(
    row: AutomationRow,
    parsed: ParsedDefinition,
    manual: boolean,
  ): { status: AutomationView["status"]; reason: string } | undefined {
    if (!row.valid) return { status: "invalid", reason: row.error ?? "The file has an error." };
    if (row.enabled !== 1 && !manual) return { status: "disabled", reason: "It is switched off." };
    if (this.deps.isPaused?.())
      return { status: "paused", reason: "The space is archived or paused, so its automations are paused." };
    const as = parsed.definition.run.as;
    if (as === "space") return undefined;
    const member = this.deps.members.resolveShortId(as);
    if (!member)
      return {
        status: "paused",
        reason: `No member has the short id "${as}", so it can't run as them. Edit run.as in the file.`,
      };
    const name = this.deps.members.displayName(member);
    if (!this.deps.members.isMember(member)) {
      return {
        status: "paused",
        reason: `${name} is no longer in this space. Change run.as to "space" or another member.`,
      };
    }
    const consent = this.store.consentOf(row);
    if (!consent)
      return { status: "needs_consent", reason: `Waiting for ${name} to approve running as them.` };
    if (consent.definitionHash !== parsed.consentHash || consent.member !== member) {
      return {
        status: "needs_consent",
        reason: `It changed since ${name} approved it. They need to approve it again.`,
      };
    }
    return undefined;
  }

  // Changing the files (automations.create, update, delete, enable)

  /** Runs `fn` with file changes attributed to `actor` in the audit log. */
  private as<T>(actor: AuditRecordInput["actor"] | undefined, fn: () => T): T {
    const before = this.actor;
    this.actor = actor ?? SYSTEM_ACTOR;
    try {
      return fn();
    } finally {
      this.actor = before;
    }
  }

  /** The person behind the current change: a signed-in person, or whoever's job, run, key or app it is. */
  private actorPerson(): string | undefined {
    const a = this.actor as { type: string; id: string; person?: string };
    return a.type === "person" ? a.id : a.person;
  }

  /** Creating or changing an automation in the app so it runs as yourself is your consent to it. */
  private consentIfOwn(id: string): void {
    const person = this.consentingPerson();
    const parsed = this.defs.get(id)?.parsed;
    if (!person || !parsed || this.runsAsPerson(parsed.definition) !== person) return;
    const row = this.store.get(id);
    const held = row ? this.store.consentOf(row) : null;
    if (held?.member === person && held.definitionHash === parsed.consentHash) return;
    this.store.setConsent(id, { member: person, definitionHash: parsed.consentHash });
    this.consentChanged(id, "approved", person);
    this.deps.audit.record({
      actor: this.actor,
      action: "automation.changed",
      outcome: "success",
      target: { type: "automation", id, name: parsed.definition.name, space: this.deps.spaceId },
      context: { space: this.deps.spaceId, automation: id },
      details: { change: "consent_granted", by: "own_change" },
    });
  }

  /** Tells open lists to read again and the requests module to close what jobs left for this automation. */
  private consentChanged(
    id: string,
    outcome: "approved" | "declined" | "superseded",
    personId?: string,
  ): void {
    this.deps.hub.publish(`space:${this.deps.spaceId}:automations`, {
      type: "automation.changed",
      automationId: id,
    });
    this.deps.consentDecided?.(id, outcome, personId);
  }

  /** Who must consent for the automation as it stands, when it runs as a member who hasn't yet. */
  pendingConsent(id: string): { personId: string; name: string } | undefined {
    const row = this.store.get(id);
    const parsed = row ? this.defs.get(row.id)?.parsed : undefined;
    if (!row || !parsed) return undefined;
    const member = this.runsAsPerson(parsed.definition);
    if (!member) return undefined;
    const held = this.store.consentOf(row);
    if (held && held.member === member && held.definitionHash === parsed.consentHash) return undefined;
    return { personId: member, name: this.deps.members.displayName(member) };
  }

  /**
   * The person who can consent through the current change: only someone signed in to the app. A key or an
   * agent acting for them can't agree to their login being used (automations.md §4).
   */
  private consentingPerson(): string | undefined {
    return this.actor.type === "person" ? this.actor.id : undefined;
  }

  private runsAsPerson(def: AutomationDefinition): string | undefined {
    return def.run.as === "space" ? undefined : this.deps.members.resolveShortId(def.run.as);
  }

  create(
    file: string,
    definition: unknown,
    actor?: AuditRecordInput["actor"],
  ): { view: AutomationView; webhookSecret: string | null } {
    return this.as(actor, () => this.createFile(file, definition));
  }

  private createFile(
    file: string,
    definition: unknown,
  ): { view: AutomationView; webhookSecret: string | null } {
    const path = join(this.deps.automationsDir, `${file}.toml`);
    if (existsSync(path)) {
      throw new ApiError(
        "conflict",
        `There is already an automation file called ${file}.toml. Pick another name, or update that one.`,
      );
    }
    const def = this.validate(this.withRunAs(definition));
    this.writeFileAtomic(path, serializeDefinition(def));
    this.sync();
    const row = this.store.byFile(`${file}.toml`) as AutomationRow;
    this.consentIfOwn(row.id);
    // A sender that checks its own way usually has its own key, pasted in with setWebhookSecret.
    const secret = def.trigger?.webhook && !def.trigger.verify ? this.rotateSecret(row.id).secret : null;
    return { view: this.get(row.id), webhookSecret: secret };
  }

  update(id: string, changes: Record<string, unknown>, actor?: AuditRecordInput["actor"]): AutomationView {
    return this.as(actor, () => this.updateFile(id, changes));
  }

  private updateFile(id: string, changes: Record<string, unknown>): AutomationView {
    const path = this.fileOf(id);
    const existing = parseDefinition(readFileSync(path, "utf8"), this.deps.defaultTimeZone());
    if (!existing.ok) {
      throw new ApiError(
        "conflict",
        `This automation's file has an error (${existing.error}). Fix the file first, or delete it and create it again.`,
      );
    }
    const merged = mergeChanges(existing.value.definition, changes);
    const def = this.validate(merged);
    this.writeFileAtomic(path, serializeDefinition(def));
    this.sync();
    this.consentIfOwn(id);
    return this.get(id);
  }

  delete(id: string, actor?: AuditRecordInput["actor"]): void {
    this.as(actor, () => this.deleteFile(id));
    this.consentChanged(id, "superseded");
  }

  private deleteFile(id: string): void {
    const path = this.fileOf(id);
    try {
      unlinkSync(path);
    } catch {
      // Already gone: the sync below removes the row either way.
    }
    this.sync();
  }

  setEnabled(id: string, enabled: boolean, actor?: AuditRecordInput["actor"]): AutomationView {
    return this.as(actor, () => this.setEnabledFile(id, enabled));
  }

  private setEnabledFile(id: string, enabled: boolean): AutomationView {
    const path = this.fileOf(id);
    this.writeFileAtomic(path, setEnabledInText(readFileSync(path, "utf8"), enabled));
    this.sync();
    return this.get(id);
  }

  /**
   * A new automation that doesn't say who it runs as runs as the person creating it, or as the person whose
   * job's agent creates it, with their agent logins (automations.md §4). With no person behind the call (a
   * space-run job), it runs as the space.
   */
  private withRunAs(input: unknown): unknown {
    if (!input || typeof input !== "object") return input;
    const def = input as { run?: { as?: unknown } };
    if (def.run?.as !== undefined) return input;
    const person = this.actorPerson();
    const short = person ? this.deps.members.shortIdOf(person) : undefined;
    return { ...def, run: { ...def.run, as: short ?? "space" } };
  }

  private validate(input: unknown): AutomationDefinition {
    const parsed = automationDefinition.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ApiError(
        "invalid_input",
        `The automation isn't valid: ${issue ? `${issue.path.join(".") || "definition"}: ${issue.message}` : "check it against the schema"}.`,
      );
    }
    const result = checked(parsed.data, "", this.deps.defaultTimeZone());
    if (!result.ok) throw new ApiError("invalid_input", `The automation isn't valid: ${result.error}`);
    return parsed.data;
  }

  // Consent (automations.md §4)

  consent(id: string, personId: string, grant: boolean, revision?: string): AutomationView {
    const row = this.store.get(id);
    const parsed = row ? this.defs.get(row.id)?.parsed : undefined;
    if (!row || !parsed)
      throw new ApiError("not_found", "That automation doesn't exist, or its file has an error.");
    const as = parsed.definition.run.as;
    const member = as === "space" ? undefined : this.deps.members.resolveShortId(as);
    if (!member || member !== personId) {
      throw new ApiError(
        "forbidden",
        "Only the member an automation runs as can approve or withdraw its consent.",
      );
    }
    if (revision !== undefined && revision !== parsed.consentHash) {
      throw new ApiError(
        "conflict",
        "This automation changed. Review the new schedule and action before deciding.",
      );
    }
    if (grant) {
      this.store.setConsent(row.id, { member, definitionHash: parsed.consentHash });
      this.consentChanged(row.id, "approved", member);
    } else {
      this.store.setConsent(row.id, null);
      this.consentChanged(row.id, "declined", member);
      this.told.delete(`${row.id}:paused`);
      this.notifyAdmins(
        row.id,
        `"${parsed.definition.name}" is paused`,
        `${this.deps.members.displayName(member)} withdrew consent to run it as them. Change run.as or ask them to approve it again.`,
        "automation.blocked",
      );
    }
    return this.get(id);
  }

  // Webhooks (automations.md §3, reaching.md §6)

  rotateSecret(id: string): { secret: string; path: string } {
    const row = this.store.get(id);
    const parsed = row ? this.defs.get(row.id)?.parsed : undefined;
    if (!row || !parsed)
      throw new ApiError("not_found", "That automation doesn't exist, or its file has an error.");
    if (parsed.triggerKind !== "webhook") {
      throw new ApiError(
        "conflict",
        "This automation isn't triggered by a webhook. Set trigger.webhook = true in its file first.",
      );
    }
    const secret = `tp_hook_${randomBytes(24).toString("base64url")}`;
    this.storeSecret(row.id, secret);
    return { secret, path: this.webhookPath(row.id) };
  }

  /** Stores a secret the sender made, for checking its calls (`automations.setWebhookSecret`). */
  setWebhookSecret(id: string, secret: string): { path: string } {
    const row = this.store.get(id);
    if (!row || !this.isWebhookAutomation(id))
      throw new ApiError(
        "conflict",
        "This automation isn't triggered by a webhook, or its file has an error. Set trigger.webhook = true in its file first.",
      );
    if (secret.trim() !== secret || secret.length === 0)
      throw new ApiError("invalid_input", "The secret has spaces at its start or end. Paste it exactly.");
    this.storeSecret(row.id, secret);
    return { path: this.webhookPath(row.id) };
  }

  private storeSecret(id: string, secret: string): void {
    const sealed = seal(secret, keyOf(this.deps.secretKey), webhookAad(this.deps.spaceId, id));
    this.store.setWebhookSecret(id, { hash: sha256Hex(secret), ...sealed });
  }

  /** What is bound into the encrypted secret: another automation's or space's row won't open it. */
  private webhookAad(id: string): string {
    return webhookAad(this.deps.spaceId, id);
  }

  /**
   * Whether a request carries the automation's secret: either as a bearer token, or as an HMAC-SHA256 of the
   * body in `X-TurnPanel-Signature` (or GitHub's `X-Hub-Signature-256`), keyed with the secret itself. The
   * server keeps the secret encrypted for that, and its SHA-256 for comparing bearer tokens.
   */
  verifyWebhook(id: string, headers: Headers, body: Uint8Array): boolean {
    const row = this.store.get(id);
    const stored = row?.webhook_secret_hash;
    if (!row || !stored) return false;
    const verify = this.defs.get(id)?.parsed.definition.trigger?.verify;
    if (verify) return this.verifySender(row, verify, headers, body);
    const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "")?.[1];
    if (bearer) return safeEqual(sha256Hex(bearer), stored);
    const sig = headers.get("x-turnpanel-signature") ?? headers.get("x-hub-signature-256");
    const given = /^sha256=([0-9a-f]{64})$/i.exec(sig ?? "")?.[1];
    const secret = given ? this.openSecret(row) : undefined;
    if (!given || secret === undefined) return false;
    const expected = createHmac("sha256", secret).update(body).digest("hex");
    return safeEqual(given.toLowerCase(), expected);
  }

  /**
   * The sender's own way (`[trigger.verify]`): the named header, after its prefix (any case), holds the secret
   * itself (`token`) or an HMAC of the raw body keyed with it (`hmac`, hex compared ignoring case, base64
   * exactly). Only this way is accepted then: the TurnPanel headers are for senders that have no way of their own.
   */
  private verifySender(
    row: AutomationRow,
    verify: NonNullable<NonNullable<AutomationDefinition["trigger"]>["verify"]>,
    headers: Headers,
    body: Uint8Array,
  ): boolean {
    const received = headers.get(verify.header)?.trim();
    // Trimmed, so a prefix written with or without its space ("Bearer", "Bearer ") matches the same header.
    const prefix = (verify.prefix ?? "").trim();
    if (!received || received.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return false;
    const value = received.slice(prefix.length).trim();
    if (!value) return false;
    if (verify.kind === "token") return safeEqual(sha256Hex(value), row.webhook_secret_hash as string);
    const secret = this.openSecret(row);
    if (secret === undefined) return false;
    const encoding = verify.encoding ?? "hex";
    const expected = createHmac(verify.algorithm ?? "sha256", secret)
      .update(body)
      .digest(encoding);
    return encoding === "hex" ? safeEqual(value.toLowerCase(), expected) : safeEqual(value, expected);
  }

  private openSecret(row: AutomationRow): string | undefined {
    if (!row.webhook_secret_ciphertext || !row.webhook_secret_nonce) return undefined;
    try {
      return open(
        Buffer.from(row.webhook_secret_ciphertext),
        Buffer.from(row.webhook_secret_nonce),
        keyOf(this.deps.secretKey),
        this.webhookAad(row.id),
      );
    } catch {
      return undefined;
    }
  }

  /**
   * A webhook call that passed its check. A delivery already accepted is answered as a duplicate and doesn't run
   * again, since senders retry when an answer is slow or lost: one with the same delivery id within a day (the
   * header `trigger.dedupe_header` names, else `Idempotency-Key`), or with `dedupe_body`, the same body within ten
   * minutes. Calls without either always run. Otherwise it asks for a run, grouped by `trigger.group_by`.
   */
  receiveWebhook(
    id: string,
    call: {
      body: Uint8Array;
      contentType: string;
      headers: Headers;
      actor?: AuditRecordInput["actor"];
    },
  ): Promise<WebhookResult> {
    const at = this.clock().getTime();
    const trigger = this.defs.get(id)?.parsed.definition.trigger;
    const delivery = deliveryOf(trigger, call.headers, call.body);
    const seen = delivery ? this.store.delivery(id, delivery.key, new Date(at).toISOString()) : undefined;
    if (seen) return Promise.resolve({ duplicate: true, runId: seen.runId });
    const groupKey = groupKeyOf(call.body, call.contentType, trigger?.group_by);
    // requestRun decides synchronously, so a retry arriving meanwhile already sees this delivery.
    const result = this.requestRun(id, {
      trigger: "webhook",
      payload: { bytes: call.body, contentType: call.contentType },
      ...(call.actor ? { actor: call.actor } : {}),
      ...(groupKey ? { groupKey } : {}),
    });
    return result.then((r) => {
      // A call that didn't run can be sent again; so can one whose run doesn't succeed (finish forgets it).
      if (delivery && r.status !== "skipped") {
        this.store.rememberDelivery(id, {
          key: delivery.key,
          runId: r.runId,
          at: new Date(at).toISOString(),
          expiresAt: new Date(at + delivery.ms).toISOString(),
          keep: DELIVERIES_KEPT,
        });
      }
      return r;
    });
  }

  isWebhookAutomation(id: string): boolean {
    return this.defs.get(id)?.parsed.triggerKind === "webhook";
  }

  // Events (automations.md §3)

  /** A space event happened. Called by the files watcher for `file.created` and by apps for `app.event`. */
  emit(event: SpaceEvent, opts: { exceptAutomation?: string } = {}): void {
    try {
      this.deps.observeEvent?.(event);
    } catch (e) {
      this.deps.log?.(`A listener to this space's events failed: ${(e as Error).message}`);
    }
    const key = event.type === "app.event" ? `app.event:${event.name ?? ""}` : event.type;
    for (const row of this.store.all()) {
      const t = this.defs.get(row.id)?.parsed.definition.trigger;
      if (!t?.on?.includes(key) || !row.valid || row.enabled !== 1 || row.id === opts.exceptAutomation)
        continue;
      if (event.type === "file.created" && t.path) {
        const want = t.path.replace(/^\/+/, "");
        if (!(event.path ?? "").replace(/^\/+/, "").startsWith(want)) continue;
      }
      if (event.type === "app.event" && t.app && t.app !== event.app) continue;
      const bytes = new TextEncoder().encode(JSON.stringify({ event: key, ...event }));
      void this.requestRun(row.id, {
        trigger: "event",
        payload: { bytes, contentType: "application/json" },
      }).catch(() => {});
    }
  }

  private onJobEvent(event: unknown): void {
    const e = event as {
      type?: string;
      job?: { id: string; status: string; title?: string; harness?: string };
    };
    if (e.type !== "job.updated" || !e.job) return;
    const { id, status } = e.job;
    const before = this.lastJobStatus.get(id);
    this.lastJobStatus.set(id, status);
    if (status === "waiting" && before !== "waiting") this.onJobWaiting(id);
    const finished = status === "idle" || status === "failed" || status === "interrupted";
    if (finished && (before === "running" || before === "waiting" || before === "starting")) {
      // An automation's own jobs don't trigger itself: that would loop.
      this.emit(
        { type: "job.finished", data: { jobId: id, title: e.job.title, harness: e.job.harness, status } },
        { exceptAutomation: this.createdByOf(id) },
      );
    }
  }

  private createdByOf(jobId: string): string | undefined {
    const row = this.deps.db.get<{ created_by: string }>("select created_by from jobs where id = ?", [jobId]);
    if (!row) return undefined;
    try {
      const by = JSON.parse(row.created_by) as { type: string; id: string };
      return by.type === "automation" ? by.id : undefined;
    } catch {
      return undefined;
    }
  }

  private onJobWaiting(jobId: string): void {
    const automationId = this.createdByOf(jobId);
    const def = automationId ? this.defs.get(automationId)?.parsed.definition : undefined;
    if (!automationId || !def?.notify.on.includes("approval")) return;
    const to =
      def.run.as === "space"
        ? this.deps.members.admins()
        : [this.deps.members.resolveShortId(def.run.as)].filter((x): x is string => !!x);
    const after =
      def.run.on_approval === "reject_after"
        ? ` It will be rejected after ${def.run.reject_after_minutes} minutes.`
        : "";
    this.notify(
      to,
      automationId,
      "automation.needs_approval",
      `"${def.name}" needs an answer`,
      `A job started by this automation is waiting for an approval.${after}`,
    );
  }

  // Approvals in automation jobs (jobs.md §4)

  approvalTimeoutMs(job: Job): number | undefined {
    if (job.createdBy.type !== "automation") return undefined;
    const def = this.defs.get(job.createdBy.id)?.parsed.definition;
    if (def?.run.on_approval !== "reject_after") return undefined;
    return (def.run.reject_after_minutes ?? 0) * 60_000 || undefined;
  }

  // Scheduling (automations.md §5)

  /** Starts whatever is due. A run missed while the node was down runs once or is skipped, per its policy. */
  tick(): void {
    if (this.deps.isPaused?.()) return;
    this.admitWaiting();
    const nowMs = this.clock().getTime();
    for (const row of this.store.all()) {
      if (!row.valid || row.enabled !== 1 || !row.next_run_at) continue;
      const parsed = this.defs.get(row.id)?.parsed;
      if (!parsed?.schedule) continue;
      const due = Date.parse(row.next_run_at);
      if (due > nowMs) continue;
      // Move the next time on first, so a slow start can't run the same time twice. Any number of
      // missed times collapse into one.
      this.store.setNextRun(row.id, iso(nextRun(parsed.schedule, nowMs)));
      const missed = nowMs - due > MISSED_GRACE_MS;
      if (missed && parsed.definition.run.missed === "skip") {
        this.recordSkipped(
          row,
          "schedule",
          row.next_run_at,
          "The node was off at the scheduled time, and this automation skips missed runs.",
        );
        continue;
      }
      void this.requestRun(row.id, { trigger: "schedule", scheduledFor: row.next_run_at }).catch(() => {});
    }
  }

  private recordSkipped(
    row: AutomationRow,
    trigger: RunTrigger,
    scheduledFor: string | null,
    reason: string,
  ): RunResult {
    const runId = newId("run");
    const at = this.now();
    this.store.insertRun({
      id: runId,
      automationId: row.id,
      startedAt: at,
      endedAt: at,
      status: "skipped",
      trigger,
      scheduledFor,
      reason,
      attempt: 1,
    });
    return { runId, status: "skipped", reason };
  }

  /** Asks for a run now, under the automation's overlap, consent and concurrency rules. */
  async requestRun(id: string, req: RunRequest): Promise<RunResult> {
    const row = this.store.get(id);
    if (!row)
      throw new ApiError(
        "not_found",
        "That automation doesn't exist in this space. List automations to see them.",
      );
    const parsed = this.defs.get(id)?.parsed;
    if (!parsed)
      return this.recordSkipped(
        row,
        req.trigger,
        req.scheduledFor ?? null,
        `It has an error and doesn't run: ${row.error ?? "see its file"}.`,
      );
    const blocked = this.gate(row, parsed, req.trigger === "manual");
    if (blocked) {
      this.tellOnce(row, parsed, blocked);
      return this.recordSkipped(row, req.trigger, req.scheduledFor ?? null, blocked.reason);
    }
    const def = parsed.definition;
    const busy = this.store.activeRuns(id);
    if (busy.length && req.attempt === undefined) {
      if (def.run.overlap === "skip") {
        return this.recordSkipped(
          row,
          req.trigger,
          req.scheduledFor ?? null,
          "The previous run is still going, and this automation skips overlapping runs.",
        );
      }
      if (def.run.overlap === "queue" && busy.some((r) => r.status === "queued")) {
        return this.recordSkipped(
          row,
          req.trigger,
          req.scheduledFor ?? null,
          "A run is already waiting behind the one that is going.",
        );
      }
    }
    const runId = newId("run");
    const behindOwn = def.run.overlap === "queue" && busy.length > 0 && req.attempt === undefined;
    // Calls about one thing go one at a time, so the second continues the job the first started.
    const behindGroup = req.groupKey !== undefined && this.groupInUse(id, req.groupKey);
    const starting = this.startupWaiting();
    if (starting) req = { ...req, startupNote: "Delayed: space was starting" };
    const queued = starting || this.active.size >= (this.deps.maxConcurrent ?? 2) || behindOwn || behindGroup;
    const reason = starting
      ? "Delayed: space was starting"
      : queued
        ? behindGroup
          ? "Waiting for the run before it about the same thing to end."
          : "Waiting for a free slot."
        : null;
    const now = this.now();
    this.store.insertRun({
      id: runId,
      automationId: id,
      startedAt: now,
      status: queued ? "queued" : "running",
      trigger: req.trigger,
      scheduledFor: req.scheduledFor ?? null,
      reason,
      attempt: req.attempt ?? 1,
    });
    if (req.groupKey !== undefined) this.runGroups.set(runId, { automationId: id, key: req.groupKey });
    const begin = () => this.begin(runId, row, parsed, req);
    if (queued) {
      this.waiting.push({
        runId,
        automationId: id,
        behindOwn,
        ...(req.groupKey !== undefined ? { group: req.groupKey } : {}),
        start: begin,
      });
    } else begin();
    return { runId, status: queued ? "queued" : "running", reason };
  }

  private begin(runId: string, row: AutomationRow, parsed: ParsedDefinition, req: RunRequest): void {
    const def = parsed.definition;
    const startedAt = this.now();
    this.store.updateRun(runId, { status: "running", startedAt, reason: req.startupNote ?? null });
    this.store.setLastRun(row.id, startedAt);
    this.audit(req.actor ?? SYSTEM_ACTOR, "automation.run_started", "success", row, def.name, runId, {
      trigger: req.trigger,
      action: def.action.type,
      runAs: def.run.as,
      attempt: req.attempt ?? 1,
    });
    const work = (async () => {
      let payload: RunPayload | undefined;
      let handle: RunHandle | undefined;
      let outcome: RunOutcome;
      try {
        if (req.payload) payload = this.writePayload(runId, req.payload);
        const runAs = this.runAsOf(def);
        handle = this.deps.executor.start({
          runId,
          automationId: row.id,
          name: def.name,
          def,
          trigger: req.trigger,
          scheduledFor: req.scheduledFor ?? null,
          payload,
          runAs,
          attempt: req.attempt ?? 1,
          ...(req.groupKey ? { group: this.groupOf(row.id, req.groupKey) } : {}),
        });
        this.active.set(runId, { runId, automationId: row.id, handle });
        outcome = await handle.done;
      } catch (err) {
        outcome = {
          status: "failed",
          reason: err instanceof Error ? err.message : String(err),
          notExecuted: handle === undefined,
          startupFailure: isStartupFailure(err),
        };
      }
      this.finish(runId, row, parsed, req, outcome);
    })();
    this.inflight.add(work);
    void work.finally(() => this.inflight.delete(work));
  }

  /** Whether a run of this group is waiting or going (`only: "going"` counts the ones going). */
  private groupInUse(automationId: string, key: string, only?: "going"): boolean {
    for (const [runId, g] of this.runGroups) {
      if (g.automationId !== automationId || g.key !== key) continue;
      if (only !== "going" || this.active.has(runId)) return true;
    }
    return false;
  }

  /** Where a grouped webhook call goes: its group's job while the group is in use, and remembering the job. */
  private groupOf(
    automationId: string,
    key: string,
  ): NonNullable<Parameters<RunExecutor["start"]>[0]["group"]> {
    const since = new Date(this.clock().getTime() - GROUP_QUIET_MS).toISOString();
    return {
      jobId: this.store.groupJob(automationId, key, since),
      remember: (jobId) =>
        this.store.setGroupJob(automationId, { key, jobId, at: this.now(), keep: GROUPS_KEPT }),
    };
  }

  private runAsOf(def: AutomationDefinition): RunAs {
    if (def.run.as === "space") return { kind: "space" };
    const personId = this.deps.members.resolveShortId(def.run.as);
    if (!personId) throw new Error(`No member has the short id "${def.run.as}".`);
    return { kind: "member", personId, linuxUser: this.deps.members.linuxUser(personId) };
  }

  private writePayload(runId: string, payload: { bytes: Uint8Array; contentType: string }): RunPayload {
    const dir = join(this.deps.folderDir, ".runs", runId);
    mkdirShared(dir, this.deps.folderDir);
    const hostPath = join(dir, "payload");
    writeFileSync(hostPath, payload.bytes);
    shareInSpace(hostPath);
    return {
      hostPath,
      guestPath: `${this.deps.guestFolder}/.runs/${runId}/payload`,
      contentType: payload.contentType,
    };
  }

  private finish(
    runId: string,
    row: AutomationRow,
    parsed: ParsedDefinition,
    req: RunRequest,
    outcome: RunOutcome,
  ): void {
    const def = parsed.definition;
    this.active.delete(runId);
    // Only pre-execution infrastructure failures are safe to retry, once, within this boot's cap.
    if (
      outcome.status === "failed" &&
      outcome.notExecuted === true &&
      !req.startupRetried &&
      this.inStartupWindow() &&
      outcome.exitCode === undefined &&
      outcome.startupFailure === true
    ) {
      const retry = { ...req, startupRetried: true, startupNote: "Retried after startup" };
      this.store.updateRun(runId, {
        status: "queued",
        reason: "Retried after startup: waiting for space readiness",
      });
      this.waiting.push({
        runId,
        notBefore: this.clock().getTime() + TICK_MS,
        automationId: row.id,
        behindOwn: true,
        ...(req.groupKey !== undefined ? { group: req.groupKey } : {}),
        start: () => this.begin(runId, row, parsed, retry),
      });
      this.admitWaiting();
      return;
    }
    this.runGroups.delete(runId);
    // The sender can deliver a call again whose run didn't succeed, and have it run.
    if (outcome.status !== "succeeded" && req.trigger === "webhook") this.store.forgetDeliveries([runId]);
    const endedAt = this.now();
    this.store.updateRun(runId, {
      status: outcome.status,
      endedAt,
      reason: [req.startupNote, outcome.reason].filter(Boolean).join(". ") || null,
      exitCode: outcome.exitCode ?? null,
    });
    this.store.setLastRun(row.id, endedAt);
    rmSync(join(this.deps.folderDir, ".runs", runId), { recursive: true, force: true });
    const ok = outcome.status === "succeeded";
    this.audit(
      req.actor ?? SYSTEM_ACTOR,
      "automation.run_finished",
      ok ? "success" : "failure",
      row,
      def.name,
      runId,
      {
        status: outcome.status,
        exitCode: outcome.exitCode ?? null,
        jobId: this.store.run(runId)?.job_id ?? null,
        attempt: req.attempt ?? 1,
      },
      outcome.reason,
    );

    const failed =
      outcome.status === "failed" || outcome.status === "timed_out" || outcome.status === "interrupted";
    const attempt = req.attempt ?? 1;
    if (failed && def.action.type === "program" && attempt <= def.run.retries) {
      // Backoff: 30 seconds, then 2 minutes, then 8, and so on (automations.md §5).
      const delay = 30_000 * 4 ** (attempt - 1);
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        void this.requestRun(row.id, { ...req, attempt: attempt + 1 }).catch(() => {});
      }, delay);
      timer.unref?.();
      this.retryTimers.add(timer);
    } else if (failed && def.notify.on.includes("failure")) {
      this.notifyRecipients(
        row.id,
        def,
        "automation.failed",
        `"${def.name}" failed`,
        outcome.reason ?? "The run didn't finish.",
      );
    } else if (ok && def.notify.on.includes("success")) {
      this.notifyRecipients(
        row.id,
        def,
        "automation.finished",
        `"${def.name}" finished`,
        "The run finished.",
      );
    }
    this.admitWaiting();
  }

  private inStartupWindow(): boolean {
    const boot = this.deps.startup?.();
    return boot !== undefined && this.clock().getTime() - boot.startedAt < MAX_STARTUP_GRACE_SECONDS * 1000;
  }

  private startupWaiting(): boolean {
    const boot = this.deps.startup?.();
    if (!boot) return false;
    const elapsed = this.clock().getTime() - boot.startedAt;
    const minimum =
      Math.min(
        MAX_STARTUP_GRACE_SECONDS,
        Math.max(0, this.deps.startupGraceSeconds?.() ?? DEFAULT_STARTUP_GRACE_SECONDS),
      ) * 1000;
    return elapsed < MAX_STARTUP_GRACE_SECONDS * 1000 && (elapsed < minimum || !boot.ready);
  }

  private admitWaiting(): void {
    if (this.deps.isPaused?.() || this.startupWaiting()) return;
    const limit = this.deps.maxConcurrent ?? 2;
    for (;;) {
      if (this.active.size >= limit) return;
      const at = this.waiting.findIndex(
        (w) =>
          (w.notBefore === undefined || w.notBefore <= this.clock().getTime()) &&
          (!w.behindOwn || ![...this.active.values()].some((a) => a.automationId === w.automationId)) &&
          (w.group === undefined || !this.groupInUse(w.automationId, w.group, "going")),
      );
      if (at < 0) return;
      const [next] = this.waiting.splice(at, 1);
      if (!next) return;
      const row = this.store.get(next.automationId);
      const parsed = this.defs.get(next.automationId)?.parsed;
      if (!row || !parsed) {
        this.store.updateRun(next.runId, {
          status: "skipped",
          endedAt: this.now(),
          reason: "The automation was removed or changed into an error while it waited.",
        });
        this.runGroups.delete(next.runId);
        this.store.forgetDeliveries([next.runId]);
        continue;
      }
      const blocked = this.gate(row, parsed, this.store.run(next.runId)?.trigger === "manual");
      if (blocked) {
        this.store.updateRun(next.runId, { status: "skipped", endedAt: this.now(), reason: blocked.reason });
        this.runGroups.delete(next.runId);
        this.store.forgetDeliveries([next.runId]);
        continue;
      }
      next.start();
    }
  }

  /** Stops a run that is going. */
  async stopRun(runId: string): Promise<void> {
    await this.active.get(runId)?.handle.stop();
  }

  // Runs

  runs(opts: { id?: string; includeOutput: boolean; cursor?: string; limit: number }): {
    items: AutomationRunView[];
    next: string | null;
  } {
    const page = this.store.runs({
      ...(opts.id ? { automationId: opts.id } : {}),
      ...(opts.cursor ? { cursor: opts.cursor } : {}),
      limit: opts.limit,
    });
    return { items: page.items.map((r) => this.runView(r, opts.includeOutput)), next: page.next };
  }

  private runView(r: RunRow, includeOutput: boolean): AutomationRunView {
    return {
      id: r.id,
      automationId: r.automation_id,
      trigger: (r.trigger as RunTrigger | null) ?? null,
      scheduledFor: r.scheduled_for,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      status: r.status,
      reason: r.reason,
      exitCode: r.exit_code,
      attempt: r.attempt,
      jobId: r.job_id,
      outputBlobId: r.output_blob_id,
      outputTail: includeOutput && r.output_blob_id ? this.tail(r.output_blob_id) : null,
    };
  }

  private tail(blobId: string, bytes = 8192): string | null {
    const path = join(this.deps.dataDir, "blobs", blobId);
    try {
      const size = statSync(path).size;
      const buf = readFileSync(path);
      return buf.subarray(Math.max(0, size - bytes)).toString("utf8");
    } catch {
      return null;
    }
  }

  // Helpers

  private audit(
    actor: AuditRecordInput["actor"],
    action: "automation.run_started" | "automation.run_finished",
    outcome: "success" | "failure",
    row: AutomationRow,
    name: string,
    runId: string,
    details: Record<string, unknown>,
    reason?: string,
  ): void {
    this.deps.audit.record({
      actor,
      action,
      outcome,
      ...(reason ? { reason } : {}),
      target: { type: "automation", id: row.id, name, space: this.deps.spaceId },
      context: { space: this.deps.spaceId, automation: row.id, run: runId },
      details,
    });
  }

  private tellOnce(
    row: AutomationRow,
    parsed: ParsedDefinition,
    blocked: { status: string; reason: string },
  ): void {
    if (blocked.status !== "paused" && blocked.status !== "needs_consent") return;
    const key = `${row.id}:${blocked.status}:${parsed.consentHash}`;
    if (this.told.has(key)) return;
    this.told.add(key);
    this.notifyAdmins(row.id, `"${parsed.definition.name}" didn't run`, blocked.reason, "automation.blocked");
  }

  private notifyRecipients(
    id: string,
    def: AutomationDefinition,
    kind: AutomationNotice["kind"],
    title: string,
    body: string,
  ): void {
    const to = new Set<string>();
    for (const target of def.notify.to) {
      if (target === "admins") for (const a of this.deps.members.admins()) to.add(a);
      else if (target === "run_as") {
        const m = def.run.as === "space" ? undefined : this.deps.members.resolveShortId(def.run.as);
        if (m) to.add(m);
        else for (const a of this.deps.members.admins()) to.add(a);
      } else {
        const m = this.deps.members.resolveShortId(target);
        if (m) to.add(m);
      }
    }
    this.notify([...to], id, kind, title, body);
  }

  private notifyAdmins(id: string, title: string, body: string, kind: AutomationNotice["kind"]): void {
    this.notify(this.deps.members.admins(), id, kind, title, body);
  }

  private notifyMember(
    id: string,
    member: string,
    _name: string,
    kind: AutomationNotice["kind"],
    title: string,
    body: string,
  ): void {
    this.notify([member], id, kind, title, body);
  }

  private notify(
    to: string[],
    automationId: string,
    kind: AutomationNotice["kind"],
    title: string,
    body: string,
  ): void {
    if (!to.length) return;
    this.deps.notify?.({ to, kind, title, body, automationId });
  }

  private now(): string {
    return this.clock().toISOString();
  }
}

function iso(ms: number | undefined): string | null {
  return ms === undefined ? null : new Date(ms).toISOString();
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * What a webhook call is remembered by, so a repeat of it doesn't run twice: its delivery id (the header
 * `dedupe_header` names, else `Idempotency-Key`), or with `dedupe_body` and no id, its body. Hashed, so neither a
 * long value nor a sender's text is stored. Undefined: the call isn't remembered, and every call runs.
 */
function deliveryOf(
  trigger: AutomationDefinition["trigger"],
  headers: Headers,
  body: Uint8Array,
): { key: string; ms: number } | undefined {
  const id = [trigger?.dedupe_header, "idempotency-key", "x-idempotency-key"]
    .map((name) => (name ? headers.get(name)?.trim() : undefined))
    .find((value) => value);
  if (id) return { key: `id:${sha256Hex(id)}`, ms: DELIVERY_ID_MS };
  if (trigger?.dedupe_body) {
    return { key: `body:${createHash("sha256").update(body).digest("hex")}`, ms: BODY_HASH_MS };
  }
  return undefined;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** `trigger` and `action` replace the old ones; `run` and `notify` merge key by key, and null removes a key. */
function mergeChanges(
  current: AutomationDefinition,
  changes: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(changes)) {
    if (key === "run" || key === "notify") {
      const base = { ...(out[key] as Record<string, unknown>) };
      for (const [k, v] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        if (v === null) delete base[k];
        else base[k] = v;
      }
      out[key] = base;
    } else if (value === null) {
      delete out[key];
    } else {
      out[key] = value;
    }
  }
  return out;
}
