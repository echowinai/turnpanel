import type { Job, JobEvent, Principal } from "@turnpanel/api";
import { harnessSyncTools, skillTools, spaceTools, withoutReasoning } from "@turnpanel/api";
import { instructionsGuidance } from "../agent/guidance.js";
import type { Broker } from "../broker/broker.js";
import { openOnThisComputer } from "../files/open-local.js";
import { SpaceFiles } from "../files/space-files.js";
import { registerFileTools } from "../files/tools.js";
import { HarnessSync, type SyncTarget } from "../knowledge/harness-sync.js";
import { registerHarnessSyncTools } from "../knowledge/harness-sync-tools.js";
import { getPrompt, listPrompts, listResources, readResource } from "../knowledge/mcp-providers.js";
import { guestNativeFiles, hostNativeFiles } from "../knowledge/native-files.js";
import { SpaceKnowledge } from "../knowledge/space-knowledge.js";
import type { McpKnowledge } from "../mcp/mcp.js";
import type { Embedder } from "../memory/embedder.js";
import { HashingEmbedder } from "../memory/embedder.js";
import { registerMemoryTools } from "../memory/tools.js";
import type { Models } from "../models/index.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { GuestUsers } from "../runtime/guest-users.js";
import type { GuestAgentClient } from "../runtime/types.js";
import type { SpaceSecrets } from "../secrets/store.js";
import { registerSkillTools } from "../skills/tools.js";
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

/** The text of a job's messages, for the curator (memory-and-skills.md §6). */
export function transcriptText(events: readonly JobEvent[]): string {
  const lines: string[] = [];
  for (const e of events) {
    if (e.kind === "message.user") lines.push(`User: ${e.data.text}`);
    else if (e.kind === "message.assistant") lines.push(`Assistant: ${withoutReasoning(e.data.text)}`);
  }
  return lines.join("\n\n");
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
  space(spaceId: string): { db: Database };
  transcript(spaceId: string, jobId: string): JobEvent[];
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

  const knowledge = new SpaceKnowledge({
    db: (id) => o.space(id).db,
    folder: o.layout.folder,
    secrets: secretValues,
    audit: o.audit,
    embedder,
    backgroundModel: (spaceId) => {
      const model = setting(spaceId, "background_model") as string | undefined;
      return model ? o.models.backgroundModel(spaceId, () => model) : undefined;
    },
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

  registerMemoryTools(o.registry, knowledge);
  registerFileTools(o.registry, { files, openLocally: (path) => openOnThisComputer(path) });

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
      if (!harnessSync.enabled(job.spaceId)) return [];
      const target = syncTarget(job.spaceId, job.ownerId, [job.workdir]);
      if (!target) return [];
      const exportTo = harnessSyncTools.SYNC_HARNESSES.find((h) => h === job.harness);
      await harnessSync.run(job.spaceId, target, {
        trigger: "auto",
        actor: { type: "person", id: job.ownerId },
        ...(exportTo ? { exportTo } : {}),
      });
      const text = instructionsGuidance(
        "Shared space memory synced to this harness:",
        harnessSync.exportMemory(job.spaceId),
      );
      return text ? [text] : [];
    },
    async forget(spaceId) {
      opened.delete(spaceId);
      await knowledge.forget(spaceId);
    },
    async open(spaceId) {
      if (opened.has(spaceId)) return;
      opened.add(spaceId);
      await knowledge.start(spaceId);
    },
    attachCurator() {
      return o.hub.tap((topic, raw) => {
        if (!topic.startsWith("job:")) return;
        const event = raw as JobEvent;
        if (event?.kind !== "turn.ended" || event.data.outcome !== "done") return;
        const text = transcriptText(o.transcript(event.spaceId, event.jobId));
        if (!text) return;
        knowledge
          .curator(event.spaceId)
          .capture(text)
          .catch((err) => o.onError("The memory curator couldn't read a finished job", err));
      });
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
