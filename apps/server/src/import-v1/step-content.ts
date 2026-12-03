import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError, newId } from "@turnpanel/api";
import { mkdirShared } from "../spaces/shared-files.js";
import type { Ctx } from "./context.js";
import { copyFileTo, copyTreeIntoSpace, fileSize, listFiles } from "./context.js";
import { programNameFor } from "./schedules-map.js";
import { readApps, readLegacyAppStorage, readScripts, readStateNamespaces, type V1Space } from "./v1-read.js";

/** What each space brings: instructions, memory, skills, files, scripts and apps. */

const INSTRUCTION_FILES = ["AGENTS.md", "SOUL.md", "USER.md", "HEARTBEAT.md", "AGENT.md"];

function handleFor(ctx: Ctx, s: V1Space) {
  const spaceId = ctx.spaceId(s.key);
  return spaceId ? { spaceId, handle: ctx.deps.space(spaceId) } : undefined;
}

export async function contentStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  ctx.total(v1.spaces.length);
  let memories = 0;
  let skills = 0;
  for (const s of v1.spaces) {
    const target = handleFor(ctx, s);
    if (!target) {
      await ctx.unit();
      continue;
    }
    const { spaceId, handle } = target;
    for (const name of INSTRUCTION_FILES) {
      const from = join(s.dir, name);
      if (existsSync(from)) copyFileTo(from, join(handle.folder, name), handle.folder);
    }
    memories += copyTreeIntoSpace(
      join(s.dir, "memory"),
      join(handle.folder, "memory"),
      handle.folder,
      (rel) => rel === ".format" || rel.startsWith(".migrating"),
    );
    skills += copyTreeIntoSpace(join(s.dir, "skills"), join(handle.folder, "skills"), handle.folder, (rel) =>
      rel.startsWith("."),
    );
    await handle.syncMemory();
    restoreSkillHistory(ctx, s, handle.db, handle.folder);
    handle.syncSkills();

    // The space's own working folder: /work lives on a disk image the host can't write into, so without a
    // host path the files wait in the space folder, where the VM sees them as /space/import/files.
    const files = join(s.dir, "files");
    if (existsSync(files)) {
      const work = deps.workDir?.(spaceId);
      const dest = work ?? join(handle.folder, "import", "files");
      const n = copyTreeIntoSpace(files, dest, work ?? handle.folder);
      if (n > 0 && !work) {
        journal.attend({
          kind: "work_files",
          spaceId,
          spaceName: s.name,
          title: `${n} working files are waiting in /space/import/files`,
          detail:
            "They were this space's default working folder in v1. In the space, move them into /work (for example `cp -a /space/import/files/. /work/`).",
        });
      }
    }
    if (s.folderPath || s.grants.length > 0) {
      const paths = [s.folderPath, ...s.grants.map((g) => g.path)].filter((p): p is string => Boolean(p));
      journal.attend({
        kind: "host_folder",
        spaceId,
        spaceName: s.name,
        title: "Folders on this computer that v1 jobs worked in",
        detail: `${paths.join(", ")}. An admin can share each into the space with one click.`,
      });
    }
    await ctx.unit(s.name);
  }
  journal.moved("memories", memories);
  journal.moved("skillFiles", skills);
}

/** v1's skill revisions become `skill_revisions` rows that end at the skill as it is now. */
function restoreSkillHistory(
  ctx: Ctx,
  s: V1Space,
  db: import("../storage/database.js").Database,
  folder: string,
): void {
  const revs = ctx.v1.skillRevisions.filter((r) => r.workspaceId === s.id);
  const byName = new Map<string, typeof revs>();
  for (const r of revs) byName.set(r.skillName, [...(byName.get(r.skillName) ?? []), r]);
  for (const [name, list] of byName) {
    const current = join(folder, "skills", name, "SKILL.md");
    if (!existsSync(current)) continue;
    // Idempotent: a skill that already has recorded revisions was done by an earlier run.
    const have = db.get<{ id: string }>("select id from skills where name = ?", [name]);
    if (have && db.get("select 1 as x from skill_revisions where skill_id = ?", [have.id])) continue;
    const id = have?.id ?? newId("skill");
    const now = ctx.now();
    db.transaction(() => {
      if (!have) {
        db.run(
          "insert into skills (id, name, path, current_revision, review_policy) values (?, ?, ?, 0, 'apply')",
          [id, name, `skills/${name}`],
        );
      }
      // Revision 1 is the text v1 first held; each later one is the text its predecessor's "before" became.
      const texts = list.map((r) => r.before);
      texts.push(readFileSync(current, "utf8"));
      let n = 0;
      let before: string | null = null;
      for (let i = 0; i < texts.length; i += 1) {
        const after = texts[i] as string;
        if (before === after) continue;
        n += 1;
        const at = i === 0 ? (list[0]?.createdAt ?? now) : (list[i - 1]?.createdAt ?? now);
        db.run(
          "insert into skill_revisions (id, skill_id, revision, status, author, created_at, patch) values (?, ?, ?, 'applied', ?, ?, ?)",
          [
            newId("revision"),
            id,
            n,
            JSON.stringify({
              via: "v1-import",
              action: i === 0 ? "created" : (list[i - 1]?.action ?? "curate"),
            }),
            at,
            JSON.stringify({ format: "files-v1", files: [{ path: "SKILL.md", before, after }] }),
          ],
        );
        before = after;
      }
      db.run("update skills set current_revision = ? where id = ?", [n, id]);
    });
  }
}

// ---- scripts -------------------------------------------------------------------------------------

export async function scriptsStep(ctx: Ctx): Promise<void> {
  const { journal, v1 } = ctx;
  ctx.total(v1.spaces.length);
  let moved = 0;
  for (const s of v1.spaces) {
    const target = handleFor(ctx, s);
    const scripts = readScripts(s);
    if (!target || scripts.length === 0) {
      await ctx.unit();
      continue;
    }
    const { spaceId, handle } = target;
    const bin = join(handle.folder, "bin");
    mkdirShared(bin, handle.folder);
    const names: string[] = [];
    for (const script of scripts) {
      const program = programNameFor(script.id);
      // The bundle is copied unchanged beside a wrapper, because `bin` lists programs, which are files.
      copyTreeIntoSpace(
        script.dir,
        join(bin, `${program}.d`),
        handle.folder,
        (rel) => rel === ".turnpanel" || rel.startsWith(".turnpanel/"),
      );
      const wrapper = join(bin, program);
      writeFileSync(
        wrapper,
        `#!/bin/sh\n# review: written for v1's Python SDK (script "${script.id}"); the turnpanel Python module is gone in v2\nexec python3 -u "$(dirname "$0")/${program}.d/main.py" "$@"\n`,
      );
      chmodSync(wrapper, 0o777);
      names.push(program);
      moved += 1;

      // Its state: the state store's `script:<id>` namespace, and the older `.turnpanel/state.json`.
      const entries: Record<string, unknown> = { ...script.legacyState };
      for (const ns of readStateNamespaces(s))
        if (ns.namespace === `script:${script.id}`) Object.assign(entries, ns.entries);
      for (const [key, value] of Object.entries(entries)) {
        try {
          handle.state.set(`shared:${program}`, key, value, null);
        } catch (err) {
          journal.skip(`State key ${key} of script ${script.id}`, ApiError.from(err).message);
        }
      }
    }
    // Namespaces v1 programs shared with each other keep their name.
    for (const ns of readStateNamespaces(s)) {
      if (!ns.namespace.startsWith("shared:")) continue;
      for (const [key, value] of Object.entries(ns.entries)) {
        try {
          handle.state.set(ns.namespace, key, value, null);
        } catch (err) {
          journal.skip(`State key ${key} of ${ns.namespace}`, ApiError.from(err).message);
        }
      }
    }
    journal.attend({
      kind: "script_review",
      spaceId,
      spaceName: s.name,
      title: `Review ${names.length} script${names.length === 1 ? "" : "s"} moved into bin`,
      detail: `${names.join(", ")}. They were written for v1's Python SDK, which v2 doesn't have, so check each one still does what you want before you run it. The first line of each is marked "review".`,
    });
    await ctx.unit(s.name);
  }
  journal.moved("scripts", moved);
}

// ---- apps ----------------------------------------------------------------------------------------

const APP_PATH = /^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;
const APP_FILE_MAX = 1024 * 1024;
const APP_FILES_MAX = 390;

const isBinary = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0);

export async function appsStep(ctx: Ctx): Promise<void> {
  const { deps, journal, v1 } = ctx;
  ctx.total(v1.spaces.length);
  let moved = 0;
  for (const s of v1.spaces) {
    const target = handleFor(ctx, s);
    const apps = readApps(s);
    if (!target || apps.length === 0) {
      await ctx.unit();
      continue;
    }
    const { spaceId } = target;
    const web = apps.filter((a) => a.runtime === "web");
    const views = apps.filter((a) => a.runtime !== "web");
    if (views.length > 0) {
      journal.attend({
        kind: "app_conversion",
        spaceId,
        spaceName: s.name,
        title: `${views.length} app${views.length === 1 ? " needs" : "s need"} converting`,
        detail: `${views.map((a) => a.name).join(", ")}. These were built with v1's view-tree runtime, which v2 doesn't run. Ask an agent in the space to rebuild them as web apps; v1's copies are untouched.`,
      });
    }
    if (web.length > 0 && !deps.apps) {
      journal.attend({
        kind: "app_review",
        spaceId,
        spaceName: s.name,
        title: "Apps were not imported",
        detail:
          "This server has no app service to import into. Run the import again once apps are available.",
      });
    }
    for (const app of deps.apps ? web : []) {
      const key = `${s.key}/${app.id}`;
      let appId = journal.id("apps", key);
      if (!appId) {
        appId = newId("app");
        journal.setId("apps", key, appId);
      }
      const files: { path: string; content: string; encoding: "utf8" | "base64" }[] = [];
      let total = 0;
      for (const rel of listFiles(app.dir)) {
        const abs = join(app.dir, ...rel.split("/"));
        const okPath = APP_PATH.test(rel) && !rel.split("/").some((seg) => seg.startsWith("."));
        const size = fileSize(abs);
        if (!okPath || size > APP_FILE_MAX || files.length >= APP_FILES_MAX) {
          journal.skip(
            `File ${rel} of app ${app.name}`,
            "v2 apps take plain relative paths, files up to 1 MB and at most 400 files.",
          );
          continue;
        }
        const buf = readFileSync(abs);
        total += size;
        files.push(
          isBinary(buf)
            ? { path: rel, content: buf.toString("base64"), encoding: "base64" }
            : { path: rel, content: buf.toString("utf8"), encoding: "utf8" },
        );
      }
      void total;
      // The v2 manifest asks for storage only: the app is not installed, so its person approves anything more at install.
      const entry = APP_PATH.test(app.entry) ? app.entry : "main.jsx";
      files.push({
        path: "manifest.json",
        content: `${JSON.stringify({ id: appId, name: app.name.slice(0, 80), version: /^\d+\.\d+\.\d+$/.test(app.version) ? app.version : "0.1.0", description: app.description.slice(0, 300), runtime: "web", entry, capabilities: ["storage"] }, null, 2)}\n`,
        encoding: "utf8",
      });
      deps.apps?.write(
        spaceId,
        appId,
        files.filter((f, i, all) => all.findIndex((g) => g.path === f.path) === i),
        [],
      );

      // Its stored data: the `app:<id>` namespace of the state store, and the older storage.json.
      const kv: Record<string, unknown> = { ...readLegacyAppStorage(s, app.id) };
      for (const ns of readStateNamespaces(s))
        if (ns.namespace === `app:${app.id}`) Object.assign(kv, ns.entries);
      const db = deps.apps?.appDatabase(spaceId, appId);
      for (const [k, v] of Object.entries(kv)) {
        try {
          await db?.kvSet(k, v);
        } catch (err) {
          journal.skip(`Stored value ${k} of app ${app.name}`, ApiError.from(err).message);
        }
      }
      moved += 1;
    }
    if (web.length > 0 && deps.apps) {
      journal.attend({
        kind: "app_review",
        spaceId,
        spaceName: s.name,
        title: `Review ${web.length} app${web.length === 1 ? "" : "s"} before installing`,
        detail: `${web
          .map((a) => `${a.name}${a.grants.length ? ` (v1 grants: ${a.grants.join(", ")})` : ""}`)
          .join(
            "; ",
          )}. Their sources are in the space's apps folder, not installed. Build each with apps.test, check it against v2's app SDK, then install it and approve what it asks for.`,
      });
    }
    await ctx.unit(s.name);
  }
  journal.moved("apps", moved);
}

export const sha256 = (buf: Buffer | string): string => createHash("sha256").update(buf).digest("hex");
