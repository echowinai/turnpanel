import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { ApiError } from "@turnpanel/api";
import {
  type HashedFile,
  hashResourceFiles,
  type PackageFile,
  type ResourceKind,
  sha256,
} from "@turnpanel/extension-contract";
import { setEnabledInText } from "../automations/definition.js";
import { mkdirShared, shareInSpace, shareTree } from "../spaces/shared-files.js";

/**
 * Reading and writing what an extension puts in a space folder. The folder is shared with the VM,
 * so a program inside it could plant a link; nothing here follows one, and a link anywhere on a
 * resource's path stops the install with a message instead of writing outside the folder.
 */

const THIRD_PARTY_MARKER = ".third-party";
const MAX_WALK_ENTRIES = 5000;

export interface ResourceRef {
  id: string;
  kind: ResourceKind;
  /** The path in the package ("skills/crm-notes/", "bin/pull-leads"). */
  path: string;
}

/** Where a resource lands, relative to the space folder, with forward slashes. */
export function destinationOf(extensionId: string, r: ResourceRef): string {
  switch (r.kind) {
    case "instructions":
      return "AGENTS.md";
    case "integration_template":
    case "harness_recipe":
      return `extensions/${extensionId}/${r.path}`;
    default:
      return r.path;
  }
}

const isDirKind = (kind: ResourceKind): boolean => kind === "skill" || kind === "app";

/** An automation's `enabled` line is the person's switch, so it doesn't count as editing the file. */
function normalised(kind: ResourceKind, data: Uint8Array): Uint8Array {
  if (kind !== "automation") return data;
  const text = Buffer.from(data).toString("utf8");
  return Buffer.from(setEnabledInText(text, false), "utf8");
}

function markerRegex(extensionId: string, resourceId: string, flags = ""): RegExp {
  const esc = `${extensionId}:${resourceId}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `<!-- turnpanel-extension:${esc} begin[^\\n]*-->\\n([\\s\\S]*?)<!-- turnpanel-extension:${esc} end -->\\n?`,
    flags,
  );
}

export function instructionBlock(
  extensionId: string,
  resourceId: string,
  name: string,
  content: string,
): string {
  const body = `## From the extension ${name}\n\n${content.endsWith("\n") ? content : `${content}\n`}`;
  return `<!-- turnpanel-extension:${extensionId}:${resourceId} begin: change or remove this with the extension -->\n${body}<!-- turnpanel-extension:${extensionId}:${resourceId} end -->\n`;
}

export class SpaceFolderFiles {
  constructor(readonly root: string) {}

  private abs(rel: string): string {
    return join(this.root, ...rel.split("/").filter(Boolean));
  }

  /** Refuses a link at or above `rel`. A missing part is fine. */
  assertNoLinks(rel: string): void {
    let current = this.root;
    for (const part of rel.split("/").filter(Boolean)) {
      current = join(current, part);
      let st: ReturnType<typeof lstatSync> | undefined;
      try {
        st = lstatSync(current);
      } catch {
        return;
      }
      if (st.isSymbolicLink()) {
        throw new ApiError(
          "invalid_input",
          `${rel} goes through a link in the space folder, so it can't be written safely. Remove the link and try again.`,
        );
      }
    }
  }

  private walk(dir: string, prefix: string, out: HashedFile[]): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (out.length > MAX_WALK_ENTRIES) return;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (!prefix && entry.name === THIRD_PARTY_MARKER) continue;
      if (entry.isSymbolicLink()) out.push({ path: rel, sha256: "link" });
      else if (entry.isDirectory()) this.walk(full, rel, out);
      else if (entry.isFile()) out.push({ path: rel, sha256: sha256(readFileSync(full)) });
    }
  }

  /** The hash of what a resource looks like in the space now, or null when it isn't there. */
  hashOf(extensionId: string, r: ResourceRef): string | null {
    const dest = destinationOf(extensionId, r);
    this.assertNoLinks(dest);
    if (r.kind === "instructions") {
      const inner = this.instructionsInner(extensionId, r.id);
      return inner === null ? null : hashResourceFiles([{ path: basename(r.path), sha256: sha256(inner) }]);
    }
    const path = this.abs(dest);
    if (!existsSync(path)) return null;
    if (isDirKind(r.kind)) {
      const files: HashedFile[] = [];
      this.walk(path, "", files);
      return hashResourceFiles(files);
    }
    const st = lstatSync(path);
    if (!st.isFile()) return "not-a-file";
    return hashResourceFiles([
      { path: basename(dest), sha256: sha256(normalised(r.kind, readFileSync(path))) },
    ]);
  }

  exists(extensionId: string, r: ResourceRef): boolean {
    return this.hashOf(extensionId, r) !== null;
  }

  instructionsInner(extensionId: string, resourceId: string): string | null {
    const file = this.abs("AGENTS.md");
    if (!existsSync(file)) return null;
    const m = markerRegex(extensionId, resourceId).exec(readFileSync(file, "utf8"));
    return m ? (m[1] as string) : null;
  }

  /** The text of a resource's files in the space, for showing and proposing. */
  read(extensionId: string, r: ResourceRef): string | null {
    const dest = destinationOf(extensionId, r);
    if (r.kind === "instructions") return this.instructionsInner(extensionId, r.id);
    const path = this.abs(dest);
    return existsSync(path) && lstatSync(path).isFile() ? readFileSync(path, "utf8") : null;
  }
}

/** One install, update or remove: everything it does can be undone until `commit`. */
export class Placement {
  private readonly undo: (() => void)[] = [];
  private readonly staging: string;
  private counter = 0;

  constructor(private readonly folder: SpaceFolderFiles) {
    this.staging = join(folder.root, ".extensions-staging", `${process.pid}-${Date.now()}`);
  }

  private abs(rel: string): string {
    return join(this.folder.root, ...rel.split("/").filter(Boolean));
  }

  private stagePath(): string {
    mkdirShared(this.staging, this.folder.root);
    return join(this.staging, String(this.counter++));
  }

  /** Moves whatever is at `path` aside so it can be restored, and returns whether anything was there. */
  private moveAside(path: string): void {
    if (!existsSync(path)) return;
    const aside = this.stagePath();
    renameSync(path, aside);
    this.undo.push(() => {
      rmSync(path, { recursive: true, force: true });
      mkdirSync(dirname(path), { recursive: true });
      renameSync(aside, path);
    });
  }

  private ensureParent(dest: string): void {
    const dir = dirname(this.abs(dest));
    const missing: string[] = [];
    for (let d = dir; !existsSync(d) && d !== dirname(d); d = dirname(d)) missing.push(d);
    mkdirShared(dir, this.folder.root);
    this.undo.push(() => {
      for (const d of missing) rmSync(d, { recursive: true, force: true });
    });
  }

  /** Writes a resource's files, replacing what is there. `files` have paths relative to the resource. */
  writeResource(
    extensionId: string,
    r: ResourceRef,
    files: readonly PackageFile[],
    opts: { thirdParty: boolean },
  ): void {
    const dest = destinationOf(extensionId, r);
    this.folder.assertNoLinks(dest);
    this.ensureParent(dest);
    const target = this.abs(dest);
    if (isDirKind(r.kind)) {
      const staged = this.stagePath();
      for (const f of files) {
        const path = join(staged, ...f.path.split("/"));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, f.data);
        if (f.executable) chmodSync(path, 0o755);
      }
      if (opts.thirdParty && r.kind === "skill") {
        writeFileSync(
          join(staged, THIRD_PARTY_MARKER),
          "Installed from an extension; review before relying on it.\n",
        );
      }
      // Opened to the sandbox before it moves into place; an executable keeps its x bit.
      shareTree(staged);
      this.moveAside(target);
      renameSync(staged, target);
      this.undo.push(() => rmSync(target, { recursive: true, force: true }));
      return;
    }
    const file = files[0];
    if (!file || files.length !== 1) throw new ApiError("internal", `${r.id} should be one file.`);
    const staged = this.stagePath();
    const data =
      r.kind === "automation"
        ? Buffer.from(setEnabledInText(Buffer.from(file.data).toString("utf8"), false), "utf8")
        : file.data;
    writeFileSync(staged, data);
    // Programs run inside the VM; an executable bit from the package is kept, and the file is open to everyone there.
    chmodSync(staged, file.executable ? 0o777 : 0o666);
    this.moveAside(target);
    renameSync(staged, target);
    this.undo.push(() => rmSync(target, { force: true }));
  }

  /** Adds or replaces an extension's block in AGENTS.md. */
  writeInstructions(extensionId: string, resourceId: string, name: string, content: string): void {
    const path = this.abs("AGENTS.md");
    this.folder.assertNoLinks("AGENTS.md");
    const before = existsSync(path) ? readFileSync(path, "utf8") : null;
    const block = instructionBlock(extensionId, resourceId, name, content);
    const re = markerRegex(extensionId, resourceId);
    let next: string;
    if (before !== null && re.test(before)) next = before.replace(re, () => block);
    else
      next = `${before ?? ""}${before && !before.endsWith("\n\n") ? (before.endsWith("\n") ? "\n" : "\n\n") : ""}${block}`;
    const tmp = this.stagePath();
    writeFileSync(tmp, next);
    shareInSpace(tmp);
    renameSync(tmp, path);
    this.undo.push(() => {
      if (before === null) rmSync(path, { force: true });
      else writeFileSync(path, before);
    });
  }

  remove(extensionId: string, r: ResourceRef): void {
    const dest = destinationOf(extensionId, r);
    this.folder.assertNoLinks(dest);
    if (r.kind === "instructions") {
      const path = this.abs("AGENTS.md");
      if (!existsSync(path)) return;
      const before = readFileSync(path, "utf8");
      const next = before.replace(markerRegex(extensionId, r.id), "");
      if (next === before) return;
      writeFileSync(path, next);
      this.undo.push(() => writeFileSync(path, before));
      return;
    }
    this.moveAside(this.abs(dest));
  }

  /** Saves text beside the space's own copy, for a modified resource that has a newer version. */
  writeProposal(rel: string, files: readonly PackageFile[]): string {
    this.folder.assertNoLinks(rel);
    const base = this.abs(rel);
    for (const f of files) {
      const path = join(base, ...f.path.split("/"));
      mkdirShared(dirname(path), this.folder.root);
      writeFileSync(path, f.data);
      shareInSpace(path);
    }
    this.undo.push(() => rmSync(base, { recursive: true, force: true }));
    return rel;
  }

  private clearStaging(): void {
    rmSync(this.staging, { recursive: true, force: true });
    try {
      // Only succeeds when no other install in this folder is still staging.
      rmdirSync(dirname(this.staging));
    } catch {
      // Another install is using it, or it is already gone.
    }
  }

  commit(): void {
    this.clearStaging();
  }

  rollback(): void {
    for (const fn of this.undo.reverse()) {
      try {
        fn();
      } catch {
        // Undoing is best effort: one failure shouldn't stop the rest from being put back.
      }
    }
    this.clearStaging();
  }
}
