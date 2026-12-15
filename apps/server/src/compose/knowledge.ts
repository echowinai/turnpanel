import { createHash } from "node:crypto";
import type { Job, JobEvent, Principal } from "@turnpanel/api";
import { fileTools, harnessSyncTools, skillTools, spaceTools } from "@turnpanel/api";
import { instructionsGuidance } from "../agent/guidance.js";
import type { Broker } from "../broker/broker.js";
import { directorBrief, tidyDirectorMemory } from "../director/memory.js";
import { openOnThisComputer } from "../files/open-local.js";
import { SpaceFiles } from "../files/space-files.js";
import { registerFileTools } from "../files/tools.js";
import { effectiveEvents } from "../jobs/event-store.js";
import { HarnessSync, type SyncTarget } from "../knowledge/harness-sync.js";
import { registerHarnessSyncTools } from "../knowledge/harness-sync-tools.js";
import { getPrompt, listPrompts, listResources, readResource } from "../knowledge/mcp-providers.js";
import { guestNativeFiles, hostNativeFiles } from "../knowledge/native-files.js";
import { SpaceKnowledge } from "../knowledge/space-knowledge.js";
import type { McpKnowledge } from "../mcp/mcp.js";
import type { BackgroundModel } from "../memory/curator.js";
import type { Embedder } from "../memory/embedder.js";
import { HashingEmbedder } from "../memory/embedder.js";
import { learningEvidence } from "../memory/learning-evidence.js";
import { applySkillCorrections, repairSkillLinks } from "../memory/skill-upkeep.js";
import { readMemorySettings, registerMemoryTools } from "../memory/tools.js";
import type { Models } from "../models/index.js";
import type { CallRequest, ToolRegistry } from "../registry/registry.js";
import type { GuestUsers } from "../runtime/guest-users.js";
import type { GuestAgentClient } from "../runtime/types.js";
import type { SpaceSecrets } from "../secrets/store.js";
import { registerSkillTools } from "../skills/tools.js";
import { readBackgroundAgent } from "../spaces/settings-tools.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import type { Layout } from "./layout.js";

export interface KnowledgeParts {
  knowledge: SpaceKnowledge;
  files: SpaceFiles;
  mcp: McpKnowledge;
  /** Closes one space's memory and skills when the space is deleted. */
  forget(spaceId: string): Promise<void>;
  /** Reads memory and skill folders and starts their watchers; call when a space opens. */
  open(spaceId: string): Promise<void>;
  /** Hands each finished turn's transcript to the space's curator. Returns the detach function. */
  attachCurator(): () => void;
  /** Syncs a job owner's harness skills and memory as each turn starts and ends, where the setting is on. */
  attachHarnessSync(): () => void;
  /** Import before adapters replace native folders with links and before building memory guidance. */
  syncBeforeLaunch(job: Job): Promise<string[]>;
}

/** Memory, skills and files (memory-and-skills.md, files.md): the stores, their tools, MCP resources, and the curator. */
export function composeKnowledge(o: {
  registry: ToolRegistry;
  hub: Hub;
  broker: Broker;
  layout: Layout;
  audit: { record(input: import("@turnpanel/api").AuditRecordInput): unknown };
  spaceSecrets: SpaceSecrets;
  models: Models;
  agentModel?(spaceId: string, agent: import("@turnpanel/api").spaceTools.BackgroundAgent): BackgroundModel;
  space(spaceId: string): { db: Database };
  transcript(spaceId: string, jobId: string): JobEvent[];
  learningTurn?(spaceId: string, jobId: string, seq: number): JobEvent[] | undefined;
  /** The Linux user of a person, for file calls inside a VM. */
  linuxUser(principal: Principal, spaceId: string): string;
  /** The Linux user a person's (or the space's) jobs run as. */
  personUser(personId: string): string;
  /** No VM (Computer, a local space): homes and working folders are on the host. */
  onHost(spaceId: string): boolean;
  /** A job, for harness sync at its turns; undefined when it is gone. */
  job(spaceId: string, jobId: string): Job | undefined;
  guest(spaceId: string): GuestAgentClient | undefined;
  /** Makes a person's Linux user in the VM before a call runs as it (shared with jobs and terminals). */
  guestUsers: GuestUsers;
  /** Computer's folders on the host: its /work, and TurnPanel's data folder that stays closed (files/space-files.ts). */
  computer?: { work(spaceId: string): string | undefined; closed(spaceId: string): string | undefined };
  appMayAccess?(principal: Principal, spaceId: string, path: string, mode: "read" | "write"): boolean;
  /** Why a destination space cannot accept a file transfer (archived or missing), or undefined when writable. */
  fileTransferTargetProblem?(
    spaceId: string,
  ): { code: "not_found" | "conflict"; message: string } | undefined;
  /** Whether a space lives on another cluster node rather than this node. */
  isRemoteSpace?(spaceId: string): boolean;
  /** Routed tool dispatch for cross-node file transfers. */
  route?(req: CallRequest): Promise<unknown>;
  director?: {
    owner(spaceId: string): string | undefined;
    active(personId: string): string | null | undefined;
    archivedDelegation(personId: string, jobId: string): boolean;
    isDirector(job: Job): boolean;
    request(job: Job): string;
  };
  learningDebounceMs?: number;
  onError(message: string, error: unknown): void;
}): KnowledgeParts {
  const secretValues = (spaceId: string) => () => {
    const store = o.spaceSecrets.secrets(spaceId);
    return store.list().flatMap((row) => {
      try {
        return [{ name: row.name, value: store.reveal(row.id) }];
      } catch {
        return [];
      }
    });
  };
  const setting = (spaceId: string, key: string): unknown => {
    const row = o
      .space(spaceId)
      .db.get<{ value: string }>("select value from space_settings where key = ?", [key]);
    return row ? JSON.parse(row.value) : undefined;
  };
  const hashing = new HashingEmbedder();
  const embedder = (): Embedder => (o.models.service.embeddingModel() ? o.models.embedder : hashing);

  const backgroundModel = (spaceId: string): BackgroundModel | undefined => {
    const agent = readBackgroundAgent(o.space(spaceId).db);
    if (agent !== undefined) return agent ? o.agentModel?.(spaceId, agent) : undefined;
    const model = setting(spaceId, "background_model");
    return typeof model === "string" && model ? o.models.backgroundModel(spaceId, () => model) : undefined;
  };

  const knowledge = new SpaceKnowledge({
    db: (id) => o.space(id).db,
    folder: o.layout.folder,
    secrets: secretValues,
    audit: o.audit,
    embedder,
    backgroundModel,
    curatorEnabled: (spaceId) => setting(spaceId, "curator_enabled") !== false,
  });

  const files = new SpaceFiles({
    folder: o.layout.folder,
    mounts: (spaceId) =>
      o
        .space(spaceId)
        .db.all<{ mount_name: string; host_path: string; mode: "ro" | "rw" }>(
          "select mount_name, host_path, mode from host_folders",
        )
        .map((r) => ({ mountName: r.mount_name, hostPath: r.host_path, readOnly: r.mode === "ro" })),
    guest: o.guest,
    linuxUser: o.linuxUser,
    users: o.guestUsers,
    ...(o.appMayAccess ? { appMayAccess: o.appMayAccess } : {}),
    secrets: secretValues,
    afterSpaceWrite: knowledge.afterSpaceWrite,
    ...(o.computer ? { hostWork: o.computer.work, hostClosed: o.computer.closed } : {}),
  });

  registerMemoryTools(o.registry, {
    memory: knowledge.memory,
    db: knowledge.db,
    jobWorkdir: (spaceId, jobId) => o.job(spaceId, jobId)?.workdir,
  });
  registerFileTools(o.registry, {
    files,
    mayWriteSpace: (principal, spaceId, path) =>
      o.broker.decide(principal, fileTools.filesWrite, spaceId, { path, encoding: "utf8", makeDirs: false }),
    ...(o.fileTransferTargetProblem ? { targetProblem: o.fileTransferTargetProblem } : {}),
    ...(o.isRemoteSpace ? { isRemoteSpace: o.isRemoteSpace } : {}),
    ...(o.route ? { route: o.route } : {}),
    openLocally: (path) => openOnThisComputer(path),
  });

  const harnessSync = new HarnessSync({
    db: (id) => o.space(id).db,
    memory: knowledge.memory,
    skills: knowledge.skills,
    secrets: secretValues,
    audit: o.audit,
  });
  /** One person's harness folders where their harnesses run: the VM through the guest agent, or the host. */
  const syncTarget = (spaceId: string, personId: string, workdirs: string[]): SyncTarget | undefined => {
    const user = o.personUser(personId);
    const home = o.layout.home(spaceId, user);
    // /space is TurnPanel's own: its AGENTS.md and skills are the space's already.
    const projects = [...new Set(workdirs)].filter((w) => w !== "/space" && !w.startsWith("/space/"));
    if (o.onHost(spaceId)) {
      return {
        files: hostNativeFiles(),
        home,
        workdirs: projects.map((w) => ({ path: o.layout.workdir(spaceId, w), shown: w })),
      };
    }
    const guest = o.guest(spaceId);
    if (!guest) return undefined;
    return {
      files: guestNativeFiles(guest, user, (fn) => o.guestUsers.as(spaceId, guest, user, fn)),
      home,
      workdirs: projects.map((w) => ({ path: w, shown: w })),
    };
  };
  const callerTarget = (principal: Principal, spaceId: string) => {
    if (!principal.personId) return undefined;
    const recent = o
      .space(spaceId)
      .db.all<{ workdir: string }>(
        "select workdir from jobs where owner_id = ? and workdir is not null group by workdir order by max(updated_at) desc limit 20",
        [principal.personId],
      )
      .map((r) => r.workdir);
    return syncTarget(spaceId, principal.personId, ["/work", ...recent]);
  };
  registerHarnessSyncTools(o.registry, { sync: harnessSync, target: callerTarget });
  registerSkillTools(o.registry, {
    skills: knowledge.skills,
    native: { sync: harnessSync, target: callerTarget },
    mayAddSkills: (principal, spaceId) =>
      o.broker.decide(principal, skillTools.skillsEdit, spaceId, { skill: "copy", path: "SKILL.md" }),
  });

  const opened = new Set<string>();
  const maintenanceRunning = new Set<string>();
  const maintenanceWake = new Set<string>();
  const lastLogCleanup = new Map<string, number>();
  const reviewInterval = 7 * 24 * 60 * 60_000;
  function brokenSkillReferences(spaceId: string): string {
    const store = knowledge.skills(spaceId);
    const findings: string[] = [];
    for (const skill of store.list()) {
      if (skill.readOnly) continue;
      const { instructions, files } = store.use(skill.name);
      const known = new Set(files);
      for (const match of instructions.matchAll(/\]\(<?(?:\.\/)?((?:references|scripts)\/[^\s)>#]+)>?\)/g)) {
        const path = match[1];
        if (path && !known.has(path)) findings.push(`Skill ${skill.name} has a missing reference: ${path}`);
      }
      if (findings.length >= 20) break;
    }
    return findings.slice(0, 20).join("\n");
  }
  const dayMs = 24 * 60 * 60_000;
  const debounce = o.learningDebounceMs ?? 10 * 60_000;
  const directorDelay = o.learningDebounceMs ?? 15 * 60_000;
  type MaintenanceRow = {
    runId: number;
    schedule?: string | null;
    job_id: string | null;
    seq: number;
    attempts: number;
    prompt?: string | null;
    reply?: string | null;
    changes?: string | null;
  };

  function evidenceFor(spaceId: string, row: MaintenanceRow): string[] {
    if (!row.job_id) return [];
    const turn = o.learningTurn?.(spaceId, row.job_id, row.seq);
    if (turn) return learningEvidence(turn);
    const events = effectiveEvents(o.transcript(spaceId, row.job_id)).filter((e) => e.seq <= row.seq);
    if (events.at(-1)?.seq !== row.seq) return [];
    const previous = events.findLastIndex((e) => e.kind === "turn.ended" && e.seq < row.seq);
    return learningEvidence(events.slice(previous + 1));
  }

  async function drainMaintenance(spaceId: string): Promise<void> {
    if (maintenanceRunning.has(spaceId)) {
      maintenanceWake.add(spaceId);
      return;
    }
    maintenanceRunning.add(spaceId);
    let worked = false;
    try {
      const { db } = o.space(spaceId);
      const now = Date.now();
      if (now - (lastLogCleanup.get(spaceId) ?? 0) >= 60 * 60_000) {
        db.run(
          "update memory_maintenance set prompt = null, reply = null where created_at < ? and (prompt is not null or reply is not null)",
          [now - 30 * 24 * 60 * 60_000],
        );
        lastLogCleanup.set(spaceId, now);
      }
      if (setting(spaceId, "curator_enabled") === false) return;
      const owner = o.director?.owner(spaceId);
      if (owner && o.director?.active(owner) !== spaceId) return;
      const model = !!backgroundModel(spaceId);
      if (!owner && !model) return;
      if (owner) {
        const enqueue = (schedule: string, seq: number) =>
          db.run(
            "insert or ignore into memory_maintenance (schedule, reason, seq, created_at, next_attempt_at) values (?, ?, ?, ?, ?)",
            [schedule, `director_${schedule}`, seq, now, now],
          );
        enqueue("daily", Math.floor(now / dayMs));
        enqueue("weekly", Math.floor(now / reviewInterval));
        // The index and job clocks survive a restart. One review per burst of edits.
        const change = db.get<{ at: string | null }>(
          "select max(updated_at) as at from memory_index where managed = 1",
        )?.at;
        if (change) {
          const last = db.get<{ updated_at: string; status: string }>(
            "select updated_at, status from jobs where archived_at is null and parent_job_id is null order by updated_at desc limit 1",
          );
          const edited = Date.parse(change);
          if (
            (!last || last.status === "idle") &&
            Math.max(edited, last ? Date.parse(last.updated_at) : 0) + directorDelay <= now
          )
            enqueue("idle", edited);
        }
      }
      const week = Math.floor(now / reviewInterval);
      if (model)
        db.run(
          "insert or ignore into memory_maintenance (job_id, seq, created_at, next_attempt_at) values (null, ?, ?, ?)",
          [week, now, now],
        );
      const row = db.get<MaintenanceRow>(
        "select rowid as runId, job_id, seq, attempts, prompt, reply, changes, schedule from memory_maintenance where status = 'pending' and next_attempt_at <= ? and ((schedule is null and ?) or (schedule is not null and ?)) order by next_attempt_at, rowid limit 1",
        [now, Number(model), Number(!!owner)],
      );
      if (!row) return;
      worked = true;
      const scope = row.job_id ? (o.job(spaceId, row.job_id)?.workdir ?? "") : "";
      const candidates =
        row.job_id && scope
          ? [
              row,
              ...db.all<MaintenanceRow>(
                `select m.rowid as runId, m.job_id, m.seq, m.attempts
         from memory_maintenance m join jobs j on j.id = m.job_id
         where m.status = 'pending' and m.next_attempt_at <= ? and m.rowid <> ? and j.workdir = ?
         order by m.next_attempt_at limit 7`,
                [now, row.runId, scope],
              ),
            ]
          : [row];
      const batch: MaintenanceRow[] = [];
      try {
        if (row.schedule && owner) {
          const archived: string[] = [];
          await tidyDirectorMemory(
            knowledge.memory(spaceId),
            row.schedule,
            now,
            (id) => o.director?.archivedDelegation(owner, id) ?? false,
            (name) => {
              archived.push(name);
              o.audit.record({
                actor: { type: "system", id: "curator" },
                action: "memory.forgotten",
                outcome: "success",
                target: { type: "memory", name, space: spaceId },
                context: { space: spaceId },
                details: { archived: true, via: "curator" },
              });
            },
          );
          db.run("update memory_maintenance set status = 'done', changes = ? where rowid = ?", [
            archived.length ? JSON.stringify({ archived }) : null,
            row.runId,
          ]);
          return;
        }
        const seen = new Set<string>();
        const sourceLines: string[] = [];
        let sourceChars = 0;
        for (const item of candidates) {
          const evidence = evidenceFor(spaceId, item);
          const size = evidence.reduce((sum, line) => sum + line.length + 120, 0);
          if (batch.length && (sourceLines.length + evidence.length > 8 || sourceChars + size > 5_000)) break;
          batch.push(item);
          for (const line of evidence) {
            const hash = createHash("sha256")
              .update((line.split("\n", 1)[0] ?? line).toLowerCase())
              .digest("hex");
            if (
              seen.has(hash) ||
              db.get(
                "select 1 from memory_learning_seen where scope = ? and evidence_hash = ? and reviewed_at >= ?",
                [scope, hash, now - dayMs],
              )
            )
              continue;
            seen.add(hash);
            const cited = `Job ${item.job_id}, event ${item.seq}: ${line}`;
            sourceChars += cited.length + 1;
            sourceLines.push(cited);
          }
        }
        const automatic = row.job_id
          ? applySkillCorrections(knowledge.skills(spaceId), sourceLines.join("\n"))
          : repairSkillLinks(knowledge.skills(spaceId));
        const prior = JSON.parse(row.changes ?? "{}") as { skillsPublished?: string[] };
        const published = [...new Set([...(prior.skillsPublished ?? []), ...automatic])];
        let changes = published.length ? JSON.stringify({ skillsPublished: published }) : null;
        if (changes)
          db.run("update memory_maintenance set changes = ? where rowid = ?", [changes, row.runId]);
        const text = row.job_id ? sourceLines.join("\n") : brokenSkillReferences(spaceId);
        let estimate: number | null = null;
        if (text) {
          const result = await knowledge.curator(spaceId).capture(text, {
            jobId: row.job_id,
            seq: row.seq,
            ...(scope ? { workdir: scope } : {}),
            onUsage: ({ inputTokens, outputTokens }) => {
              db.run(
                `update memory_maintenance
                 set input_tokens = case when ? is null then input_tokens else coalesce(input_tokens, 0) + ? end,
                     output_tokens = case when ? is null then output_tokens else coalesce(output_tokens, 0) + ? end
                 where rowid = ?`,
                [
                  inputTokens ?? null,
                  inputTokens ?? null,
                  outputTokens ?? null,
                  outputTokens ?? null,
                  row.runId,
                ],
              );
            },
            cachedReply: (prompt) =>
              row.prompt === prompt && row.reply && !row.reply.startsWith("[Reply withheld")
                ? row.reply
                : undefined,
            queued: true,
            log: (prompt, reply) => {
              if (reply === null) estimate = Math.ceil(prompt.length / 3) + 2200;
              db.run(
                "update memory_maintenance set prompt = ?, reply = ?, estimated_tokens = case when ? is null then estimated_tokens else coalesce(estimated_tokens, 0) + ? end where rowid = ?",
                [prompt, reply, reply === null ? estimate : null, estimate, row.runId],
              );
            },
          });
          changes = JSON.stringify({
            memories: result.saved,
            skillProposals: result.skillProposals ?? [],
            ...(result.skipped.length ? { skipped: result.skipped } : {}),
            ...(published.length ? { skillsPublished: published } : {}),
          });
        }
        db.transaction(() => {
          for (const hash of seen.keys())
            db.run(
              "insert into memory_learning_seen values (?, ?, ?) on conflict(scope,evidence_hash) do update set reviewed_at = excluded.reviewed_at",
              [scope, hash, now],
            );
          for (const item of batch)
            db.run(
              "update memory_maintenance set status = 'done', reason = ?, changes = ?, batch_run_id = ? where rowid = ?",
              [
                item.runId !== row.runId
                  ? "batched"
                  : row.job_id
                    ? estimate || row.reply
                      ? "learning"
                      : "no_signal"
                    : "scheduled",
                item.runId === row.runId ? changes : null,
                item.runId !== row.runId ? row.runId : null,
                item.runId,
              ],
            );
        });
      } catch (error) {
        const attempts = row.attempts + 1;
        db.run(
          "update memory_maintenance set status = ?, attempts = ?, next_attempt_at = ? where rowid = ?",
          [
            attempts >= 5 ? "failed" : "pending",
            attempts,
            Date.now() + 30_000 * 2 ** (attempts - 1),
            row.runId,
          ],
        );
        throw error;
      }
    } finally {
      maintenanceRunning.delete(spaceId);
      if (maintenanceWake.delete(spaceId) || (worked && opened.has(spaceId)))
        queueMicrotask(() => kickMaintenance(spaceId));
    }
  }
  function kickMaintenance(spaceId: string): void {
    void drainMaintenance(spaceId).catch((error) => o.onError("Space maintenance could not finish", error));
  }
  return {
    knowledge,
    files,
    mcp: {
      mayRead: (principal, spaceId) => o.broker.decide(principal, spaceTools.spacesGet, spaceId, {}).allowed,
      listResources: (id) => listResources(knowledge, id),
      readResource: (id, uri) => readResource(knowledge, id, uri),
      listPrompts: (id) => listPrompts(knowledge, id),
      getPrompt: (id, name) => getPrompt(knowledge, id, name),
    },
    async syncBeforeLaunch(job) {
      const director = o.director?.isDirector(job);
      const brief = async () =>
        director && readMemorySettings(o.space(job.spaceId).db).inject
          ? directorBrief(knowledge.memory(job.spaceId), o.director?.request(job) ?? "")
          : [];
      if (!harnessSync.enabled(job.spaceId)) return brief();
      const target = syncTarget(job.spaceId, job.ownerId, [job.workdir]);
      if (!target) return brief();
      if (director) {
        await harnessSync.run(job.spaceId, target, {
          trigger: "auto",
          actor: { type: "person", id: job.ownerId },
        });
        return brief();
      }
      const exportTo = harnessSyncTools.SYNC_HARNESSES.find((h) => h === job.harness);
      const request = effectiveEvents(o.transcript(job.spaceId, job.id)).findLast(
        (e) => e.kind === "message.user",
      );
      let text: string | undefined;
      await harnessSync.run(job.spaceId, target, {
        trigger: "auto",
        actor: { type: "person", id: job.ownerId },
        ...(exportTo ? { exportTo } : {}),
        exportQuery: request?.data.text.slice(0, 1500) ?? "",
        exportWorkdir: job.workdir,
        onExport: (memories) => {
          text = instructionsGuidance(
            "Relevant shared space memory. Search memory.search for more:",
            memories,
            8_000,
          );
        },
      });
      return text ? [text] : [];
    },
    async forget(spaceId) {
      opened.delete(spaceId);
      lastLogCleanup.delete(spaceId);
      await knowledge.forget(spaceId);
    },
    async open(spaceId) {
      if (opened.has(spaceId)) return;
      opened.add(spaceId);
      await knowledge.start(spaceId);
      kickMaintenance(spaceId);
    },
    attachCurator() {
      const timer = setInterval(() => {
        for (const spaceId of opened) kickMaintenance(spaceId);
      }, 30_000);
      timer.unref();
      const detach = o.hub.tap((topic, raw) => {
        if (!topic.startsWith("job:")) return;
        const event = raw as JobEvent;
        if (event?.kind !== "turn.ended" || event.data.outcome !== "done") return;
        const { spaceId, jobId, seq } = event;
        if (
          !o.job(spaceId, jobId) ||
          !backgroundModel(spaceId) ||
          setting(spaceId, "curator_enabled") === false
        )
          return;
        const db = o.space(spaceId).db;
        const isDirector = !!o.director?.owner(spaceId);
        const delay = isDirector ? directorDelay : debounce;
        const now = Date.now();
        if (isDirector)
          db.run(
            "update memory_maintenance set next_attempt_at = ? where job_id = ? and status = 'pending' and reason = 'candidate' and attempts = 0",
            [now + delay, jobId],
          );
        const relevant = evidenceFor(spaceId, { job_id: jobId, seq, runId: 0, attempts: 0 });
        if (!relevant.length) return;
        const added = db.run(
          "insert or ignore into memory_maintenance (job_id, seq, created_at, next_attempt_at, reason) values (?, ?, ?, ?, 'candidate')",
          [jobId, seq, now, now + delay],
        );
        if (added.changes && !isDirector && debounce > 0)
          db.run(
            `update memory_maintenance set next_attempt_at = min(created_at + ?, ?)
           where status = 'pending' and reason = 'candidate' and attempts = 0
           and job_id in (select id from jobs where workdir = (select workdir from jobs where id = ?))`,
            [3 * debounce, now + debounce, jobId],
          );
        kickMaintenance(spaceId);
      });
      return () => {
        clearInterval(timer);
        detach();
      };
    },
    attachHarnessSync() {
      // One run per person and space at a time; a turn seen while one runs asks for one more afterwards.
      const running = new Map<string, { again: { jobId: string } | undefined }>();
      const start = (spaceId: string, jobId: string): void => {
        const job = o.job(spaceId, jobId);
        if (!job) return;
        const key = `${spaceId}:${job.ownerId}`;
        const busy = running.get(key);
        if (busy) {
          busy.again = { jobId };
          return;
        }
        const target = syncTarget(spaceId, job.ownerId, [job.workdir]);
        if (!target) return;
        const entry: { again: { jobId: string } | undefined } = { again: undefined };
        running.set(key, entry);
        harnessSync
          .run(spaceId, target, { trigger: "auto", actor: { type: "system", id: "harness-sync" } })
          .catch((err) => o.onError("Harness sync couldn't finish", err))
          .finally(() => {
            running.delete(key);
            if (entry.again) start(spaceId, entry.again.jobId);
          });
      };
      return o.hub.tap((topic, raw) => {
        if (!topic.startsWith("job:")) return;
        const event = raw as JobEvent;
        if (event?.kind !== "turn.started" && event?.kind !== "turn.ended") return;
        try {
          if (!harnessSync.enabled(event.spaceId)) return;
          start(event.spaceId, event.jobId);
        } catch (err) {
          o.onError("Harness sync couldn't start", err);
        }
      });
    },
  };
}

export type { Job };
