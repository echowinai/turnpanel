import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  type FSWatcher,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { ApiError, type AuditRecordInput, newId, skillTools } from "@turnpanel/api";
import { ChangedPath, holdDir, NOFOLLOW, removeTree } from "../files/beneath.js";
import { parseFrontmatter } from "../files/frontmatter.js";
import { applyEdit, type TextEdit } from "../files/text-edit.js";
import { quarantineFile } from "../memory/quarantine.js";
import { findSecret, refuseSecrets, type SecretValues } from "../memory/secret-check.js";
import type { AuditRecorder } from "../registry/registry.js";
import { mkdirShared, shareInSpace } from "../spaces/shared-files.js";
import type { Database } from "../storage/database.js";
import { watchPath } from "../storage/watch-path.js";
import { builtinSkills } from "./builtin.js";

type ReviewPolicy = skillTools.ReviewPolicy;
type RevisionSummary = skillTools.RevisionSummary;
const { skillName } = skillTools;

export interface SkillStoreDeps {
  spaceId: string;
  /** The space folder on the host (what the VM sees as /space). */
  folder: string;
  db: Database;
  secrets?: SecretValues;
  /** For events the watcher produces; tool calls audit through their call context. */
  audit?: AuditRecorder;
  /** The space-wide review policy for skills that have none of their own. Default: apply. */
  defaultPolicy?: () => ReviewPolicy;
  debounceMs?: number;
}

/** Who made a change (data-schemas.md §3: person, harness, job). */
export interface RevisionAuthor {
  person?: string | undefined;
  harness?: string | undefined;
  job?: string | undefined;
  via?: string | undefined;
  /** Where the files came from, for a skill brought in from a harness's own folder. */
  source?: string | undefined;
}

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  thirdParty: boolean;
  imported: boolean;
  triggers: string[];
  fileCount: number;
  scripts: string[];
  scriptWarning: string | null;
  selfEvolving: boolean;
  selfEvolvingLocked: string | null;
  modifiedAt: string;
  readOnly: boolean;
}

export interface SkillEditInput extends TextEdit {
  skill: string;
  path: string;
  content?: string | undefined;
  expectedContent?: string | null | undefined;
  delete?: boolean | undefined;
}

interface FileChange {
  path: string;
  before: string | null;
  after: string | null;
}

/** What the `patch` column holds: the files a revision touched, with their text before and after. */
interface RevisionPatch {
  format: "files-v1";
  files: FileChange[];
}

interface SkillRow {
  id: string;
  name: string;
  path: string;
  current_revision: number;
  review_policy: ReviewPolicy;
}

interface RevisionRow {
  id: string;
  skill_id: string;
  revision: number;
  status: "applied" | "proposed" | "rejected";
  author: string;
  created_at: string;
  patch: string;
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 200;
const MAX_DEPTH = 6;
const THIRD_PARTY_MARKER = ".third-party";
const IMPORTED_MARKER = ".imported";
const BUILTIN_MARKER = ".builtin";
const MAX_TRIGGERS = 24;

/**
 * Agent Skills folders under `<folder>/skills/`. Every change is a revision (`skill_revisions`);
 * the files stay the truth for what is current, the revisions record how they got there.
 */
export class SkillStore {
  private readonly dir: string;
  private watcher: FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private poll: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SkillStoreDeps) {
    this.dir = join(deps.folder, "skills");
    mkdirShared(this.dir, deps.folder);
    this.seedBuiltins();
  }

  /**
   * Writes the skills TurnPanel ships (`build-apps`) into the space, and rewrites them when the shipped text is
   * newer, so every harness finds them where it finds the space's own skills. They are read-only to `skills.edit`.
   */
  private seedBuiltins(): void {
    for (const skill of builtinSkills()) {
      const folder = join(this.dir, skill.name);
      const changes: FileChange[] = [];
      for (const [path, after] of skill.files) {
        const before = this.readText(skill.name, path);
        if (before !== after) changes.push({ path, before, after });
      }
      if (changes.length === 0 && existsSync(join(folder, BUILTIN_MARKER))) continue;
      mkdirShared(folder, this.deps.folder);
      writeFileSync(join(folder, BUILTIN_MARKER), "Shipped with TurnPanel; restored on start.\n");
      shareInSpace(join(folder, BUILTIN_MARKER));
      if (changes.length === 0) continue;
      // The files on disk may differ from what the revisions record (an edit made by hand); the shipped text wins.
      this.record(this.ensureRow(skill.name), changes, { via: "builtin" }, "applied");
    }
  }

  // -- reading ------------------------------------------------------------------------------

  list(): SkillInfo[] {
    const out: SkillInfo[] = [];
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const info = this.info(entry.name);
      if (info) out.push(info);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  find(query: string, limit = 20, offset = 0): SkillInfo[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const all = this.list();
    if (words.length === 0) return all.slice(offset, offset + limit);
    return all
      .map((s) => {
        const name = s.name.toLowerCase();
        const desc = s.description.toLowerCase();
        const score = words.reduce((n, w) => n + (name.includes(w) ? 3 : 0) + (desc.includes(w) ? 1 : 0), 0);
        return { s, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name))
      .slice(offset, offset + limit)
      .map((x) => x.s);
  }

  use(name: string): SkillInfo & { instructions: string; files: string[] } {
    const info = this.info(name);
    if (!info)
      throw new ApiError("not_found", `There is no skill called ${name}. Use skills.find to look for one.`);
    const instructions = readFileSync(join(this.dir, name, "SKILL.md"), "utf8");
    const files = this.entries(name)
      .filter((entry) => !entry.folder)
      .map((entry) => entry.path)
      .sort();
    return { ...info, instructions, files };
  }

  entries(name: string): { path: string; folder: boolean; modifiedAt: string }[] {
    const root = join(this.dir, name);
    const entries: { path: string; folder: boolean; modifiedAt: string }[] = [];
    const walk = (dir: string, prefix: string) => {
      if (!existsSync(dir) || prefix.split("/").length > MAX_DEPTH) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entries.length >= MAX_FILES) continue;
        const path = `${prefix}${entry.name}`;
        if (entry.isFile() || entry.isDirectory()) {
          try {
            entries.push({
              path,
              folder: entry.isDirectory(),
              modifiedAt: lstatSync(join(dir, entry.name)).mtime.toISOString(),
            });
          } catch {
            continue;
          }
        }
        if (entry.isDirectory()) walk(join(dir, entry.name), `${path}/`);
      }
    };
    if (existsSync(root) && lstatSync(root).isDirectory()) walk(root, "");
    return entries;
  }

  archiveFiles(name: string): Map<string, { data: Buffer; mode: number }> {
    const files = new Map<string, { data: Buffer; mode: number }>();
    let bytes = 0;
    for (const entry of this.entries(name)) {
      if (entry.folder) continue;
      const path = join(this.dir, name, entry.path);
      const dir = holdDir(this.dir, dirname(path));
      let fd: number | undefined;
      try {
        fd = openSync(
          dir.path(posix.basename(entry.path)),
          constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW,
        );
        const stat = fstatSync(fd);
        if (!stat.isFile())
          throw new ApiError("conflict", "A skill file changed while it was being exported.");
        bytes += stat.size;
        if (bytes > 8 * 1024 * 1024)
          throw new ApiError("quota_exceeded", "A skill archive can contain up to 8 MiB of files.");
        const data = Buffer.alloc(stat.size);
        if (readSync(fd, data) !== data.length)
          throw new ApiError("conflict", "A skill file changed while it was being exported.");
        files.set(entry.path, { data, mode: stat.mode });
      } finally {
        if (fd !== undefined) closeSync(fd);
        dir.close();
      }
    }
    if (!files.has("SKILL.md")) throw new ApiError("not_found", `There is no skill called ${name}.`);
    return files;
  }

  /** A skill's revisions, newest first, with the number of the one the files are at. */
  currentRevision(skill: string): number {
    return this.row(skill)?.current_revision ?? 0;
  }

  history(skill: string): { items: RevisionSummary[]; current: number } {
    if (!existsSync(join(this.dir, skill, "SKILL.md")) && !this.row(skill))
      throw new ApiError("not_found", `There is no skill called ${skill}.`);
    return {
      items: this.revisions({ skill }).reverse(),
      current: this.row(skill)?.current_revision ?? 0,
    };
  }

  removeFolder(name: string, path: string, author: RevisionAuthor): RevisionSummary {
    this.refuseBuiltin(name);
    const rel = this.relPath(path);
    if (rel === "SKILL.md" || !this.info(name))
      throw new ApiError("invalid_input", "Choose a folder within an existing skill.");
    const root = join(this.dir, name);
    const folder = join(root, rel);
    const parent = holdDir(this.dir, dirname(folder));
    try {
      const leaf = posix.basename(rel);
      const entry = parent.path(leaf);
      if (!lstatSync(entry).isDirectory()) throw new ApiError("invalid_input", "Choose a regular folder.");
      const changes = [...this.snapshot(entry)].map(([file, before]) => ({
        path: `${rel}/${file}`,
        before,
        after: null,
      }));
      removeTree(parent, leaf);
      return this.record(this.ensureRow(name), changes, author, "applied", { write: false });
    } finally {
      parent.close();
    }
  }

  /** Deletes the skill's folder. The sync that follows records the removal as a last revision. */
  remove(skill: string, author: RevisionAuthor): void {
    const folder = join(this.dir, skill);
    if (!existsSync(folder)) throw new ApiError("not_found", `There is no skill called ${skill}.`);
    this.refuseBuiltin(skill);
    const row = this.ensureRow(skill);
    const files = [...this.snapshot(folder)].map(([path, before]) => ({ path, before, after: null }));
    rmSync(folder, { recursive: true, force: true });
    if (files.length > 0) this.record(row, files, author, "applied", { write: false });
  }

  /** Whether agents' changes apply at once. A skill nobody has reviewed always waits. */
  selfEvolving(skill: string): { value: boolean; locked: string | null } {
    const third = existsSync(join(this.dir, skill, THIRD_PARTY_MARKER));
    if (third)
      return { value: false, locked: "Changes wait for review until someone here has read this skill." };
    return { value: (this.row(skill)?.review_policy ?? this.policy()) === "apply", locked: null };
  }

  revisions(
    filter: {
      skill?: string | undefined;
      status?: RevisionRow["status"] | undefined;
      preview?: boolean;
    } = {},
  ): RevisionSummary[] {
    const rows = this.deps.db.all<RevisionRow & { skill_name: string }>(
      `select r.*, s.name as skill_name from skill_revisions r join skills s on s.id = r.skill_id
       where (? is null or s.name = ?) and (? is null or r.status = ?)
       order by r.created_at, r.revision`,
      [filter.skill ?? null, filter.skill ?? null, filter.status ?? null, filter.status ?? null],
    );
    return rows.map((r) => this.summary(r, r.skill_name, filter.preview));
  }

  /** The text of a skill's files as of an applied revision, for comparing or rolling back. */
  stateAt(skill: string, revision: number): Map<string, string> {
    const row = this.row(skill);
    return row ? this.replay(row.id, revision) : new Map();
  }

  // -- writing ------------------------------------------------------------------------------

  /**
   * One call is one revision, all or nothing. `direct` is a person acting in the UI, whose changes
   * always apply; everyone else follows the skill's review policy.
   */
  edit(
    input: SkillEditInput,
    author: RevisionAuthor,
    opts: { direct?: boolean; propose?: boolean } = {},
  ): RevisionSummary {
    const name = skillName.parse(input.skill);
    const rel = this.relPath(input.path);
    this.refuseBuiltin(name);
    const before = this.readText(name, rel);

    if (input.expectedContent !== undefined && input.expectedContent !== before) {
      throw new ApiError("conflict", `${rel} changed on disk. Reload it before saving.`);
    }

    let after: string | null;
    if (input.delete) {
      if (before === null)
        throw new ApiError("not_found", `${rel} doesn't exist in ${name}, so there is nothing to delete.`);
      if (rel === "SKILL.md") {
        throw new ApiError(
          "invalid_input",
          "A skill needs its SKILL.md. Delete the whole skill from the space's files instead.",
        );
      }
      after = null;
    } else if (input.content !== undefined) {
      after = input.content;
    } else {
      if (before === null) {
        throw new ApiError("not_found", `${rel} doesn't exist in ${name}. Send \`content\` to create it.`);
      }
      after = applyEdit(before, input);
    }

    if (after !== null) {
      if (Buffer.byteLength(after) > MAX_FILE_BYTES) {
        throw new ApiError(
          "quota_exceeded",
          `${rel} is over ${MAX_FILE_BYTES / 1024} KiB. Skill files should be small; put large data elsewhere.`,
        );
      }
      refuseSecrets(after, `The skill file ${name}/${rel}`, this.deps.secrets);
      if (rel === "SKILL.md") this.validateSkillMd(name, after);
    }
    if (before === after) throw new ApiError("invalid_input", "That edit changes nothing.");

    const row = this.ensureRow(name);
    const policy = opts.propose ? "propose" : opts.direct ? "apply" : (row.review_policy ?? this.policy());
    const changes: FileChange[] = [{ path: rel, before, after }];
    if (opts.propose) {
      const prior = this.deps.db.get<RevisionRow>(
        "select * from skill_revisions where skill_id = ? and status = 'proposed' and patch = ? limit 1",
        [row.id, JSON.stringify({ format: "files-v1", files: changes })],
      );
      if (prior) return this.summary(prior, name);
    }
    return this.record(row, changes, author, policy === "apply" ? "applied" : "proposed");
  }

  /** Applies a proposed revision if the text it touches is unchanged since it was proposed. */
  apply(revisionId: string): RevisionSummary {
    const r = this.revisionRow(revisionId);
    if (r.status !== "proposed") {
      throw new ApiError(
        "conflict",
        `Revision ${revisionId} is ${r.status}, not proposed, so it can't be applied.`,
      );
    }
    const skill = this.skillById(r.skill_id);
    const patch = JSON.parse(r.patch) as RevisionPatch;
    for (const c of patch.files) {
      const now = this.readText(skill.name, c.path);
      if (now !== c.before) {
        throw new ApiError(
          "conflict",
          `${skill.name}/${c.path} changed since this revision was proposed, so it can't be applied as written. Reject it and ask for a new proposal.`,
        );
      }
      if (c.after !== null)
        refuseSecrets(c.after, `The skill file ${skill.name}/${c.path}`, this.deps.secrets);
    }
    this.writeChanges(skill.name, patch.files);
    this.deps.db.run("update skill_revisions set status = 'applied' where id = ?", [r.id]);
    this.deps.db.run("update skills set current_revision = max(current_revision, ?) where id = ?", [
      r.revision,
      skill.id,
    ]);
    return this.summary({ ...r, status: "applied" }, skill.name);
  }

  reject(revisionId: string): RevisionSummary {
    const r = this.revisionRow(revisionId);
    if (r.status !== "proposed") {
      throw new ApiError(
        "conflict",
        `Revision ${revisionId} is ${r.status}, not proposed, so it can't be rejected.`,
      );
    }
    this.deps.db.run("update skill_revisions set status = 'rejected' where id = ?", [r.id]);
    return this.summary({ ...r, status: "rejected" }, this.skillById(r.skill_id).name);
  }

  /** Restores a skill's files to how they were at an applied revision, as a new revision. */
  rollback(skill: string, toRevision: number, author: RevisionAuthor): RevisionSummary {
    const row = this.row(skill);
    if (!row) throw new ApiError("not_found", `There is no skill called ${skill}.`);
    this.refuseBuiltin(skill);
    const target = this.replay(row.id, toRevision);
    const now = this.snapshot(join(this.dir, skill));
    const changes: FileChange[] = [];
    for (const path of new Set([...target.keys(), ...now.keys()])) {
      const before = now.get(path) ?? null;
      const after = target.get(path) ?? null;
      if (before !== after) changes.push({ path, before, after });
    }
    if (changes.length === 0)
      throw new ApiError("invalid_input", `${skill} already matches revision ${toRevision}.`);
    return this.record(row, changes, author, "applied");
  }

  setPolicy(skill: string, policy: ReviewPolicy): void {
    this.ensureRow(skillName.parse(skill));
    this.deps.db.run("update skills set review_policy = ? where name = ?", [policy, skill]);
  }

  /** Clears the third-party mark once a person in the space has reviewed the skill. */
  trust(skill: string): void {
    const marker = join(this.dir, skill, THIRD_PARTY_MARKER);
    if (!existsSync(join(this.dir, skill)))
      throw new ApiError("not_found", `There is no skill called ${skill}.`);
    rmSync(marker, { force: true });
  }

  /**
   * Adds skills from a folder on the host: one skill folder, a folder of skill folders, or an
   * extension package with a `skills/` folder. They stay marked third-party until `trust`.
   */
  install(from: string, author: RevisionAuthor, nameOverride?: string): string[] {
    if (!isAbsolute(from))
      throw new ApiError("invalid_input", "Give an absolute path to the folder to install from.");
    if (!existsSync(from) || !statSync(from).isDirectory()) {
      throw new ApiError("not_found", `${from} isn't a folder on this server.`);
    }
    const sources = this.skillFolders(from);
    if (sources.length === 0) {
      throw new ApiError("invalid_input", `Found no skill in ${from}. A skill is a folder with a SKILL.md.`);
    }
    if (nameOverride && sources.length > 1) {
      throw new ApiError("invalid_input", "`name` only works when installing one skill.");
    }
    const prepared = sources.map((src) => {
      const text = readFileSync(join(src, "SKILL.md"), "utf8");
      const raw = nameOverride ?? parsedName(text) ?? posix.basename(src.split(sep).join("/"));
      const parsedOk = skillName.safeParse(raw);
      if (!parsedOk.success) {
        throw new ApiError(
          "invalid_input",
          `${raw} isn't a valid skill name. ${parsedOk.error.issues[0]?.message ?? ""}`,
        );
      }
      const name = parsedOk.data;
      if (existsSync(join(this.dir, name))) {
        throw new ApiError(
          "conflict",
          `A skill called ${name} already exists. Install it under another name, or edit the existing one.`,
        );
      }
      const files = this.snapshot(src);
      for (const [rel, content] of files)
        refuseSecrets(content, `The skill file ${name}/${rel}`, this.deps.secrets);
      return { src, name, files };
    });
    const installed: string[] = [];
    for (const { src, name, files } of prepared) {
      const dest = join(this.dir, name);
      this.copyTree(src, dest);
      // The skill's own name is the folder's; keep SKILL.md consistent if it was renamed.
      if (nameOverride) {
        const fixed = withSkillName(readFileSync(join(dest, "SKILL.md"), "utf8"), name);
        writeFileSync(join(dest, "SKILL.md"), fixed);
        shareInSpace(join(dest, "SKILL.md"));
        files.set("SKILL.md", fixed);
      }
      writeFileSync(join(dest, THIRD_PARTY_MARKER), "Installed from outside; review before relying on it.\n");
      writeFileSync(join(dest, IMPORTED_MARKER), "Installed with skills.install.\n");
      shareInSpace(join(dest, THIRD_PARTY_MARKER));
      shareInSpace(join(dest, IMPORTED_MARKER));
      const row = this.ensureRow(name);
      this.record(
        row,
        [...files].map(([path, after]) => ({ path, before: null, after })),
        author,
        "applied",
        { write: false },
      );
      installed.push(name);
    }
    return installed;
  }

  /** Whether the skill ships with TurnPanel (a `.builtin` marker), which nothing here may change. */
  isBuiltin(name: string): boolean {
    return existsSync(join(this.dir, name, BUILTIN_MARKER));
  }

  /** The skill's text files as they are on disk, keyed by relative path; empty when there is no such skill. */
  files(name: string): Map<string, string> {
    return this.snapshot(join(this.dir, name));
  }

  /**
   * Writes a skill brought in from a harness's own folder (memory-and-skills.md section 10) as one applied revision:
   * new files, changed files and files the source no longer has. Refuses built-in skills and secrets; returns null
   * when nothing differs.
   */
  importFiles(
    name: string,
    files: ReadonlyMap<string, string>,
    author: RevisionAuthor,
  ): RevisionSummary | null {
    skillName.parse(name);
    this.refuseBuiltin(name);
    const md = files.get("SKILL.md");
    if (md === undefined) throw new ApiError("invalid_input", `${name} has no SKILL.md.`);
    this.validateSkillMd(name, md);
    for (const [rel, content] of files) {
      this.relPath(rel);
      refuseSecrets(content, `The skill file ${name}/${rel}`, this.deps.secrets);
    }
    const before = this.files(name);
    const changes: FileChange[] = [];
    for (const path of new Set([...before.keys(), ...files.keys()])) {
      const was = before.get(path) ?? null;
      const now = files.get(path) ?? null;
      if (was !== now) changes.push({ path, before: was, after: now });
    }
    if (changes.length === 0) return null;
    const revision = this.record(this.ensureRow(name), changes, author, "applied");
    const marker = join(this.dir, name, IMPORTED_MARKER);
    if (!existsSync(marker)) {
      writeFileSync(marker, `Brought in from ${author.source ?? "a harness"} by harness sync.\n`);
      shareInSpace(marker);
    }
    this.audit(name, "success", {
      files: changes.map((c) => c.path),
      via: author.via,
      source: author.source,
    });
    return revision;
  }

  /** Whether a skill folder with this name exists here. */
  has(name: string): boolean {
    return existsSync(join(this.dir, name));
  }

  /** A name no skill here has, for keeping both when a copy arrives: name-copy, then name-copy-2 and on. */
  freeName(name: string): string {
    for (let i = 1; ; i++) {
      const suffix = i === 1 ? "-copy" : `-copy-${i}`;
      const candidate = `${name.slice(0, 64 - suffix.length).replace(/-+$/, "")}${suffix}`;
      if (!this.has(candidate)) return candidate;
    }
  }

  /**
   * Copies a skill from another space's store, every file in its folder (binary ones too) plus its
   * third-party and imported marks, as an independent folder named `name`. Replacing a skill is one
   * revision from its old files to the new ones; nothing is written unless the whole copy succeeds.
   */
  copyFrom(
    source: SkillStore,
    skill: string,
    opts: { name: string; replace: boolean },
    author: RevisionAuthor,
  ): RevisionSummary | null {
    const from = join(source.dir, skill);
    if (!existsSync(join(from, "SKILL.md")))
      throw new ApiError("not_found", `There is no skill called ${skill}.`);
    if (existsSync(join(from, BUILTIN_MARKER))) {
      throw new ApiError(
        "invalid_input",
        `${skill} ships with TurnPanel, so every space has it already. Write a skill of your own with another name to share a variant.`,
      );
    }
    return this.copyFolder(from, skill, opts, author, [THIRD_PARTY_MARKER, IMPORTED_MARKER]);
  }

  copyFolder(
    from: string,
    skill: string,
    opts: { name: string; replace: boolean },
    author: RevisionAuthor,
    markers: readonly string[] = [],
  ): RevisionSummary | null {
    const name = skillName.parse(opts.name);
    const dest = join(this.dir, name);
    const exists = existsSync(dest);
    if (exists && !opts.replace) {
      throw new ApiError("conflict", `A skill called ${name} already exists in that space.`);
    }
    if (exists) this.refuseBuiltin(name);

    // Assembled beside the skills under a hidden name, which list and the watcher skip, then moved in place.
    const staging = join(this.dir, `.incoming-${newId("skill")}`);
    try {
      this.copyTree(from, staging);
      for (const marker of markers) {
        if (!existsSync(join(from, marker))) continue;
        copyFileSync(join(from, marker), join(staging, marker));
        shareInSpace(join(staging, marker));
      }
      if (name !== skill) {
        const md = join(staging, "SKILL.md");
        writeFileSync(md, withSkillName(readFileSync(md, "utf8"), name));
        shareInSpace(md);
      }
      const after = this.snapshot(staging);
      for (const [rel, content] of after)
        refuseSecrets(content, `The skill file ${name}/${rel}`, this.deps.secrets);
      const before = exists ? this.snapshot(dest) : new Map<string, string>();
      // The replaced folder is set aside until the new one is in place, so a failed move loses nothing.
      const aside = `${staging}-replaced`;
      if (exists) renameSync(dest, aside);
      try {
        renameSync(staging, dest);
      } catch (e) {
        if (exists) renameSync(aside, dest);
        throw e;
      }
      if (exists) rmSync(aside, { recursive: true, force: true });
      const changes: FileChange[] = [];
      for (const path of new Set([...before.keys(), ...after.keys()])) {
        const was = before.get(path) ?? null;
        const now = after.get(path) ?? null;
        if (was !== now) changes.push({ path, before: was, after: now });
      }
      if (changes.length === 0) return null;
      return this.record(this.ensureRow(name), changes, author, "applied", { write: false });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  // -- the watcher --------------------------------------------------------------------------

  /** Records changes made to the files directly (memory-and-skills.md §2) as revisions. */
  sync(): { revised: string[]; quarantined: string[] } {
    const report = { revised: [] as string[], quarantined: [] as string[] };
    const names = new Set<string>();
    for (const e of readdirSync(this.dir, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith(".") && skillName.safeParse(e.name).success)
        names.add(e.name);
    }
    for (const r of this.deps.db.all<SkillRow>("select * from skills")) names.add(r.name);

    for (const name of names) {
      const row = this.row(name);
      const disk = this.snapshot(join(this.dir, name));
      const recorded = row ? this.replay(row.id, Number.MAX_SAFE_INTEGER) : new Map<string, string>();
      const changes: FileChange[] = [];
      const bad: { path: string; pattern: string }[] = [];
      for (const path of new Set([...disk.keys(), ...recorded.keys()])) {
        const before = recorded.get(path) ?? null;
        const after = disk.get(path) ?? null;
        if (before === after) continue;
        const pattern = after === null ? undefined : findSecret(after, this.deps.secrets?.() ?? []);
        if (pattern) bad.push({ path, pattern });
        else changes.push({ path, before, after });
      }
      for (const b of bad) {
        quarantineFile(
          this.deps.folder,
          join(this.dir, name, ...b.path.split("/")),
          `skill-${name}-${b.path}`,
        );
        // Put back what was recorded, so the skill is not left half-edited.
        const was = recorded.get(b.path);
        if (was !== undefined) {
          const restored = join(this.dir, name, ...b.path.split("/"));
          writeFileSync(restored, was);
          shareInSpace(restored);
        }
        report.quarantined.push(`${name}/${b.path}`);
        this.audit(name, "failure", { reason: "secret_detected", pattern: b.pattern, path: b.path });
      }
      if (changes.length > 0) {
        const r = this.ensureRow(name);
        this.record(r, changes, { via: "watcher" }, "applied", { write: false });
        report.revised.push(name);
        this.audit(name, "success", { files: changes.map((c) => c.path), via: "watcher" });
      }
    }
    return report;
  }

  startWatching(): void {
    if (this.watcher || this.poll) return;
    this.sync();
    // A backstop: file watchers can drop events, and a pass over unchanged files records nothing.
    this.poll = setInterval(() => {
      try {
        this.sync();
      } catch {
        // Retried on the next pass.
      }
    }, 30_000);
    this.poll.unref();
    const delay = this.deps.debounceMs ?? 300;
    try {
      this.watcher = watch(watchPath(this.dir), { recursive: true }, () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          try {
            this.sync();
          } catch {
            // A failed pass is retried on the next change or the next start.
          }
        }, delay);
      });
      this.watcher.on("error", () => undefined);
    } catch {
      // Recursive watching is unavailable on this platform or folder; sync() still runs at start.
    }
  }

  close(): void {
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.poll = undefined;
    this.watcher?.close();
    this.watcher = undefined;
  }

  // -- internals ----------------------------------------------------------------------------

  private policy(): ReviewPolicy {
    return this.deps.defaultPolicy?.() ?? "apply";
  }

  private audit(skill: string, outcome: "success" | "failure", details: Record<string, unknown>): void {
    const input: AuditRecordInput = {
      actor: { type: "system", id: "skill-watcher" },
      action: "skill.edited",
      outcome,
      target: { type: "skill", name: skill, space: this.deps.spaceId },
      context: { space: this.deps.spaceId },
      details,
    };
    this.deps.audit?.record(input);
  }

  private refuseBuiltin(skill: string): void {
    if (existsSync(join(this.dir, skill, BUILTIN_MARKER))) {
      throw new ApiError(
        "forbidden",
        `${skill} ships with TurnPanel and is the same in every space, so it can't be changed here. Write a skill of your own with another name.`,
      );
    }
  }

  private relPath(path: string): string {
    const clean = path.replace(/\\/g, "/");
    const parts = clean.split("/");
    if (
      clean === "" ||
      clean.startsWith("/") ||
      parts.some((p) => p === ".." || p === "." || p === "" || p.startsWith("."))
    ) {
      throw new ApiError(
        "invalid_input",
        `${path} isn't a path inside the skill. Use a relative path like SKILL.md or scripts/run.sh.`,
      );
    }
    if (parts.length > MAX_DEPTH) throw new ApiError("invalid_input", `${path} is nested too deeply.`);
    return clean;
  }

  validateSkillMd(name: string, text: string): void {
    const p = parseFrontmatter(text);
    if (
      !p.hasFrontmatter ||
      typeof p.data.name !== "string" ||
      typeof p.data.description !== "string" ||
      !p.data.description.trim()
    ) {
      throw new ApiError(
        "invalid_input",
        "SKILL.md must start with frontmatter that has a name and a description, between --- lines.",
      );
    }
    if (p.data.description.length > 1024)
      throw new ApiError("invalid_input", "The description can have at most 1,024 characters.");
    if (p.data.name !== name) {
      throw new ApiError(
        "invalid_input",
        `The name in SKILL.md (${p.data.name}) must match the skill folder (${name}).`,
      );
    }
  }

  info(name: string): SkillInfo | undefined {
    const file = join(this.dir, name, "SKILL.md");
    if (!existsSync(file) || !lstatSync(file).isFile() || !lstatSync(dirname(file)).isDirectory())
      return undefined;
    const text = readFileSync(file, "utf8");
    const p = parseFrontmatter(text);
    const entries = this.entries(name);
    const files = entries.filter((entry) => !entry.folder).map((entry) => entry.path);
    const scripts = files.filter((f) => f.startsWith("scripts/")).sort();
    const evolving = this.selfEvolving(name);
    return {
      name,
      description: typeof p.data.description === "string" ? p.data.description : "",
      path: `/space/skills/${name}/SKILL.md`,
      thirdParty: existsSync(join(this.dir, name, THIRD_PARTY_MARKER)),
      imported: existsSync(join(this.dir, name, IMPORTED_MARKER)),
      triggers: parseTriggers(text),
      fileCount: files.length,
      scripts,
      scriptWarning: scriptWarning(scripts),
      selfEvolving: evolving.value,
      selfEvolvingLocked: evolving.locked,
      modifiedAt:
        [statSync(file).mtime.toISOString(), ...entries.map((entry) => entry.modifiedAt)].sort().at(-1) ?? "",
      readOnly: this.isBuiltin(name),
    };
  }

  private row(name: string): SkillRow | undefined {
    return this.deps.db.get<SkillRow>("select * from skills where name = ?", [name]);
  }

  private skillById(id: string): SkillRow {
    const row = this.deps.db.get<SkillRow>("select * from skills where id = ?", [id]);
    if (!row) throw new ApiError("not_found", "That skill no longer exists.");
    return row;
  }

  private revisionRow(id: string): RevisionRow {
    const row = this.deps.db.get<RevisionRow>("select * from skill_revisions where id = ?", [id]);
    if (!row)
      throw new ApiError("not_found", `There is no revision ${id}. Use skills.review to list proposed ones.`);
    return row;
  }

  private ensureRow(name: string): SkillRow {
    const existing = this.row(name);
    if (existing) return existing;
    const row: SkillRow = {
      id: newId("skill"),
      name,
      path: `skills/${name}`,
      current_revision: 0,
      review_policy: this.policy(),
    };
    this.deps.db.run(
      "insert into skills (id, name, path, current_revision, review_policy) values (?, ?, ?, 0, ?)",
      [row.id, row.name, row.path, row.review_policy],
    );
    return row;
  }

  private record(
    skill: SkillRow,
    files: FileChange[],
    author: RevisionAuthor,
    status: "applied" | "proposed",
    opts: { write?: boolean } = {},
  ): RevisionSummary {
    const { db } = this.deps;
    const patch: RevisionPatch = { format: "files-v1", files };
    const next =
      (db.get<{ n: number | null }>("select max(revision) as n from skill_revisions where skill_id = ?", [
        skill.id,
      ])?.n ?? 0) + 1;
    const row: RevisionRow = {
      id: newId("revision"),
      skill_id: skill.id,
      revision: next,
      status,
      author: JSON.stringify(author),
      created_at: new Date().toISOString(),
      patch: JSON.stringify(patch),
    };
    db.transaction(() => {
      db.run(
        "insert into skill_revisions (id, skill_id, revision, status, author, created_at, patch) values (?, ?, ?, ?, ?, ?, ?)",
        [row.id, row.skill_id, row.revision, row.status, row.author, row.created_at, row.patch],
      );
      if (status === "applied") {
        db.run("update skills set current_revision = ? where id = ?", [next, skill.id]);
        if (opts.write !== false) this.writeChanges(skill.name, files);
      }
    });
    return this.summary(row, skill.name);
  }

  private writeChanges(skill: string, files: FileChange[]): void {
    for (const change of files) {
      const file = join(this.dir, skill, ...change.path.split("/"));
      if (change.after === null && !existsSync(file)) continue;
      const dir = holdDir(this.dir, dirname(file), { create: change.after !== null, created: shareInSpace });
      try {
        const path = dir.path(posix.basename(change.path));
        if (change.after === null) {
          rmSync(path, { force: true });
        } else {
          const temp = dir.path(`.edit-${randomUUID()}`);
          try {
            const mode = existsSync(path) ? lstatSync(path).mode & 0o777 : undefined;
            writeFileSync(temp, change.after, { flag: "wx", mode });
            shareInSpace(temp);
            renameSync(temp, path);
          } finally {
            rmSync(temp, { force: true });
          }
        }
      } finally {
        dir.close();
      }
    }
  }

  private readText(skill: string, rel: string): string | null {
    const file = join(this.dir, skill, ...rel.split("/"));
    if (!existsSync(file) && !existsSync(dirname(file))) return null;
    let dir: ReturnType<typeof holdDir> | undefined;
    let fd: number | undefined;
    try {
      dir = holdDir(this.dir, dirname(file));
      fd = openSync(dir.path(posix.basename(rel)), constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW);
      if (!fstatSync(fd).isFile()) throw new ApiError("invalid_input", "Choose a regular skill file.");
      return readFileSync(fd, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (error instanceof ChangedPath || (error as NodeJS.ErrnoException).code === "ELOOP")
        throw new ApiError("invalid_input", "Skill paths cannot contain symbolic links.");
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
      dir?.close();
    }
  }

  /** The recorded state: each file's text after the last applied revision that touched it. */
  private replay(skillId: string, upTo: number): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.deps.db.all<RevisionRow>(
      "select * from skill_revisions where skill_id = ? and status = 'applied' and revision <= ? order by revision",
      [skillId, upTo],
    );
    for (const r of rows) {
      for (const c of (JSON.parse(r.patch) as RevisionPatch).files) {
        if (c.after === null) out.delete(c.path);
        else out.set(c.path, c.after);
      }
    }
    return out;
  }

  /** Text files of a skill folder, keyed by relative path. Hidden, binary, large and linked files are skipped. */
  private snapshot(root: string): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (dir: string, depth: number) => {
      if (!existsSync(dir) || depth > MAX_DEPTH) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".") || out.size >= MAX_FILES) continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.isFile()) {
          if (statSync(full).size > MAX_FILE_BYTES) continue;
          const buf = readFileSync(full);
          if (buf.includes(0)) continue;
          out.set(relative(root, full).split(sep).join("/"), buf.toString("utf8"));
        }
      }
    };
    walk(root, 1);
    return out;
  }

  private skillFolders(from: string): string[] {
    if (existsSync(join(from, "SKILL.md"))) return [from];
    const base = existsSync(join(from, "skills")) ? join(from, "skills") : from;
    return readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && existsSync(join(base, e.name, "SKILL.md")))
      .map((e) => join(base, e.name));
  }

  private copyTree(src: string, dest: string): void {
    mkdirShared(dest, this.deps.folder);
    for (const e of readdirSync(src, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const from = join(src, e.name);
      const to = join(dest, e.name);
      // Links are not followed: a package must not pull files from outside its own folder.
      if (lstatSync(from).isSymbolicLink()) continue;
      if (e.isDirectory()) this.copyTree(from, to);
      else if (e.isFile()) {
        copyFileSync(from, to);
        shareInSpace(to);
      }
    }
  }

  private summary(r: RevisionRow, skill: string, includePreview = false): RevisionSummary {
    const files = (JSON.parse(r.patch) as RevisionPatch).files;
    const preview = includePreview ? files.find((file) => file.path === "SKILL.md") : undefined;
    return {
      id: r.id,
      skill,
      revision: r.revision,
      status: r.status,
      author: r.author,
      createdAt: r.created_at,
      files: files.map((f) => f.path),
      ...(preview ? { preview: { before: preview.before, after: preview.after } } : {}),
    };
  }
}

function parsedName(text: string): string | undefined {
  const n = parseFrontmatter(text).data.name;
  return typeof n === "string" ? n : undefined;
}

/**
 * `triggers` in the SKILL.md frontmatter: phrases that mean this skill is the right one. Takes
 * `triggers: a, b`, `triggers: [a, b]` or a list of `- a` lines under the key.
 */
/** SKILL.md with the name in its frontmatter set to `name`, for a skill stored under another name. */
function withSkillName(text: string, name: string): string {
  return text.replace(/^(---\n[\s\S]*?\bname:[ \t]*).*$/m, `$1${name}`);
}

export function parseTriggers(text: string): string[] {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return [];
  const lines = (match[1] ?? "").split(/\r?\n/);
  const at = lines.findIndex((l) => /^(?:triggers?|when[-_]to[-_]use):/.test(l));
  if (at < 0) return [];
  const inline = (lines[at] ?? "").replace(/^[^:]+:[ \t]*/, "").trim();
  const raw: string[] = [];
  if (inline) {
    raw.push(...inline.replace(/^\[|\]$/g, "").split(","));
  } else {
    for (const l of lines.slice(at + 1)) {
      const item = /^[ \t]+-[ \t]+(.*)$/.exec(l);
      if (!item) break;
      raw.push(item[1] as string);
    }
  }
  return raw
    .map((t) =>
      t
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2")
        .trim(),
    )
    .filter(Boolean)
    .slice(0, MAX_TRIGGERS);
}

/** A script the host cannot run is flagged on the skill, not left to fail in the middle of a job. */
function scriptWarning(scripts: string[]): string | null {
  const ext = new Set(scripts.map((f) => f.slice(f.lastIndexOf(".")).toLowerCase()));
  if (process.platform === "win32" && ext.has(".sh") && !ext.has(".ps1")) {
    return "Ships shell scripts, which don't run on Windows. Steps that need them may fail.";
  }
  if (process.platform !== "win32" && ext.has(".ps1") && !ext.has(".sh")) {
    return "Ships PowerShell scripts, which don't run on macOS or Linux. Steps that need them may fail.";
  }
  return null;
}
