import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { skillTools } from "@turnpanel/api";

type ReviewPolicy = skillTools.ReviewPolicy;

import type { BackgroundModel } from "../memory/curator.js";
import { Curator } from "../memory/curator.js";
import { type Embedder, HashingEmbedder } from "../memory/embedder.js";
import { MemoryStore } from "../memory/memory-store.js";
import type { SecretValues } from "../memory/secret-check.js";
import { readMemorySettings } from "../memory/tools.js";
import type { AuditRecorder } from "../registry/registry.js";
import { SkillStore } from "../skills/skill-store.js";
import type { Database } from "../storage/database.js";

export interface SpaceKnowledgeDeps {
  /** The space's database (SpaceContexts.get(spaceId).db). */
  db(spaceId: string): Database;
  /** The host folder behind /space: `<data>/spaces/<id>/folder/`, or `<data>/super/<nodeId>/`. */
  folder(spaceId: string): string;
  /** The space's current secret values, for the secret check. */
  secrets(spaceId: string): SecretValues;
  audit?: AuditRecorder;
  /**
   * The memory embedding model, once the model manager provides one (models.md section 2).
   * Until then the deterministic hashing embedder is used.
   */
  embedder?: () => Embedder;
  /** The space's background model for the curator; undefined means the curator does nothing. */
  backgroundModel?: (spaceId: string) => BackgroundModel | undefined;
  /** The curator's switch from the space's Settings. */
  curatorEnabled?: (spaceId: string) => boolean;
  defaultSkillPolicy?: (spaceId: string) => ReviewPolicy;
  debounceMs?: number;
}

/** The instruction files offered to every harness, in this order (base-image.md section 3). */
export const INSTRUCTION_FILES = ["AGENTS.md", "SOUL.md", "USER.md", "HEARTBEAT.md"] as const;

/**
 * Opens each space's memory and skills on first use and keeps them (and their file watchers) open.
 * The lead creates one of these and passes it to the three `register...Tools` functions.
 */
export class SpaceKnowledge {
  private readonly memories = new Map<string, MemoryStore>();
  private readonly skillStores = new Map<string, SkillStore>();
  private readonly fallback = new HashingEmbedder();

  constructor(private readonly deps: SpaceKnowledgeDeps) {}

  /** The space's database, for the memory settings. */
  db = (spaceId: string): Database => this.deps.db(spaceId);

  memory = (spaceId: string): MemoryStore => {
    let store = this.memories.get(spaceId);
    if (!store) {
      store = new MemoryStore({
        spaceId,
        folder: this.deps.folder(spaceId),
        db: this.deps.db(spaceId),
        embedder: () => this.deps.embedder?.() ?? this.fallback,
        secrets: this.deps.secrets(spaceId),
        ...(this.deps.audit ? { audit: this.deps.audit } : {}),
        ...(this.deps.debounceMs !== undefined ? { debounceMs: this.deps.debounceMs } : {}),
      });
      this.memories.set(spaceId, store);
    }
    return store;
  };

  skills = (spaceId: string): SkillStore => {
    let store = this.skillStores.get(spaceId);
    if (!store) {
      store = new SkillStore({
        spaceId,
        folder: this.deps.folder(spaceId),
        db: this.deps.db(spaceId),
        secrets: this.deps.secrets(spaceId),
        ...(this.deps.audit ? { audit: this.deps.audit } : {}),
        defaultPolicy: () => this.deps.defaultSkillPolicy?.(spaceId) ?? "apply",
        ...(this.deps.debounceMs !== undefined ? { debounceMs: this.deps.debounceMs } : {}),
      });
      this.skillStores.set(spaceId, store);
    }
    return store;
  };

  /** Call when a job ends, with its transcript. Does nothing without a background model. */
  curator(spaceId: string): Curator {
    const audit = this.deps.audit;
    return new Curator({
      memory: this.memory(spaceId),
      skills: this.skills(spaceId),
      model: () => this.deps.backgroundModel?.(spaceId),
      secrets: this.deps.secrets(spaceId),
      ...(this.deps.curatorEnabled ? { enabled: () => this.deps.curatorEnabled?.(spaceId) ?? true } : {}),
      onSaved: (name, created) =>
        audit?.record({
          actor: { type: "system", id: "curator" },
          action: "memory.saved",
          outcome: "success",
          target: { type: "memory", name, space: spaceId },
          context: { space: spaceId },
          details: { created, via: "curator" },
        }),
    });
  }

  /** Indexes the space's memory and skills and starts watching both folders. */
  async start(spaceId: string): Promise<void> {
    await this.memory(spaceId).startWatching();
    this.skills(spaceId).startWatching();
  }

  /** Closes one space's memory and skills (a space being deleted): their watchers must not hold its folder. */
  async forget(spaceId: string): Promise<void> {
    await this.memories.get(spaceId)?.close();
    this.skillStores.get(spaceId)?.close();
    this.memories.delete(spaceId);
    this.skillStores.delete(spaceId);
  }

  async close(): Promise<void> {
    for (const m of this.memories.values()) await m.close();
    for (const s of this.skillStores.values()) s.close();
    this.memories.clear();
    this.skillStores.clear();
  }

  /** For SpaceFiles.afterSpaceWrite: files.write to memory or skills re-indexes at once instead of after the debounce. */
  afterSpaceWrite = (spaceId: string, rel: string): void => {
    if (rel.startsWith("memory/")) void this.memory(spaceId).sync();
    else if (rel.startsWith("skills/")) {
      try {
        this.skills(spaceId).sync();
      } catch {
        // The watcher's next pass records it.
      }
    }
  };

  // -- context.get (AgentToolsDeps) ---------------------------------------------------------

  /** Instruction files that exist, plus the memory index (MEMORY.md), so context.get returns both in one call. */
  instructions = (spaceId: string, includeMemoryIndex = true): { file: string; text: string }[] => {
    const inject = readMemorySettings(this.deps.db(spaceId)).inject;
    const folder = this.deps.folder(spaceId);
    const out: { file: string; text: string }[] = [];
    for (const file of INSTRUCTION_FILES) {
      const path = join(folder, file);
      if (!existsSync(path)) continue;
      const text = readFileSync(path, "utf8");
      if (text.trim()) out.push({ file, text });
    }
    const index = inject && includeMemoryIndex ? this.memory(spaceId).indexText() : "";
    if (index.trim()) out.push({ file: "memory/MEMORY.md", text: index });
    return out;
  };

  pinnedMemories = (spaceId: string): { path: string; name: string; text: string }[] =>
    readMemorySettings(this.deps.db(spaceId)).inject ? this.memory(spaceId).pinned() : [];
}
