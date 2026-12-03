import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { ApiError, appTools } from "@turnpanel/api";
import { mkdirShared, shareInSpace } from "../spaces/shared-files.js";
import { type AppManifest, parseManifest } from "./manifest.js";
import { type AppTemplate, scaffold } from "./scaffold.js";

const APP_FILE_MAX_BYTES = appTools.APP_FILE_MAX_BYTES;
const APP_FILES_MAX = appTools.APP_FILES_MAX;
const appFilePath = appTools.appFilePath;

/** Most bytes one project may hold, so a runaway write can't fill the space's disk. */
export const PROJECT_MAX_BYTES = 50 * 1024 * 1024;

export interface ProjectFile {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
}

/**
 * An app is a folder in the space, `<space folder>/apps/<appId>/` (apps.md §1). This is the only code that
 * writes into one, so path rules and limits live here: relative paths only, no symlink in the way, no
 * `node_modules` or hidden names from the caller.
 */
export class AppProjects {
  constructor(private readonly folderOf: (spaceId: string) => string) {}

  dir(spaceId: string, appId: string): string {
    return join(this.folderOf(spaceId), "apps", appId);
  }

  exists(spaceId: string, appId: string): boolean {
    return existsSync(join(this.dir(spaceId, appId), "manifest.json"));
  }

  appIds(spaceId: string): string[] {
    const root = join(this.folderOf(spaceId), "apps");
    if (!existsSync(root)) return [];
    return readdirSync(root).filter(
      (n) => /^app_[0-9a-z]{26}$/.test(n) && statSync(join(root, n)).isDirectory(),
    );
  }

  create(
    spaceId: string,
    template: AppTemplate,
    name: string,
    description: string,
  ): { appId: string; files: ProjectFile[] } {
    const { appId, files } = scaffold(template, name, description);
    const out = files.map((f) => ({ ...f, encoding: "utf8" as const }));
    this.write(spaceId, appId, out, []);
    return { appId, files: out };
  }

  readManifest(
    spaceId: string,
    appId: string,
  ): { ok: true; manifest: AppManifest; text: string } | { ok: false; problems: string[] } {
    const file = join(this.dir(spaceId, appId), "manifest.json");
    if (!existsSync(file))
      return { ok: false, problems: ["manifest.json is missing. Create it with apps.write."] };
    const text = readFileSync(file, "utf8");
    const parsed = parseManifest(text);
    if (!parsed.ok) return parsed;
    if (parsed.manifest.id !== appId) {
      return {
        ok: false,
        problems: [
          `manifest.json says the id is ${parsed.manifest.id}, but the folder is ${appId}. They must match.`,
        ],
      };
    }
    return { ...parsed, text };
  }

  /** Writes and deletes files; returns what happened. Refuses the whole call before writing if any path is bad. */
  write(spaceId: string, appId: string, files: readonly ProjectFile[], deletions: readonly string[]) {
    if (files.length + deletions.length > APP_FILES_MAX) {
      throw new ApiError("invalid_input", `Write at most ${APP_FILES_MAX} files per call.`);
    }
    const root = this.dir(spaceId, appId);
    const prepared = files.map((f) => {
      const parsed = appFilePath.safeParse(f.path);
      if (!parsed.success)
        throw new ApiError(
          "invalid_input",
          `${f.path}: ${parsed.error.issues[0]?.message ?? "not a valid path"}`,
        );
      const bytes =
        f.encoding === "base64" ? Buffer.from(f.content, "base64") : Buffer.from(f.content, "utf8");
      if (bytes.length > APP_FILE_MAX_BYTES) {
        throw new ApiError(
          "quota_exceeded",
          `${f.path} is over ${APP_FILE_MAX_BYTES / 1024 / 1024} MB. Split it or shrink it.`,
        );
      }
      return { path: f.path, abs: this.safePath(root, f.path), bytes };
    });
    const doomed = deletions.map((p) => {
      const parsed = appFilePath.safeParse(p);
      if (!parsed.success)
        throw new ApiError("invalid_input", `${p}: ${parsed.error.issues[0]?.message ?? "not a valid path"}`);
      return { path: p, abs: this.safePath(root, p) };
    });
    if (
      prepared.some((p) => p.path === "manifest.json") === false &&
      doomed.some((d) => d.path === "manifest.json")
    ) {
      throw new ApiError(
        "invalid_input",
        "manifest.json can't be deleted. Delete the app with apps.uninstall instead.",
      );
    }
    const incoming = prepared.reduce((n, p) => n + p.bytes.length, 0);
    if (this.size(root) + incoming > PROJECT_MAX_BYTES) {
      throw new ApiError(
        "quota_exceeded",
        `An app's files can total ${PROJECT_MAX_BYTES / 1024 / 1024} MB. Remove files it doesn't need.`,
      );
    }
    const folder = this.folderOf(spaceId);
    mkdirShared(root, folder);
    for (const p of prepared) {
      mkdirShared(dirname(p.abs), folder);
      writeFileSync(p.abs, p.bytes);
      shareInSpace(p.abs);
    }
    const deleted: string[] = [];
    for (const d of doomed) {
      if (existsSync(d.abs)) {
        rmSync(d.abs, { recursive: true, force: true });
        deleted.push(d.path);
      }
    }
    return { written: prepared.map((p) => p.path), deleted };
  }

  /** Deletes the whole folder (uninstall with removeFiles). */
  remove(spaceId: string, appId: string): void {
    rmSync(this.dir(spaceId, appId), { recursive: true, force: true });
  }

  /** Every file path in the project, relative, without installed packages. */
  list(spaceId: string, appId: string): string[] {
    const root = this.dir(spaceId, appId);
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        const abs = join(dir, name);
        const st = lstatSync(abs);
        if (st.isDirectory()) walk(abs);
        else if (st.isFile()) out.push(relative(root, abs).split(sep).join("/"));
      }
    };
    if (existsSync(root)) walk(root);
    return out.sort();
  }

  private size(root: string): number {
    if (!existsSync(root)) return 0;
    let total = 0;
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules") continue;
        const abs = join(dir, name);
        const st = lstatSync(abs);
        if (st.isDirectory()) walk(abs);
        else total += st.size;
      }
    };
    walk(root);
    return total;
  }

  /** The absolute path of a relative one, refusing any route through a symlink (a link could point out of the folder). */
  private safePath(root: string, path: string): string {
    const abs = join(root, ...path.split("/"));
    if (relative(root, abs).startsWith(".."))
      throw new ApiError("invalid_input", `${path} is outside the app's folder.`);
    let at = root;
    for (const part of path.split("/")) {
      at = join(at, part);
      if (existsSync(at) && lstatSync(at).isSymbolicLink()) {
        throw new ApiError(
          "invalid_input",
          `${path} goes through a symbolic link, which apps can't use. Remove the link.`,
        );
      }
    }
    return abs;
  }
}
