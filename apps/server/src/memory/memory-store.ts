import { createHash } from "node:crypto";
import {
  existsSync,
  type FSWatcher,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ApiError, type AuditRecordInput, memoryTools } from "@turnpanel/api";
import { parseFrontmatter, serializeFrontmatter } from "../files/frontmatter.js";
import { applyEdit, type TextEdit } from "../files/text-edit.js";
import type { AuditRecorder } from "../registry/registry.js";
import { mkdirShared, shareInSpace } from "../spaces/shared-files.js";
import type { Database } from "../storage/database.js";
import { watchPath } from "../storage/watch-path.js";
import { EMBEDDING_DIMENSION, type Embedder } from "./embedder.js";
import { quarantineFile } from "./quarantine.js";
import { findSecret, refuseSecrets, type SecretValues } from "./secret-check.js";

export interface MemoryStoreDeps {
  spaceId: string;
  /** The space folder on the host (what the VM sees as /space). */
  folder: string;
  db: Database;
  /** A getter so the model manager can swap in a real embedding model later. */
  embedder: () => Embedder;
  secrets?: SecretValues;
  /** Used for events the watcher produces; tool calls audit through their call context. */
  audit?: AuditRecorder;
  debounceMs?: number;
  /** L2 distance above which a vector match is ignored (unit vectors: 1.3 is a cosine of about 0.15). */
  maxDistance?: number;
}

export interface SyncReport {
  changed: string[];
  removed: string[];
  quarantined: string[];
}

export interface MemoryFile extends MemorySummary {
  body: string;
  text: string;
}

interface IndexRow {
  path: string;
  name: string;
  description: string | null;
  kind: string;
  pinned: number;
  content_hash: string;
  workdir: string | null;
}

type MemoryKind = memoryTools.MemoryKind;
type MemorySummary = memoryTools.MemorySummary;
const { MEMORY_KINDS, memoryName } = memoryTools;

const INDEX_FILE = "MEMORY.md";
const RRF_K = 60;
const CANDIDATES = 50;
const EMBEDDER_SETTING = "memory_embedder";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * One space's memory: the files in `<folder>/memory/` are the truth, `memory_index`,
 * `memory_fts` and `memory_vectors` are rebuilt from them whenever they change.
 */
export class MemoryStore {
  private readonly dir: string;
  private readonly archiveDir: string;
  private queue: Promise<unknown> = Promise.resolve();
  private watcher: FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private poll: NodeJS.Timeout | undefined;
  /** Each memory's `source`, read on every sync pass, for summaries built from the index. */
  private readonly sources = new Map<string, string>();

  constructor(private readonly deps: MemoryStoreDeps) {
    this.dir = join(deps.folder, "memory");
    this.archiveDir = join(this.dir, "archive");
    mkdirShared(this.dir, deps.folder);
  }

  // -- reading ------------------------------------------------------------------------------

  list(): MemorySummary[] {
    return this.deps.db
      .all<IndexRow>("select * from memory_index order by pinned desc, name")
      .map((r) => this.summary(r));
  }

  read(name: string): MemoryFile {
    const parsedName = memoryName.safeParse(name);
    const file = join(this.dir, `${name}.md`);
    if (!parsedName.success || !existsSync(file)) {
      throw new ApiError("not_found", `There is no memory called ${name}. Use memory.search to find one.`);
    }
    const text = readFileSync(file, "utf8");
    const row = this.deps.db.get<IndexRow>("select * from memory_index where path = ?", [
      `memory/${name}.md`,
    ]);
    const parsed = parseFrontmatter(text);
    const summary = row ? this.summary(row) : this.summaryFromFile(name, parsed.data, parsed.body);
    return { ...summary, body: parsed.body, text };
  }

  /** Only inject content already checked by the indexer, even during external edits. */
  indexedBody(name: string): string | undefined {
    const path = `memory/${name}.md`;
    const row = this.deps.db.get<IndexRow>("select * from memory_index where path = ?", [path]);
    if (!row) return undefined;
    const file = join(this.deps.folder, path);
    if (!existsSync(file)) return undefined;
    const text = readFileSync(file, "utf8");
    return row.content_hash === sha(text) ? parseFrontmatter(text).body : undefined;
  }

  pinned(): { path: string; name: string; text: string }[] {
    return this.deps.db
      .all<IndexRow>("select * from memory_index where pinned = 1 order by name")
      .map((r) => ({ path: `/space/${r.path}`, name: r.name, text: this.readBody(r.path) }));
  }

  /** The text of MEMORY.md, for context.get. */
  indexText(): string {
    const file = join(this.dir, INDEX_FILE);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  // -- searching ----------------------------------------------------------------------------

  /**
   * Keyword matches (FTS5, bm25) and vector neighbours (sqlite-vec KNN) merged by reciprocal
   * rank fusion; pinned memories come first among the matches.
   */
  async search(query: string, limit = 8, workdir?: string, semantic = true): Promise<MemorySummary[]> {
    await this.idle();
    const q = query.trim();
    const db = this.deps.db;
    const scope = workdir ? " and (workdir is null or workdir = ?)" : "";
    const scopeParams = workdir ? [workdir] : [];
    if (!q)
      return db
        .all<IndexRow>(`select * from memory_index where 1=1${scope} order by pinned desc, name limit ?`, [
          ...scopeParams,
          limit,
        ])
        .map((row) => this.summary(row));
    const score = new Map<string, number>();
    const bump = (path: string, rank: number) => score.set(path, (score.get(path) ?? 0) + 1 / (RRF_K + rank));

    const words = q.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.length > 0) {
      const expr = words.map((w) => `"${w}"*`).join(" OR ");
      const rows = db.all<{ path: string }>(
        `select path from memory_fts where memory_fts match ?${
          workdir ? ` and path in (select path from memory_index where 1=1${scope})` : ""
        }
        order by bm25(memory_fts, 0, 5, 3, 1) limit ?`,
        [expr, ...scopeParams, CANDIDATES],
      );
      for (const [i, r] of rows.entries()) bump(r.path, i);
    }

    const [vector] = !semantic
      ? []
      : await this.deps
          .embedder()
          .embed([q])
          .catch(() => []);
    if (vector) {
      const rows = db.all<{ path: string; distance: number }>(
        `select path, distance from memory_vectors where embedding match ? and k = ?${
          workdir ? ` and path in (select path from memory_index where 1=1${scope})` : ""
        } order by distance`,
        [new Uint8Array(vector.buffer), CANDIDATES, ...scopeParams],
      );
      const max = this.deps.maxDistance ?? 1.3;
      for (const [i, r] of rows.filter((x) => x.distance <= max).entries()) bump(r.path, i);
    }

    const rows = [...score.keys()]
      .map((p) => db.get<IndexRow>("select * from memory_index where path = ?", [p]))
      .filter((r): r is IndexRow => r !== undefined);
    rows.sort((a, b) => b.pinned - a.pinned || (score.get(b.path) ?? 0) - (score.get(a.path) ?? 0));
    return rows.slice(0, limit).map((r) => this.summary(r));
  }

  // -- writing ------------------------------------------------------------------------------

  async save(input: {
    name: string;
    description?: string | undefined;
    kind?: MemoryKind | undefined;
    pinned?: boolean | undefined;
    body?: string | undefined;
    edit?: TextEdit | undefined;
    expectedContent?: string | null;
    automatic?: boolean;
    workdir?: string;
    /** Where a memory brought in from a harness came from (memory-and-skills.md section 10). */
    source?: string | undefined;
  }): Promise<{ memory: MemorySummary; created: boolean }> {
    const file = join(this.dir, `${input.name}.md`);
    const existing = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (input.expectedContent !== undefined && (existing ?? null) !== input.expectedContent)
      throw new ApiError("conflict", "The memory changed during review.");
    if (input.automatic && this.blocksAutomaticSave(input.name))
      throw new ApiError("conflict", "This memory was archived or forgotten.");
    const managed = input.automatic && (existing === undefined || this.managed(input.name, existing));
    let text: string;
    if (input.body !== undefined) {
      const was = existing ? parseFrontmatter(existing).data : {};
      const description = input.description ?? (was.description as string | undefined);
      if (!description) {
        throw new ApiError(
          "invalid_input",
          "A new memory needs a description: one line saying what it is for.",
        );
      }
      text = serializeFrontmatter(
        {
          name: input.name,
          description,
          kind: input.kind ?? asKind(was.kind) ?? "reference",
          pinned: input.pinned ?? was.pinned === true,
          ...(typeof was.workdir === "string"
            ? { workdir: was.workdir }
            : !existing && input.workdir
              ? { workdir: input.workdir }
              : {}),
          ...(input.source
            ? { source: input.source }
            : typeof was.source === "string"
              ? { source: was.source }
              : {}),
        },
        input.body,
      );
    } else if (input.edit && (input.edit.old !== undefined || input.edit.patch !== undefined)) {
      if (existing === undefined) {
        throw new ApiError(
          "not_found",
          `There is no memory called ${input.name} to edit. Send \`body\` to create it.`,
        );
      }
      text = applyEdit(existing, input.edit);
      text = this.withFrontmatterOverrides(text, input);
    } else if (existing !== undefined) {
      // Only metadata changed.
      text = this.withFrontmatterOverrides(existing, input);
    } else {
      throw new ApiError(
        "invalid_input",
        "Send `body` to create a memory, or `old` and `new` (or `patch`) to edit one.",
      );
    }
    refuseSecrets(text, `The memory ${input.name}`, this.deps.secrets);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, text);
    shareInSpace(tmp);
    renameSync(tmp, file);
    await this.sync({ silent: true });
    if (managed)
      this.deps.db.run("update memory_index set managed = 1 where path = ? and content_hash = ?", [
        `memory/${input.name}.md`,
        sha(text),
      ]);
    return { memory: this.read(input.name), created: existing === undefined };
  }

  /** A maintenance decision must still match the file on disk, even ahead of the watcher. */
  managed(name: string, text: string): boolean {
    return !!this.deps.db.get(
      "select 1 from memory_index where path = ? and managed = 1 and content_hash = ? and pinned = 0",
      [`memory/${name}.md`, sha(text)],
    );
  }

  async forget(name: string, opts: { archived?: boolean | undefined } = {}): Promise<void> {
    const dir = opts.archived ? this.archiveDir : this.dir;
    if (!memoryName.safeParse(name).success || !existsSync(join(dir, `${name}.md`))) {
      throw new ApiError("not_found", `There is no memory called ${name}. Use memory.list to see them.`);
    }
    unlinkSync(join(dir, `${name}.md`));
    this.deps.db.transaction(() => {
      this.deps.db.run("delete from memory_revisions where name = ?", [name]);
      this.deps.db.run(
        "insert into memory_forgotten (name, forgotten_at) values (?, ?) on conflict(name) do update set forgotten_at = excluded.forgotten_at",
        [name, Date.now()],
      );
    });
    await this.sync({ silent: true });
  }

  revisions(name: string, limit: number): { savedAt: string; content: string }[] {
    const secrets = this.deps.secrets?.() ?? [];
    return this.deps.db
      .all<{ savedAt: string; content: string }>(
        "select saved_at as savedAt, content from memory_revisions where name = ? order by id desc limit ?",
        [name, limit],
      )
      .filter((revision) => !findSecret(revision.content, secrets));
  }

  /** A curator must preserve archived and explicitly forgotten names. */
  blocksAutomaticSave(name: string): boolean {
    return (
      existsSync(join(this.archiveDir, `${name}.md`)) ||
      (!existsSync(join(this.dir, `${name}.md`)) &&
        Boolean(this.deps.db.get("select 1 from memory_forgotten where name = ?", [name])))
    );
  }

  /** The memories with their text: the live ones (pinned first), or the archive (by name). */
  entries(archived: boolean): memoryTools.MemoryEntry[] {
    const dir = archived ? this.archiveDir : this.dir;
    if (!existsSync(dir)) return [];
    const out: memoryTools.MemoryEntry[] = [];
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".md") || (!archived && entry === INDEX_FILE)) continue;
      const name = entry.slice(0, -3);
      if (!memoryName.safeParse(name).success) continue;
      const parsed = parseFrontmatter(readFileSync(join(dir, entry), "utf8"));
      const summary = this.summaryFromFile(name, parsed.data, parsed.body);
      out.push({
        ...summary,
        path: archived ? `/space/memory/archive/${entry}` : summary.path,
        body: parsed.body.trim(),
        archived,
      });
    }
    return out.sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name));
  }

  archivedCount(): number {
    return this.entries(true).length;
  }

  /** Moves a memory out of the index into `memory/archive/`. Pinned goes with it, so a restore is whole. */
  async archive(name: string): Promise<void> {
    const from = join(this.dir, `${name}.md`);
    if (!memoryName.safeParse(name).success || !existsSync(from)) {
      throw new ApiError("not_found", `There is no memory called ${name}. Use memory.list to see them.`);
    }
    mkdirShared(this.archiveDir, this.deps.folder);
    const to = join(this.archiveDir, `${name}.md`);
    if (existsSync(to)) {
      throw new ApiError(
        "conflict",
        `The archive already has a memory called ${name}. Delete that one first.`,
      );
    }
    renameSync(from, to);
    await this.sync({ silent: true });
  }

  async restore(name: string): Promise<{ memory: MemorySummary }> {
    const from = join(this.archiveDir, `${name}.md`);
    if (!memoryName.safeParse(name).success || !existsSync(from)) {
      throw new ApiError("not_found", `There is no archived memory called ${name}.`);
    }
    const to = join(this.dir, `${name}.md`);
    if (existsSync(to)) {
      throw new ApiError("conflict", `A memory called ${name} exists now. Rename or forget it first.`);
    }
    renameSync(from, to);
    await this.sync({ silent: true });
    return { memory: this.read(name) };
  }

  // -- the post-write step ------------------------------------------------------------------

  /** Brings the index in step with the files. Calls are queued so two never overlap. */
  sync(opts: { silent?: boolean } = {}): Promise<SyncReport> {
    const run = this.queue.then(() => this.doSync(opts));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Resolves when every queued sync has finished. */
  async idle(): Promise<void> {
    await this.queue;
  }

  /** Index the existing files, then watch the folder for changes (debounced). */
  async startWatching(): Promise<void> {
    if (this.watcher) return;
    const delay = this.deps.debounceMs ?? 300;
    this.watcher = watch(watchPath(this.dir), (_event, name) => {
      if (name === INDEX_FILE || (name && !name.endsWith(".md"))) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.sync().catch(() => undefined);
      }, delay);
    });
    // A watcher error (the folder was removed) must not crash the server; the next start re-syncs.
    this.watcher.on("error", () => undefined);
    // A backstop: file watchers can drop events (network folders, some platforms), and the hash check makes a pass cheap.
    this.poll = setInterval(() => {
      this.sync().catch(() => undefined);
    }, 30_000);
    this.poll.unref();
    // Watch first, then index, so a change made in between is seen by one or the other.
    await this.sync();
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.watcher?.close();
    this.watcher = undefined;
    await this.idle();
  }

  private async doSync(opts: { silent?: boolean }): Promise<SyncReport> {
    const { db } = this.deps;
    const embedder = this.deps.embedder();
    if (embedder.dimension !== EMBEDDING_DIMENSION) {
      throw new Error(
        `The embedder ${embedder.id} produces ${embedder.dimension} dimensions but memory_vectors holds ${EMBEDDING_DIMENSION}. Add a migration that recreates the table first.`,
      );
    }
    const secrets = this.deps.secrets?.() ?? [];
    const report: SyncReport = { changed: [], removed: [], quarantined: [] };
    const stored = db.get<{ value: string }>("select value from space_settings where key = ?", [
      EMBEDDER_SETTING,
    ]);
    const reembed = stored?.value !== JSON.stringify(embedder.id);

    const rows = new Map(db.all<IndexRow>("select * from memory_index").map((r) => [r.path, r]));
    const haveVector = new Set(
      db.all<{ path: string }>("select path from memory_vectors").map((r) => r.path),
    );
    const seen = new Set<string>();

    for (const entry of readdirSync(this.dir)) {
      if (!entry.endsWith(".md") || entry === INDEX_FILE) continue;
      const path = `memory/${entry}`;
      const file = join(this.dir, entry);
      const text = readFileSync(file, "utf8");
      const hash = sha(text);
      const row = rows.get(path);
      const source = parseFrontmatter(text).data.source;
      if (typeof source === "string" && source) this.sources.set(path, source);
      else this.sources.delete(path);
      const secret = findSecret(text, secrets);
      if (secret) {
        quarantineFile(this.deps.folder, file, `memory-${entry}`);
        this.dropRow(path);
        report.quarantined.push(path);
        seen.add(path);
        this.record(opts, "memory.saved", path, "failure", { reason: "secret_detected", pattern: secret });
        continue;
      }
      seen.add(path);
      const revision = db.get<{ content_hash: string }>(
        "select content_hash from memory_revisions where name = ? order by id desc limit 1",
        [entry.slice(0, -3)],
      );
      if (row?.content_hash === hash && haveVector.has(path) && !reembed && revision?.content_hash === hash)
        continue;

      const name = entry.slice(0, -3);
      const parsed = parseFrontmatter(text);
      const summary = this.summaryFromFile(name, parsed.data, parsed.body);
      let vector: Float32Array | undefined;
      try {
        [vector] = await embedder.embed([`${summary.name}\n${summary.description}\n${parsed.body}`]);
      } catch {
        // Leave the vector out; the next sync retries because the vector is missing.
      }
      const contentChanged = row?.content_hash !== hash;
      if (!existsSync(file) || readFileSync(file, "utf8") !== text) continue;
      db.transaction(() => {
        if (revision?.content_hash !== hash)
          db.run("insert into memory_revisions (name, content_hash, saved_at, content) values (?, ?, ?, ?)", [
            name,
            hash,
            new Date().toISOString(),
            text,
          ]);
        db.run(
          `insert into memory_index (path, name, description, kind, pinned, updated_at, content_hash, workdir)
           values (?, ?, ?, ?, ?, ?, ?, ?)
           on conflict (path) do update set name = excluded.name, description = excluded.description,
             kind = excluded.kind, pinned = excluded.pinned, updated_at = excluded.updated_at,
             managed = case when content_hash = excluded.content_hash then managed else 0 end,
             content_hash = excluded.content_hash, workdir = excluded.workdir`,
          [
            path,
            summary.name,
            summary.description,
            summary.kind,
            summary.pinned ? 1 : 0,
            new Date().toISOString(),
            hash,
            typeof parsed.data.workdir === "string" ? parsed.data.workdir : null,
          ],
        );
        db.run("delete from memory_fts where path = ?", [path]);
        db.run("insert into memory_fts (path, name, description, body) values (?, ?, ?, ?)", [
          path,
          summary.name,
          summary.description,
          parsed.body,
        ]);
        db.run("delete from memory_vectors where path = ?", [path]);
        if (vector) {
          db.run("insert into memory_vectors (path, embedding) values (?, ?)", [
            path,
            new Uint8Array(vector.buffer),
          ]);
        }
      });
      if (contentChanged) {
        report.changed.push(path);
        this.record(opts, "memory.saved", path, "success", { name: summary.name, via: "watcher" });
      }
    }

    for (const path of rows.keys()) {
      if (seen.has(path)) continue;
      this.dropRow(path);
      report.removed.push(path);
      this.record(opts, "memory.forgotten", path, "success", { via: "watcher" });
    }

    db.run(
      "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
      [EMBEDDER_SETTING, JSON.stringify(embedder.id)],
    );
    this.writeIndexFile();
    return report;
  }

  // -- internals ----------------------------------------------------------------------------

  private dropRow(path: string): void {
    const { db } = this.deps;
    this.sources.delete(path);
    db.transaction(() => {
      db.run("delete from memory_index where path = ?", [path]);
      db.run("delete from memory_fts where path = ?", [path]);
      db.run("delete from memory_vectors where path = ?", [path]);
    });
  }

  /** MEMORY.md is derived: one line per memory. Written only when it differs, so watching never loops. */
  private writeIndexFile(): void {
    const lines = this.deps.db
      .all<IndexRow>("select * from memory_index order by name")
      .map((r) => `- [${r.name}](${r.name}.md): ${oneLine(r.description ?? "")}`);
    const text = lines.length ? `${lines.join("\n")}\n` : "";
    const file = join(this.dir, INDEX_FILE);
    const current = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (current !== text) {
      writeFileSync(file, text);
      shareInSpace(file);
    }
  }

  private record(
    opts: { silent?: boolean },
    action: "memory.saved" | "memory.forgotten",
    path: string,
    outcome: "success" | "failure",
    details: Record<string, unknown>,
  ): void {
    if (opts.silent && outcome === "success") return;
    const input: AuditRecordInput = {
      actor: { type: "system", id: "memory-watcher" },
      action,
      outcome,
      target: { type: "memory", name: path, space: this.deps.spaceId },
      context: { space: this.deps.spaceId },
      details,
    };
    this.deps.audit?.record(input);
  }

  private withFrontmatterOverrides(
    text: string,
    input: {
      description?: string | undefined;
      kind?: MemoryKind | undefined;
      pinned?: boolean | undefined;
      name: string;
    },
  ): string {
    const parsed = parseFrontmatter(text);
    const data = parsed.hasFrontmatter ? { ...parsed.data } : {};
    const meta = this.summaryFromFile(input.name, data, parsed.body);
    return serializeFrontmatter(
      {
        ...data,
        name: input.name,
        description: input.description ?? meta.description,
        kind: input.kind ?? meta.kind,
        pinned: input.pinned ?? meta.pinned,
      },
      parsed.body,
    );
  }

  private summary(r: IndexRow): MemorySummary {
    return {
      name: r.name,
      description: r.description ?? "",
      kind: asKind(r.kind) ?? "reference",
      pinned: r.pinned === 1,
      path: `/space/${r.path}`,
      ...(this.sources.has(r.path) ? { source: this.sources.get(r.path) as string } : {}),
    };
  }

  private summaryFromFile(name: string, data: Record<string, string | boolean>, body: string): MemorySummary {
    const firstLine = body.split("\n").find((l) => l.trim() !== "") ?? "";
    return {
      name,
      description: oneLine(
        typeof data.description === "string" && data.description ? data.description : firstLine,
      ).slice(0, 300),
      kind: asKind(data.kind) ?? "reference",
      pinned: data.pinned === true,
      path: `/space/memory/${name}.md`,
      ...(typeof data.source === "string" && data.source ? { source: data.source } : {}),
    };
  }

  private readBody(path: string): string {
    const file = join(this.deps.folder, path);
    return existsSync(file) ? parseFrontmatter(readFileSync(file, "utf8")).body : "";
  }
}

function asKind(value: unknown): MemoryKind | undefined {
  return MEMORY_KINDS.find((k) => k === value);
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
