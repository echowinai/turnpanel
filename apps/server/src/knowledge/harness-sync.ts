import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  ApiError,
  type AuditRecordInput,
  harnessSyncTools,
  type memoryTools,
  skillTools,
} from "@turnpanel/api";
import { parseFrontmatter } from "../files/frontmatter.js";
import type { MemoryStore } from "../memory/memory-store.js";
import { findSecret, type SecretValues } from "../memory/secret-check.js";
import { readMemorySettings } from "../memory/tools.js";
import type { AuditRecorder } from "../registry/registry.js";
import type { SkillStore } from "../skills/skill-store.js";
import type { Database } from "../storage/database.js";
import { readForeignRows } from "../storage/database.js";
import type { NativeFiles } from "./native-files.js";

type Settings = harnessSyncTools.HarnessSyncSettings;
type SyncHarness = harnessSyncTools.SyncHarness;
type SyncItem = harnessSyncTools.SyncItem;
type SyncReport = harnessSyncTools.SyncReport;
type MemoryKind = memoryTools.MemoryKind;

/** The `space_settings` keys behind harness sync (data-schemas.md section 3). */
export const HARNESS_SYNC_KEYS = {
  settings: "harness_sync",
  report: "harness_sync.last_report",
  state: "harness_sync.state",
} as const;

/**
 * Where each harness keeps its own skills and memory. Home paths are relative to the person's home, project paths to
 * a working folder. `.agents/skills` is shared by Codex and Pi; a folder read once in a run isn't read again.
 */
interface NativeLocations {
  label: string;
  userSkills: string[];
  projectSkills: string[];
  /** Instruction files in the home folder, which hold what a person told the harness to remember. */
  userInstructions: string[];
  userCommands?: string[];
  projectCommands?: string[];
  /** Instruction files in a working folder: usually repo docs, read only when the setting says so. */
  projectInstructions: string[];
  /** Claude Code's auto-memory: `~/.claude/projects/<project>/memory/<name>.md`. */
  autoMemory?: true;
  /** Codex's memories store: `~/.codex/memories_<n>.sqlite`, table `stage1_outputs`. */
  memoriesStore?: true;
}

export const NATIVE_LOCATIONS: Record<SyncHarness, NativeLocations> = {
  "claude-code": {
    label: "Claude Code",
    userSkills: [".claude/skills"],
    userCommands: [".claude/commands"],
    projectCommands: [".claude/commands"],
    projectSkills: [".claude/skills"],
    userInstructions: [".claude/CLAUDE.md"],
    projectInstructions: ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"],
    autoMemory: true,
  },
  codex: {
    label: "Codex",
    userSkills: [".codex/skills", ".agents/skills"],
    userCommands: [".codex/prompts"],
    projectSkills: [".agents/skills", ".codex/skills"],
    userInstructions: [".codex/AGENTS.md"],
    projectInstructions: ["AGENTS.md"],
    memoriesStore: true,
  },
  pi: {
    label: "Pi",
    userSkills: [".pi/agent/skills", ".agents/skills"],
    userCommands: [".pi/agent/prompts"],
    projectCommands: [".pi/prompts"],
    projectSkills: [".pi/skills", ".agents/skills"],
    userInstructions: [".pi/agent/AGENTS.md"],
    projectInstructions: ["AGENTS.md"],
  },
  opencode: {
    label: "OpenCode",
    userSkills: [".config/opencode/skills", ".config/opencode/skill"],
    userCommands: [".config/opencode/commands", ".config/opencode/command"],
    projectCommands: [".opencode/commands", ".opencode/command"],
    projectSkills: [".opencode/skills", ".opencode/skill"],
    userInstructions: [".config/opencode/AGENTS.md"],
    projectInstructions: ["AGENTS.md"],
  },
  cursor: {
    label: "Cursor",
    userSkills: [".cursor/skills"],
    userCommands: [".cursor/commands"],
    projectCommands: [".cursor/commands", ".cursor/rules"],
    projectSkills: [".cursor/skills"],
    userInstructions: [],
    projectInstructions: [],
  },
  gemini: {
    label: "Gemini",
    userSkills: [".gemini/skills", ".agents/skills"],
    projectSkills: [".gemini/skills", ".agents/skills"],
    userCommands: [".gemini/commands"],
    projectCommands: [".gemini/commands"],
    userInstructions: [],
    projectInstructions: [],
  },
  antigravity: {
    label: "Antigravity",
    userSkills: [
      ".gemini/config/skills",
      ".gemini/antigravity-cli/skills",
      ".gemini/skills",
      ".antigravity-turnpanel/antigravity-cli/skills",
    ],
    projectSkills: [".agents/skills", ".agent/skills"],
    userCommands: [".gemini/config/workflows"],
    projectCommands: [".agents/workflows", ".agent/workflows"],
    userInstructions: [],
    projectInstructions: [],
  },
  grok: {
    label: "Grok Build",
    userSkills: [".grok/skills", ".grok-turnpanel/.grok/skills"],
    projectSkills: [".grok/skills"],
    userCommands: [".grok/commands", ".grok-turnpanel/.grok/commands"],
    projectCommands: [".grok/commands"],
    userInstructions: [],
    projectInstructions: [],
  },
};

const DEFAULT_SETTINGS: Settings = {
  skills: true,
  memory: true,
  harnesses: [...harnessSyncTools.SYNC_HARNESSES],
  projectInstructions: false,
};

const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_SKILL_FILES = 200;
const MAX_SKILL_DEPTH = 6;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_STORE_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_ITEMS = 200;
const MIN_FACT_LENGTH = 12;
const CLAUDE_KINDS: Record<string, MemoryKind> = {
  user: "about-you",
  feedback: "preference",
  project: "project",
  reference: "reference",
};

/** What a run reads: one person's home and the working folders their jobs use, as the harness sees them. */
export interface SyncTarget {
  files: NativeFiles;
  home: string;
  /** `path` is read, `shown` is what the report says (`/work/repo`). */
  workdirs: { path: string; shown: string }[];
}

/** What a run remembers between runs, so a repeated sync adds nothing and a removed import stays removed. */
interface SyncState {
  /** Hashes of every fact seen: imported, or already in memory. */
  memories: string[];
  /** Skills this sync wrote, with the hash of the files it wrote. */
  skills: Record<string, { source: string; hash: string; owner?: string }>;
  /** Size and time of each memories store last read, so an unchanged store isn't copied again. */
  stores: Record<string, string>;
}

export interface FoundSkill {
  id: string;
  absolute: string;
  command?: { path: string; raw: string };
  assets: Map<string, Uint8Array>;
  folders: string[];
  readOnly: boolean;
  modifiedAt: string;
  scope: "space" | "user";
  alsoFor: SyncHarness[];
  harness: SyncHarness;
  name: string;
  source: string;
  files: Map<string, string>;
}

interface Fact {
  harness: SyncHarness;
  source: string;
  name: string;
  description: string;
  kind: MemoryKind;
  body: string;
  /** Scan the whole source before importing any fact from it. */
  document?: string;
}

interface SyncOptions {
  trigger: SyncReport["trigger"];
  actor: AuditRecordInput["actor"];
  exportTo?: SyncHarness;
  exportQuery?: string;
  exportWorkdir?: string;
  onExport?: (memories: ReturnType<HarnessSync["exportMemory"]>) => void;
}

export interface HarnessSyncDeps {
  db(spaceId: string): Database;
  memory(spaceId: string): MemoryStore;
  skills(spaceId: string): SkillStore;
  secrets(spaceId: string): SecretValues;
  audit?: AuditRecorder;
}

/**
 * Brings skills and memory a harness keeps in its own folders into the space (memory-and-skills.md section 10). One
 * way: the harness's files are only read. Skills become revisions, facts become memories, each with its source.
 */
export class HarnessSync {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: HarnessSyncDeps) {}

  settings(spaceId: string): Settings {
    const stored = this.read(spaceId, HARNESS_SYNC_KEYS.settings);
    const parsed = harnessSyncTools.harnessSyncSettings.partial().safeParse(stored ?? {});
    return { ...DEFAULT_SETTINGS, ...(parsed.success ? parsed.data : {}) };
  }

  setSettings(spaceId: string, patch: Partial<Settings>): Settings {
    const next = { ...this.settings(spaceId) };
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) Object.assign(next, { [k]: v });
    next.harnesses = [...new Set(next.harnesses)];
    this.write(spaceId, HARNESS_SYNC_KEYS.settings, next);
    return next;
  }

  /** Whether anything is turned on; when not, a run reads nothing. */
  enabled(spaceId: string): boolean {
    const s = this.settings(spaceId);
    return (s.skills || s.memory) && s.harnesses.length > 0;
  }

  lastReport(spaceId: string): SyncReport | null {
    const parsed = harnessSyncTools.syncReport.safeParse(this.read(spaceId, HARNESS_SYNC_KEYS.report));
    return parsed.success ? parsed.data : null;
  }

  locations(): harnessSyncTools.NativeLocation[] {
    return harnessSyncTools.SYNC_HARNESSES.map((harness) => {
      const l = NATIVE_LOCATIONS[harness];
      return {
        harness,
        label: l.label,
        skills: [
          ...l.userSkills.map((p) => `~/${p}`),
          ...(harness === "claude-code" ? ["~/.claude/skills.old-*"] : []),
          ...l.projectSkills.map((p) => `./${p}`),
          ...(l.userCommands ?? []).map((p) => `~/${p}`),
          ...(l.projectCommands ?? []).map((p) => `./${p}`),
        ],
        memory: [
          ...(l.autoMemory ? ["~/.claude/projects/*/memory/*.md"] : []),
          ...(l.memoriesStore ? ["~/.codex/memories_*.sqlite"] : []),
          ...l.userInstructions.map((p) => `~/${p}`),
          ...l.projectInstructions.map((p) => `./${p} (when chosen)`),
        ],
      };
    });
  }

  async inventory(spaceId: string, target: SyncTarget, only?: string) {
    const skills = await findSkills(target, harnessSyncTools.SYNC_HARNESSES, true, only);
    const state = this.state(spaceId);
    const store = this.deps.skills(spaceId);
    const secrets = this.deps.secrets(spaceId)();
    return skills.flatMap((skill) => {
      if (!skillTools.skillName.safeParse(skill.name).success) return [];
      if ([...skill.files.values()].some((text) => findSecret(text, secrets))) return [];
      const linked = Object.entries(state.skills).filter(
        ([name, record]) => record.owner === target.home && record.source === skill.source && store.has(name),
      );
      const matches = (name: string) =>
        filesHash(store.files(name)) === filesHash(withName(skill.files, name));
      const shared = linked.find(([name]) => matches(name)) ?? linked[0];
      const identical =
        !shared &&
        store.has(skill.name) &&
        filesHash(store.files(skill.name)) === filesHash(withName(skill.files, skill.name));
      const sharedName = shared?.[0] ?? (identical ? skill.name : undefined);
      const synced = sharedName !== undefined && matches(sharedName);
      return [
        {
          ...skill,
          description: String(parseFrontmatter(skill.files.get("SKILL.md") ?? "").data.description ?? ""),
          sources: [skill.harness, ...skill.alsoFor].map(
            (harness): skillTools.SkillSource => ({
              harness: NATIVE_LOCATIONS[harness].label,
              path: skill.source,
              scope: skill.scope,
              readOnly: skill.readOnly,
              synced,
              ...(sharedName ? { sharedName } : {}),
            }),
          ),
        },
      ];
    });
  }

  private writable(target: SyncTarget, native: FoundSkill): NativeFiles {
    if (native.readOnly || !target.files.edit)
      throw new ApiError("forbidden", "This source is read only. Copy the skill to edit it.");
    return target.files;
  }

  async saveNative(
    spaceId: string,
    target: SyncTarget,
    native: FoundSkill,
    input: {
      path: string;
      expectedContent?: string | null;
      content?: string;
      encoding: "utf8" | "base64";
      expectedEncoding: "utf8" | "base64";
      delete?: boolean;
      mkdir?: boolean;
      deleteFolder?: boolean;
      moveTo?: string;
    },
    actor: AuditRecordInput["actor"],
  ): Promise<void> {
    const files = this.writable(target, native);
    const { path, expectedContent, content } = input;
    const valid = (name: string) => /^[\w-][\w. -]*(?:\/[\w-][\w. -]*){0,5}$/.test(name);
    if (
      [input.delete, input.mkdir, input.moveTo, input.deleteFolder, content !== undefined].filter(Boolean)
        .length !== 1
    )
      throw new ApiError("invalid_input", "Choose one file operation.");
    if (!valid(path) || (input.moveTo !== undefined && !valid(input.moveTo)))
      throw new ApiError("invalid_input", "Use a file path inside the skill.");
    const main = native.command ? basename(native.command.path) : "SKILL.md";
    if (
      (path === main && (input.delete || input.mkdir || input.moveTo || input.deleteFolder)) ||
      input.moveTo === main
    )
      throw new ApiError("invalid_input", "The skill's main file must stay in place.");
    if (native.command && path !== main)
      throw new ApiError("invalid_input", "This command contains one file.");
    if (input.mkdir || input.moveTo || input.deleteFolder) {
      if (native.command) throw new ApiError("invalid_input", "This command contains one file.");
      if (input.deleteFolder && files.remove) await files.remove(files.join(native.absolute, path));
      else if (input.mkdir && files.mkdir) await files.mkdir(native.absolute, path);
      else if (input.moveTo && files.move && !input.moveTo.startsWith(`${path}/`))
        await files.move(native.absolute, path, input.moveTo);
      else throw new ApiError("invalid_input", "Choose another path.");
    } else {
      if (expectedContent === undefined || (!input.delete && content === undefined))
        throw new ApiError(
          "invalid_input",
          "Read the file first, then send its original text and the new text.",
        );
      const bytes = content === undefined ? null : Buffer.from(content, input.encoding);
      if (bytes && bytes.length > MAX_SKILL_FILE_BYTES)
        throw new ApiError("quota_exceeded", "Native skill files can be up to 256 KiB.");
      const text = bytes ? asText(bytes, true) : undefined;
      const secret = text ? findSecret(text, this.deps.secrets(spaceId)()) : undefined;
      if (secret) throw new ApiError("invalid_input", `The file contains ${secret}.`);
      if (path === "SKILL.md" && !native.command) {
        if (text === undefined) throw new ApiError("invalid_input", "SKILL.md must be a text file.");
        this.deps.skills(spaceId).validateSkillMd(native.name, text);
      }
      if (native.command && text === undefined)
        throw new ApiError("invalid_input", "The command must be a text file.");
      await files.edit?.(native.absolute, path, expectedContent, bytes, input.expectedEncoding);
    }
    if (this.settings(spaceId).skills && this.settings(spaceId).harnesses.includes(native.harness)) {
      await this.syncNativeSkills(spaceId, target, actor);
    }
  }

  async removeNative(target: SyncTarget, native: FoundSkill): Promise<void> {
    const files = this.writable(target, native);
    if (native.command) {
      await files.edit?.(native.absolute, basename(native.command.path), native.command.raw, null);
    } else if (files.remove) {
      await files.remove(native.absolute);
    } else {
      throw new ApiError("unavailable", "This source cannot be removed here.");
    }
  }

  /** Save propagation uses the same queue and importer as a job turn, without scanning unrelated memory. */
  private syncNativeSkills(spaceId: string, target: SyncTarget, actor: AuditRecordInput["actor"]) {
    const previous = this.queues.get(spaceId) ?? Promise.resolve();
    const next = previous.then(async () => {
      const settings = this.settings(spaceId);
      if (!settings.skills) return;
      const state = this.state(spaceId);
      for (const skill of await findSkills(target, settings.harnesses, false)) {
        if (!skill.readOnly && !skill.command) this.importSkill(spaceId, skill, state, actor, target.home);
      }
      this.write(spaceId, HARNESS_SYNC_KEYS.state, state);
    });
    this.queues.set(
      spaceId,
      next.catch(() => undefined),
    );
    return next;
  }

  /** Shared memory delivered as starting instructions, never written over a harness's private files. */
  exportMemory(spaceId: string, names?: readonly string[]): { path: string; text: string; name: string }[] {
    if (!this.settings(spaceId).memory || !readMemorySettings(this.deps.db(spaceId)).inject) return [];
    const memory = this.deps.memory(spaceId);
    const entries = names
      ? names.flatMap((name) => {
          try {
            return [memory.read(name)];
          } catch (error) {
            if (error instanceof ApiError && error.code === "not_found") return [];
            throw error;
          }
        })
      : memory.entries(false);
    const secrets = this.deps.secrets(spaceId)();
    return entries
      .filter((m) => !findSecret(`${m.description}\n${m.body}`, secrets))
      .map((m) => ({ path: `/space/memory/${m.name}.md`, name: m.name, text: m.body.trim() }));
  }

  /** One sync of one person's folders. Runs in a space never overlap. */
  run(spaceId: string, target: SyncTarget, opts: SyncOptions): Promise<SyncReport> {
    const prev = this.queues.get(spaceId) ?? Promise.resolve();
    const next = prev.then(() => this.runNow(spaceId, target, opts));
    this.queues.set(
      spaceId,
      next.catch(() => undefined),
    );
    return next;
  }

  private async runNow(spaceId: string, target: SyncTarget, opts: SyncOptions): Promise<SyncReport> {
    const settings = this.settings(spaceId);
    const items: SyncItem[] = [];
    if (settings.skills || settings.memory) {
      const state = this.state(spaceId);
      const harnesses = harnessSyncTools.SYNC_HARNESSES.filter((h) => settings.harnesses.includes(h));
      if (settings.skills) {
        const skills = await findSkills(target, harnesses, false);
        for (const skill of skills.filter((skill) => !skill.readOnly && !skill.command))
          items.push(this.importSkill(spaceId, skill, state, opts.actor, target.home));
      }
      if (settings.memory) {
        const facts = await findFacts(target, harnesses, settings.projectInstructions, state);
        for (const fact of facts) items.push(await this.importFact(spaceId, fact, state, opts.actor));
      }
      this.write(spaceId, HARNESS_SYNC_KEYS.state, state);
    }
    if (opts.exportTo || opts.onExport) {
      const memory = this.deps.memory(spaceId);
      const names =
        settings.memory && readMemorySettings(this.deps.db(spaceId)).inject
          ? [
              ...new Set([
                ...memory
                  .list()
                  .filter((m) => m.pinned)
                  .map((m) => m.name),
                ...(await memory.search(opts.exportQuery ?? "", 8, opts.exportWorkdir)).map((m) => m.name),
              ]),
            ]
          : [];
      const exported = this.exportMemory(spaceId, names);
      opts.onExport?.(exported);
      if (opts.exportTo)
        for (const m of exported)
          items.push({
            kind: "memory",
            harness: opts.exportTo,
            source: m.path,
            name: m.name,
            outcome: "exported",
            reason: "Delivered as shared starting instructions; private harness files are unchanged.",
          });
    }
    const report = summarise(items, opts.trigger);
    this.write(spaceId, HARNESS_SYNC_KEYS.report, report);
    // A run at a job's turn that found nothing new stays out of the activity; Import now is always recorded.
    if (opts.trigger === "person" || report.imported > 0 || report.exported > 0 || report.flagged > 0) {
      this.deps.audit?.record({
        actor: opts.actor,
        action: "harness_sync.ran",
        outcome: "success",
        target: { type: "space", id: spaceId, space: spaceId },
        context: { space: spaceId },
        details: {
          trigger: opts.trigger,
          imported: report.imported,
          exported: items.filter((i) => i.outcome === "exported").map((i) => i.name),
          skipped: report.skipped,
          flagged: report.flagged,
        },
      });
    }
    return report;
  }

  private importSkill(
    spaceId: string,
    skill: FoundSkill,
    state: SyncState,
    actor: AuditRecordInput["actor"],
    owner: string,
  ): SyncItem {
    const store = this.deps.skills(spaceId);
    const item = (outcome: SyncItem["outcome"], reason?: string): SyncItem => ({
      kind: "skill",
      harness: skill.harness,
      source: skill.source,
      name: skill.name,
      outcome,
      ...(reason ? { reason } : {}),
    });
    if (!skillTools.skillName.safeParse(skill.name).success)
      return item("skipped", "Its folder name isn't a valid skill name (lowercase words joined by hyphens).");
    for (const content of skill.files.values()) {
      const secret = findSecret(content, this.deps.secrets(spaceId)());
      if (secret) return item("secret", `Not imported: it contains ${secret}.`);
    }
    const md = parseFrontmatter(skill.files.get("SKILL.md") ?? "");
    if (typeof md.data.description !== "string" || !md.data.description)
      return item("skipped", "Its SKILL.md has no description in its frontmatter.");
    if (typeof md.data.name === "string" && md.data.name !== skill.name)
      return item("skipped", `The name in its SKILL.md (${md.data.name}) isn't its folder's.`);

    let files = withName(skill.files, skill.name);
    const originalName = skill.name;
    const originalFiles = files;
    const originalHash = filesHash(files);
    // A stable conflict name keeps both versions, including across restarts and re-enabling.
    const conflictCopy = () => {
      skill = {
        ...skill,
        name: `${originalName.slice(0, 45)}-sync-${sha(`${skill.source}:${originalHash}`).slice(0, 8)}`,
      };
      files = withName(originalFiles, skill.name);
    };
    const hash = filesHash(files);
    const previousCopy = Object.entries(state.skills).find(
      ([name, record]) =>
        name.startsWith(`${originalName.slice(0, 45)}-sync-`) &&
        record.source === skill.source &&
        record.owner === owner &&
        record.hash === filesHash(withName(originalFiles, name)),
    );
    if (previousCopy) return item("skipped", "This version was already kept as a conflict copy.");
    const recorded = state.skills[skill.name];
    if (store.has(skill.name)) {
      const current = store.files(skill.name);
      if (filesHash(current) === hash) return item("skipped", "The space has the same skill.");

      const untouched =
        recorded !== undefined &&
        recorded.owner === owner &&
        recorded.source === skill.source &&
        recorded.hash === filesHash(current);
      if (store.isBuiltin(skill.name) || !untouched) conflictCopy();
    } else if (recorded) {
      if (recorded.source === skill.source && recorded.owner === owner)
        return item("skipped", "It was removed from the space after an earlier sync.");
      conflictCopy();
    }
    if (skill.name !== originalName && store.has(skill.name)) {
      if (filesHash(store.files(skill.name)) === filesHash(files))
        return item("skipped", "The conflict copy is already in the space.");
      // A person edited the previous conflict copy. Preserve that version too.
      skill = { ...skill, name: freeName(skill.name, new Set(store.list().map((s) => s.name))) };
      files = withName(originalFiles, skill.name);
    }
    try {
      const revision = store.importFiles(skill.name, files, {
        ...authorOf(actor),
        harness: skill.harness,
        via: "harness-sync",
        source: skill.source,
      });
      state.skills[skill.name] = { source: skill.source, hash: filesHash(files), owner };
      return revision === null
        ? item("skipped", "The space has the same skill.")
        : item(
            recorded && skill.name === originalName ? "updated" : "imported",
            skill.name !== originalName ? "Kept both skills with a conflict suffix." : undefined,
          );
    } catch (err) {
      return item("skipped", err instanceof Error ? err.message : String(err));
    }
  }

  private async importFact(
    spaceId: string,
    fact: Fact,
    state: SyncState,
    actor: AuditRecordInput["actor"],
  ): Promise<SyncItem> {
    const item = (outcome: SyncItem["outcome"], name: string, reason?: string): SyncItem => ({
      kind: "memory",
      harness: fact.harness,
      source: fact.source,
      name,
      outcome,
      ...(reason ? { reason } : {}),
    });
    const norm = normalise(fact.body);
    const hash = sha(norm);
    if (state.memories.includes(hash)) return item("skipped", fact.name, "Imported before.");
    const secret = findSecret(
      fact.document ?? `${fact.description}\n${fact.body}`,
      this.deps.secrets(spaceId)(),
    );
    if (secret) return item("secret", fact.name, `Not imported: it contains ${secret}.`);
    const memory = this.deps.memory(spaceId);
    const existing = [...memory.entries(false), ...memory.entries(true)];
    const same = existing.find((m) => {
      const body = normalise(m.body);
      return body === norm || (norm.length >= 24 && body.includes(norm));
    });
    if (same) {
      state.memories.push(hash);
      return item("skipped", same.name, "The space already remembers this.");
    }
    const taken = new Set(existing.map((m) => m.name));
    const name = freeName(fact.name, taken);
    try {
      await memory.save({
        name,
        description: fact.description,
        kind: fact.kind,
        body: `${fact.body.trim()}\n`,
        source: `${NATIVE_LOCATIONS[fact.harness].label}: ${fact.source}`,
      });
    } catch (err) {
      return item("skipped", name, err instanceof Error ? err.message : String(err));
    }
    state.memories.push(hash);
    this.deps.audit?.record({
      actor,
      action: "memory.saved",
      outcome: "success",
      target: { type: "memory", name, space: spaceId },
      context: { space: spaceId },
      details: { created: true, via: "harness-sync", harness: fact.harness, source: fact.source },
    });
    return item("imported", name);
  }

  private state(spaceId: string): SyncState {
    const raw = this.read(spaceId, HARNESS_SYNC_KEYS.state) as Partial<SyncState> | undefined;
    return {
      memories: Array.isArray(raw?.memories) ? raw.memories.filter((h) => typeof h === "string") : [],
      skills: raw?.skills && typeof raw.skills === "object" ? raw.skills : {},
      stores: raw?.stores && typeof raw.stores === "object" ? raw.stores : {},
    };
  }

  private read(spaceId: string, key: string): unknown {
    const row = this.deps
      .db(spaceId)
      .get<{ value: string }>("select value from space_settings where key = ?", [key]);
    if (!row) return undefined;
    try {
      return JSON.parse(row.value);
    } catch {
      return undefined;
    }
  }

  private write(spaceId: string, key: string, value: unknown): void {
    this.deps
      .db(spaceId)
      .run(
        "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
        [key, JSON.stringify(value)],
      );
  }
}

// -- finding --------------------------------------------------------------------------------

/** Every `<name>/SKILL.md` in the harnesses' user and project skill folders. Hidden folders (`.system`) are skipped. */
export async function findSkills(
  target: SyncTarget,
  harnesses: readonly SyncHarness[],
  inventory = true,
  only?: string,
): Promise<FoundSkill[]> {
  const { files } = target;
  const home = files.canonicalRoot?.(target.home) ?? target.home;
  const workdirs = target.workdirs.map((dir) => ({
    ...dir,
    path: files.canonicalRoot?.(dir.path) ?? dir.path,
  }));
  const out: FoundSkill[] = [];
  const seen = new Map<string, FoundSkill[]>();
  for (const harness of harnesses) {
    const l = NATIVE_LOCATIONS[harness];
    const folders = [
      ...l.userSkills.map((p) => ({ path: files.join(home, p), shown: `~/${p}`, command: false })),
      ...(inventory ? (l.userCommands ?? []) : []).map((p) => ({
        path: files.join(home, p),
        shown: `~/${p}`,
        command: true,
      })),
      ...workdirs.flatMap((w) => [
        ...l.projectSkills.map((p) => ({
          path: files.join(w.path, p),
          shown: `${w.shown}/${p}`,
          command: false,
        })),
        ...(inventory ? (l.projectCommands ?? []) : []).map((p) => ({
          path: files.join(w.path, p),
          shown: `${w.shown}/${p}`,
          command: true,
        })),
      ]),
    ];
    if (harness === "claude-code") {
      const claude = files.join(home, ".claude");
      for (const entry of (await files.list(claude)) ?? []) {
        if (entry.dir && /^skills\.old-\d+$/.test(entry.name))
          folders.push({
            path: files.join(claude, entry.name),
            shown: `~/.claude/${entry.name}`,
            command: false,
          });
      }
    }
    if (harness === "codex") {
      for (const project of workdirs) {
        if (!(await nativeFolder(files, project.path))) continue;
        const instructions = asText(await files.read(files.join(project.path, "AGENTS.md"), MAX_TEXT_BYTES));
        for (const match of instructions?.matchAll(/(?:\]\(|`)((?:\.\/)?[\w./-]+\/SKILL\.md)(?:[)`])/g) ??
          []) {
          const folder = dirname(match[1] ?? "");
          const parts = folder.replace(/^\.\//, "").split("/");
          if (
            parts.some(
              (part) => !part || part === "." || part === ".." || part === ".git" || part === ".system",
            )
          )
            continue;
          const absolute = files.join(project.path, ...parts);
          if (only && sha(absolute) !== only) continue;
          if (out.some((skill) => skill.absolute === absolute) || !(await nativeFolder(files, absolute)))
            continue;
          const name = parts.at(-1) ?? "";
          const tree = await readTree(files, absolute, inventory);
          if (!tree.files.has("SKILL.md")) continue;
          out.push({
            ...tree,
            id: sha(absolute),
            absolute,
            name,
            source: `${project.shown}/${parts.join("/")}`,
            scope: "space",
            harness,
            alsoFor: [],
            readOnly: false,
          });
        }
      }
    }
    const pluginFolders =
      inventory && harness === "claude-code" ? await claudePluginFolders({ ...target, home }) : [];
    const system = {
      path: files.join(home, ".codex/skills/.system"),
      shown: "~/.codex/skills/.system",
      command: false,
    };
    const readOnly = new Set([...pluginFolders.map((folder) => folder.path), system.path]);
    folders.push(...pluginFolders);
    if (inventory && harness === "codex") folders.push(system);
    for (const folder of folders) {
      const previous = seen.get(folder.path);
      if (previous) {
        for (const entry of previous)
          if (entry.harness !== harness && !entry.alsoFor.includes(harness)) entry.alsoFor.push(harness);
        continue;
      }
      const found: FoundSkill[] = [];
      seen.set(folder.path, found);
      if (!(await nativeFolder(files, folder.path))) continue;
      for (const e of (await files.list(folder.path)) ?? []) {
        if (e.name.startsWith(".")) continue;
        const path = files.join(folder.path, e.name);
        if (only && sha(path) !== only) continue;
        const source = `${folder.shown}/${e.name}`;
        const common = {
          id: sha(path).slice(0, 32),
          harness,
          source,
          alsoFor: [],
          readOnly: readOnly.has(folder.path),
          modifiedAt: e.modifiedAt,
          scope: folder.shown.startsWith("~/") ? ("user" as const) : ("space" as const),
        };
        const repeated = out.find((entry) => entry.absolute === path);
        if (repeated) {
          if (repeated.harness !== harness && !repeated.alsoFor.includes(harness))
            repeated.alsoFor.push(harness);
          continue;
        }
        if (e.dir && !folder.command) {
          const tree = await readTree(files, path, inventory);
          if (tree.files.has("SKILL.md"))
            found.push({
              ...common,
              absolute: path,
              name: e.name,
              ...tree,
            });
        } else if (folder.command && e.file && /\.(md|mdc|toml)$/i.test(e.name)) {
          const command = asText(await files.read(path, MAX_SKILL_FILE_BYTES), true);
          if (command === undefined) continue;
          const name = e.name
            .replace(/\.[^.]+$/, "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 64)
            .replace(/-$/, "");
          const parsed = parseFrontmatter(command);
          const tomlDescription = e.name.endsWith(".toml")
            ? /^description\s*=\s*["']([^"']+)["']/m.exec(command)?.[1]
            : undefined;
          const description = parsed.data.description || tomlDescription || `Use the ${name} command.`;
          const text = `---\nname: ${name}\ndescription: ${description}\n---\n${parsed.body}`;
          found.push({
            ...common,
            absolute: folder.path,
            command: { path, raw: command },
            name,
            files: new Map([["SKILL.md", text]]),
            assets: new Map(),
            folders: [],
          });
        }
      }
      out.push(...found);
    }
  }
  return out;
}

/** Installed plugin versions, confined to Claude Code's cache in the caller's home. */
async function claudePluginFolders(
  target: SyncTarget,
): Promise<{ path: string; shown: string; command: boolean }[]> {
  const { files, home } = target;
  const root = files.join(home, ".claude/plugins");
  if (!(await nativeFolder(files, root))) return [];
  const manifest = asText(await files.read(files.join(root, "installed_plugins.json"), MAX_TEXT_BYTES));
  if (!manifest) return [];
  const folders: { path: string; shown: string; command: boolean }[] = [];
  try {
    const data = JSON.parse(manifest) as { plugins?: Record<string, { installPath?: unknown }[]> };
    for (const versions of Object.values(data.plugins ?? {})) {
      if (!Array.isArray(versions)) continue;
      for (const version of versions) {
        const cache = files.join(root, "cache");
        if (typeof version?.installPath !== "string") continue;
        const path = files.join(version.installPath);
        const parts = path.slice(cache.length + 1).split("/");
        if (
          !path.startsWith(`${cache}/`) ||
          parts.length !== 3 ||
          parts.some((part) => !/^[\w.-]+$/.test(part))
        )
          continue;
        let parent = root;
        let valid = true;
        for (const part of ["cache", ...parts]) {
          parent = files.join(parent, part);
          if (!(await isFolder(files, parent))) {
            valid = false;
            break;
          }
        }
        if (valid)
          for (const [name, command] of [
            ["skills", false],
            ["commands", true],
          ] as const)
            folders.push({
              path: files.join(path, name),
              shown: `~/.claude/plugins/cache/${parts.join("/")}/${name}`,
              command,
            });
      }
    }
  } catch {
    // A malformed manifest has no usable plugin locations.
  }
  return folders;
}

/** Check each ancestor so a linked configuration directory cannot expose files outside its source. */
async function nativeFolder(files: NativeFiles, path: string): Promise<boolean> {
  const parent = files.join(path, "..");
  if (parent === path) return true;
  return (await isFolder(files, path)) && (await nativeFolder(files, parent));
}

/** Whether a path is a folder of its own, not a link to one: its parent's listing says. */
async function isFolder(files: NativeFiles, path: string): Promise<boolean> {
  if (files.isFolder) return files.isFolder(path);
  const parent = files.join(path, "..");
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return ((await files.list(parent)) ?? []).some((e) => e.name === name && e.dir);
}

/** Read bounded regular files and record the folders shown in the skill browser. */
async function readTree(files: NativeFiles, root: string, includeAssets: boolean) {
  const text = new Map<string, string>();
  const assets = new Map<string, Uint8Array>();
  const folders: string[] = [];
  let size = 0;
  let modifiedAt = "";
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (depth > MAX_SKILL_DEPTH) return;
    for (const entry of (await files.list(dir)) ?? []) {
      if (entry.name.startsWith(".") || text.size + assets.size + folders.length >= MAX_SKILL_FILES) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.modifiedAt > modifiedAt) modifiedAt = entry.modifiedAt;
      if (entry.dir) {
        folders.push(path);
        await walk(files.join(dir, entry.name), path, depth + 1);
      } else if (entry.file && entry.size <= MAX_SKILL_FILE_BYTES && size + entry.size <= 8 * 1024 * 1024) {
        const bytes = await files.read(files.join(dir, entry.name), MAX_SKILL_FILE_BYTES);
        if (!bytes) continue;
        size += bytes.length;
        const content = asText(bytes, true);
        if (content === undefined) {
          if (includeAssets) assets.set(path, bytes);
        } else text.set(path, content);
      }
    }
  };
  await walk(root, "", 1);
  return { files: text, assets, folders, modifiedAt };
}

/** The facts in the harnesses' native memory: auto-memory files, the Codex store and instruction files. */
export async function findFacts(
  target: SyncTarget,
  harnesses: readonly SyncHarness[],
  projectInstructions: boolean,
  state: { stores: Record<string, string> },
): Promise<Fact[]> {
  const { files, home } = target;
  const out: Fact[] = [];
  const seenFiles = new Set<string>();
  const instructionFile = async (harness: SyncHarness, path: string, shown: string, kind: MemoryKind) => {
    if (seenFiles.has(path)) return;
    seenFiles.add(path);
    const text = asText(await files.read(path, MAX_TEXT_BYTES));
    if (text && ((kind === "project" && !shown.endsWith("CLAUDE.local.md")) || isShareable(text)))
      out.push(...factsOf(text, harness, shown, kind));
  };
  for (const harness of harnesses) {
    const l = NATIVE_LOCATIONS[harness];
    if (l.autoMemory) out.push(...(await claudeAutoMemory(files, home)));
    if (l.memoriesStore) out.push(...(await codexMemories(files, home, state)));
    for (const p of l.userInstructions)
      await instructionFile(harness, files.join(home, p), `~/${p}`, "preference");
    if (projectInstructions) {
      for (const w of target.workdirs)
        for (const p of l.projectInstructions)
          await instructionFile(harness, files.join(w.path, p), `${w.shown}/${p}`, "project");
    }
  }
  return out;
}

/** Claude Code's auto-memory: one memory per file, with its frontmatter's description and type. */
async function claudeAutoMemory(files: NativeFiles, home: string): Promise<Fact[]> {
  const out: Fact[] = [];
  const projects = files.join(home, ".claude", "projects");
  for (const project of (await files.list(projects)) ?? []) {
    if (!project.dir) continue;
    const dir = files.join(projects, project.name, "memory");
    for (const e of (await files.list(dir)) ?? []) {
      if (!e.file || !e.name.endsWith(".md") || e.name === "MEMORY.md") continue;
      const text = asText(await files.read(files.join(dir, e.name), MAX_TEXT_BYTES));
      if (!text) continue;
      if (!isShareable(text)) continue;
      const parsed = parseFrontmatter(text);
      const body = parsed.body.trim();
      if (body.length < MIN_FACT_LENGTH) continue;
      const description =
        typeof parsed.data.description === "string" && parsed.data.description
          ? parsed.data.description
          : firstLine(body);
      const type = typeof parsed.data.type === "string" ? parsed.data.type : "";
      out.push({
        harness: "claude-code",
        source: `~/.claude/projects/${project.name}/memory/${e.name}`,
        name: slug(e.name.slice(0, -3)) || slug(body),
        description: clip(description, 300),
        kind: CLAUDE_KINDS[type] ?? "reference",
        body,
        document: text,
      });
    }
  }
  return out;
}

/**
 * Codex's memories store (`~/.codex/memories_<n>.sqlite`): each thread's `raw_memory` in `stage1_outputs`, split into
 * facts. The file (and its write-ahead log) is copied out and read there; a store unchanged since the last run is
 * not read again.
 */
async function codexMemories(
  files: NativeFiles,
  home: string,
  state: { stores: Record<string, string> },
): Promise<Fact[]> {
  const out: Fact[] = [];
  const dir = files.join(home, ".codex");
  const entries = (await files.list(dir)) ?? [];
  for (const e of entries) {
    if (!e.file || !/^memories_\d+\.sqlite$/.test(e.name)) continue;
    const wal = entries.find((w) => w.name === `${e.name}-wal`);
    const stamp = `${e.size}:${e.modifiedAt}:${wal ? `${wal.size}:${wal.modifiedAt}` : ""}`;
    const shown = `~/.codex/${e.name}`;
    const storeKey = `${home}:${shown}`;
    if (state.stores[storeKey] === stamp) continue;
    const bytes = await files.read(files.join(dir, e.name), MAX_STORE_BYTES);
    if (!bytes) continue;
    const walBytes = wal ? await files.read(files.join(dir, wal.name), MAX_STORE_BYTES) : undefined;
    const tmp = mkdtempSync(join(tmpdir(), "turnpanel-codex-"));
    try {
      const copy = join(tmp, "memories.sqlite");
      writeFileSync(copy, bytes);
      if (walBytes) writeFileSync(`${copy}-wal`, walBytes);
      const rows = readForeignRows<{ thread_id: string; raw_memory: string }>(
        copy,
        "select thread_id, raw_memory from stage1_outputs order by source_updated_at",
      );
      for (const row of rows) {
        if (typeof row.raw_memory !== "string" || !isShareable(row.raw_memory)) continue;
        out.push(...factsOf(row.raw_memory, "codex", `${shown} (thread ${row.thread_id})`, "reference"));
      }
      state.stores[storeKey] = stamp;
    } catch {
      // A store of another shape, or one being written: the next run tries again.
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return out;
}

/**
 * The facts in a markdown text: each list item and each paragraph, with a code block kept with the fact before it.
 * Headings, frontmatter and comments are not facts.
 */
export function factsOf(text: string, harness: SyncHarness, source: string, kind: MemoryKind): Fact[] {
  const body = parseFrontmatter(text).body.replace(/<!--[\s\S]*?-->/g, "");
  const facts: string[] = [];
  let current: string[] = [];
  let fence = false;
  const flush = () => {
    const fact = current.join("\n").trim();
    if (fact) facts.push(fact);
    current = [];
  };
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      if (!fence && current.length === 0 && facts.length > 0) current = [facts.pop() as string];
      fence = !fence;
      current.push(line);
      if (!fence) flush();
      continue;
    }
    if (fence) {
      current.push(line);
      continue;
    }
    if (/^\s*#{1,6}\s/.test(line) || line.trim() === "" || /^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flush();
      continue;
    }
    if (/^([-*+]|\d+[.)])\s+/.test(line)) {
      flush();
      current.push(line.replace(/^([-*+]|\d+[.)])\s+/, ""));
      continue;
    }
    // A wrapped line goes on the fact it continues.
    if (current.length > 0) current[current.length - 1] += ` ${line.trim()}`;
    else current.push(line.trim());
  }
  flush();
  return facts
    .filter((f) => f.length >= MIN_FACT_LENGTH)
    .map((f) => ({
      harness,
      source,
      name: slug(f) || `${harness}-memory`,
      description: clip(firstLine(f), 300),
      kind,
      body: f,
      document: text,
    }));
}

/** Private harness knowledge only enters shared memory with an explicit document-level opt-in. */
function isShareable(text: string): boolean {
  return parseFrontmatter(text).data.shareable === true;
}

// -- helpers --------------------------------------------------------------------------------

function summarise(items: SyncItem[], trigger: SyncReport["trigger"]): SyncReport {
  const flagged = (i: SyncItem) => i.outcome === "conflict" || i.outcome === "secret";
  const imported = (i: SyncItem) => i.outcome === "imported" || i.outcome === "updated";
  const rank = (i: SyncItem) => (flagged(i) ? 0 : imported(i) ? 1 : 2);
  return {
    at: new Date().toISOString(),
    trigger,
    imported: items.filter(imported).length,
    exported: items.filter((i) => i.outcome === "exported").length,
    skipped: items.filter((i) => i.outcome === "skipped").length,
    flagged: items.filter(flagged).length,
    items: [...items].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_REPORT_ITEMS),
  };
}

function authorOf(actor: AuditRecordInput["actor"]): { person?: string } {
  return actor.type === "person" ? { person: actor.id } : {};
}

/** SKILL.md always names the skill as its folder does. */
export function withName(files: Map<string, string>, name: string): Map<string, string> {
  const md = files.get("SKILL.md") ?? "";
  const out = new Map(files);
  out.set(
    "SKILL.md",
    typeof parseFrontmatter(md).data.name === "string"
      ? md.replace(/^[ \t]*name:.*$/m, `name: ${name}`)
      : md.replace(/^---[ \t]*\r?\n/, `---\nname: ${name}\n`),
  );
  return out;
}

function asText(bytes: Uint8Array | undefined, preserveLineEndings = false): string | undefined {
  if (!bytes || Buffer.from(bytes).includes(0)) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return preserveLineEndings ? text : text.replace(/\r\n/g, "\n");
  } catch {
    return undefined;
  }
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

function filesHash(files: ReadonlyMap<string, string>): string {
  return sha(
    [...files]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, t]) => `${p}\0${t}`)
      .join("\0\0"),
  );
}

/** Text compared for duplicates: lowercase, without markdown marks, single spaces. */
export function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[*_`#>]/g, "")
    .replace(/^\s*([-+]|\d+[.)])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A memory name from text: its first few words, lowercase and joined by hyphens. */
function slug(text: string): string {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.slice(0, 6).join("-").slice(0, 60).replace(/-+$/, "");
}

function freeName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) {
    const candidate = `${name.slice(0, 70)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function firstLine(text: string): string {
  return (text.split("\n").find((l) => l.trim() !== "") ?? "").replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
