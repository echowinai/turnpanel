import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { ApiError, type appTools, newId, type Principal } from "@turnpanel/api";
import type { Decision } from "../broker/broker.js";
import { copyTransferFile } from "../files/transfer-file.js";
import { mkdirShared, shareTree } from "../spaces/shared-files.js";
import { declaredCapabilities, describeCapability, manifestHash, parseCapability } from "./manifest.js";
import { type AppService, TEST_DIR } from "./service.js";

type Plan = appTools.AppTransferPlan;
type Mode = "copy" | "move";

/** What copying an app to another space needs from the rest of the server (apps.md section 3b). */
export interface AppTransferDeps {
  apps: AppService;
  /**
   * The other space as this node holds it: its name, and why an app can't go there (archived, or kept by another
   * node), or undefined when there is no such space.
   */
  space(spaceId: string): { name: string; problem?: string } | undefined;
  /** Whether the caller may install apps in that space, as the broker decides `apps.install` there. */
  mayInstall(principal: Principal, spaceId: string): Decision;
  /** The names (never values) of the space's secrets and variables, to say which an app still needs there. */
  secretNames?(spaceId: string): readonly string[];
}

export interface TransferRequest {
  mode: Mode;
  from: string;
  appId: string;
  toSpace: string;
  withData: boolean;
  principal: Principal;
  approvedHash?: string | undefined;
  transferId?: string | undefined;
}

export type TransferResult = {
  status: "copied" | "moved" | "needs_approval" | "cancelled";
  appId: string | null;
  spaceId: string;
  name: string;
  capabilities: Plan["capabilities"];
  manifestHash: string;
  notes: string[];
};

/** Folders left behind: rebuilt (installed packages) or the building agent's own (test screenshots). */
const SKIPPED = new Set(["node_modules", TEST_DIR]);

/** Where a copy is put together before it appears in the other space's apps (a hidden name apps.list skips). */
const stagingName = (appId: string) => `.incoming-${appId}`;

/**
 * Copying and moving apps between spaces. One place decides what goes, in what order, and how a failure is undone:
 * the other space gets the app's folder (and its data when asked), the app is installed there, and only then, for a
 * move, is it taken out of this space. Anything that fails before that leaves this space as it was and takes the
 * half-made app out of the other one.
 */
export class AppTransfers {
  private readonly running = new Map<string, { personId: string | null; abort: AbortController }>();

  constructor(private readonly d: AppTransferDeps) {}

  // Planning

  plan(input: Omit<TransferRequest, "approvedHash" | "transferId">): Plan {
    const { apps } = this.d;
    const { from, appId, toSpace, mode, withData, principal } = input;
    const read = apps.projects.readManifest(from, appId);
    if (!read.ok)
      throw new ApiError(
        "not_found",
        apps.projects.exists(from, appId)
          ? `The app can't be copied until its manifest is fixed:\n${read.problems.join("\n")}`
          : `There is no app ${appId} in this space.`,
      );
    const manifest = read.manifest;
    const installed = apps.store(from).get(appId);
    const target = this.d.space(toSpace);
    const blocked = this.blocked(input, target);
    const problem = blocked?.message ?? null;

    const takenNames = new Set(
      problem || !target ? [] : apps.list(toSpace).map((a) => a.name.trim().toLowerCase()),
    );
    const nameTaken = takenNames.has(manifest.name.trim().toLowerCase());
    const name = nameTaken ? freeName(manifest.name, takenNames) : manifest.name;

    const wanted = declaredCapabilities(manifest);
    const capabilities = wanted.map((capability) => ({
      capability,
      description: describeCapability(capability),
      added: capability !== "storage",
    }));
    const needsApproval = installed !== undefined && wanted.some((c) => c !== "storage");

    const db = installed ? this.databaseFile(from, appId) : null;
    const personValues =
      installed && withData
        ? this.personRows(from, appId, mode === "copy" ? principal.personId : undefined)
        : 0;
    const homes = installed && mode === "move" ? this.homeRows(from, appId) : 0;

    const includes = ["Its code, manifest and icon", "Its database schema and migrations"];
    if (manifest.tools.length > 0) includes.push(`Its ${plural(manifest.tools.length, "tool")} for agents`);
    if (installed && withData) {
      includes.push("Its data: the database's rows and the app's saved settings");
      if (personValues > 0)
        includes.push(
          mode === "copy"
            ? "Your own saved values for it"
            : `People's own saved values (${plural(personValues, "value")})`,
        );
      if (homes > 0) includes.push(`Home app choices (${plural(homes, "person", "people")})`);
    } else if (installed) includes.push("Fresh, empty data");

    const have = new Set(this.d.secretNames && target && !problem ? this.d.secretNames(toSpace) : []);
    const secrets = manifest.secrets.map((s) => ({
      name: s.name,
      reason: s.reason,
      presentThere: have.has(s.name),
    }));

    return {
      mode,
      appId,
      name,
      sourceName: manifest.name,
      nameTaken,
      targetAppId: mode === "move" ? appId : null,
      toSpace: { id: toSpace, name: target?.name ?? toSpace },
      installed: installed !== undefined,
      withData: installed !== undefined && withData,
      includes,
      data: {
        bytes: db?.bytes ?? 0,
        rows: 0,
        personValues,
        fileBytes: folderBytes(apps.projects.dir(from, appId)),
      },
      capabilities,
      manifestHash: manifestHash(manifest),
      needsApproval,
      secrets,
      notes: problem ? [] : this.notes(input, target?.name ?? toSpace, { homes, personValues }),
      problem,
    };
  }

  /** Why the app can't go to that space, with the error a copy or move answers. */
  private blocked(
    input: Omit<TransferRequest, "approvedHash" | "transferId">,
    target: { name: string; problem?: string } | undefined,
  ): { code: "forbidden" | "invalid_input" | "conflict" | "not_found"; message: string } | null {
    if (input.toSpace === input.from)
      return { code: "invalid_input", message: "The app is already in this space. Pick another one." };
    if (!target) return { code: "not_found", message: "There is no such space, or you can't see it." };
    if (target.problem) return { code: "invalid_input", message: target.problem };
    const decision = this.d.mayInstall(input.principal, input.toSpace);
    if (!decision.allowed) return { code: "forbidden", message: decision.message };
    if (input.mode === "move" && this.d.apps.projects.exists(input.toSpace, input.appId))
      return {
        code: "conflict",
        message: `${target.name} already has this app. Uninstall it there first, or copy it instead.`,
      };
    return null;
  }

  /** The plan with the database's row count, which needs the database worker. */
  async planWithRows(input: Omit<TransferRequest, "approvedHash" | "transferId">): Promise<Plan> {
    const plan = this.plan(input);
    if (plan.installed && plan.withData) plan.data.rows = await this.rowCount(input.from, input.appId);
    return plan;
  }

  /** What will change or stop working, one sentence each. */
  private notes(
    input: Omit<TransferRequest, "approvedHash" | "transferId">,
    targetName: string,
    counts: { homes: number; personValues: number },
  ): string[] {
    const { apps } = this.d;
    const read = apps.projects.readManifest(input.from, input.appId);
    if (!read.ok) return [];
    const manifest = read.manifest;
    const installed = apps.store(input.from).get(input.appId) !== undefined;
    const out: string[] = [];
    const shared = manifest.capabilities.flatMap((c) => {
      const p = parseCapability(c);
      return p.ok && p.capability.kind === "shared" ? [c] : [];
    });
    if (shared.length > 0)
      out.push(
        `Shared namespaces (${shared.join(", ")}) belong to each space, so there it starts with ${targetName}'s.`,
      );
    if (input.mode === "copy") {
      if (installed && input.withData)
        out.push("Only your own saved values come along; other people's stay here.");
      if (manifest.tools.length > 0)
        out.push(`The copy's tools are new tools with the new app's id; agents here keep using this app's.`);
      return out;
    }
    out.push(
      `It is removed from this space once it works in ${targetName}. Links to it here will say it isn't installed.`,
    );
    if (manifest.tools.length > 0)
      out.push(
        `Its tools keep their names (apps.${input.appId}.<tool>) but are called in ${targetName}; agents and automations here that call them will get "not found".`,
      );
    if (counts.homes > 0)
      out.push(
        `People who had it as their Home app here open Jobs instead; in ${targetName} it becomes their Home app unless they already have one.`,
      );
    if (installed && !input.withData)
      out.push("Its data here is deleted with it. Choose to bring the data to keep it.");
    if (manifest.capabilities.includes("tools:jobs.start"))
      out.push("Jobs it started stay here as ordinary jobs; it can't open them from the other space.");
    for (const file of this.automationsMentioning(input.from, input.appId))
      out.push(`The automation ${file} mentions this app and stays here, so it may stop working.`);
    return out;
  }

  // Doing it

  async run(input: TransferRequest): Promise<TransferResult> {
    const { apps } = this.d;
    const plan = this.plan(input);
    const blocked = this.blocked(input, this.d.space(input.toSpace));
    if (blocked) throw new ApiError(blocked.code, blocked.message);
    const { from, appId, toSpace, mode, withData, principal } = input;
    // Secret values are never copied; the answer names the ones the other space still lacks.
    const missing = plan.secrets.filter((s) => !s.presentThere).map((s) => s.name);
    const setUp =
      missing.length > 0
        ? [`Set ${missing.join(", ")} up in ${plan.toSpace.name}: secret values are never copied.`]
        : [];
    const answer = (status: TransferResult["status"], id: string | null): TransferResult => ({
      status,
      appId: id,
      spaceId: toSpace,
      name: plan.name,
      capabilities: plan.capabilities,
      manifestHash: plan.manifestHash,
      notes: status === "needs_approval" || status === "cancelled" ? [] : [...setUp, ...plan.notes],
    });
    // Only a signed-in person approves capabilities, and only the manifest they were shown (as apps.install).
    const approved = principal.caller === "session" && input.approvedHash === plan.manifestHash;
    if (plan.needsApproval && !approved) return answer("needs_approval", plan.targetAppId);

    const transferId = input.transferId ?? randomUUID();
    if (this.running.has(transferId))
      throw new ApiError("conflict", "A copy with that transferId is already running.");
    const abort = new AbortController();
    this.running.set(transferId, { personId: principal.personId ?? null, abort });

    const targetId = mode === "move" ? appId : newId("app");
    const source = apps.store(from).get(appId);
    const sourceDir = apps.projects.dir(from, appId);
    const appsRoot = join(apps.spaceFolder(toSpace), "apps");
    const staging = join(appsRoot, stagingName(targetId));
    const bringData = source !== undefined && withData;
    const files = listFiles(sourceDir);
    const dbFile = bringData ? this.databaseFile(from, appId) : null;
    const total = files.reduce((n, f) => n + f.bytes, 0) + (dbFile?.bytes ?? 0);
    let done = 0;
    const progress = (step: "files" | "data" | "installing" | "done", extra = 0) =>
      apps.publish(from, {
        appId,
        topic: "app.transfer",
        data: { transferId, step, done: Math.min(total, done + extra), total },
        ...(principal.personId ? { personId: principal.personId } : {}),
      });
    // A moving app is turned off while it is copied, so nobody writes data that would be left behind.
    const pausedSource = mode === "move" && source?.enabled === true;
    let created = false;
    try {
      if (pausedSource) apps.setEnabled(from, appId, false);
      progress("files");

      // 1. The folder, put together out of sight and then moved into place in one rename.
      rmSync(staging, { recursive: true, force: true });
      mkdirShared(staging, apps.spaceFolder(toSpace));
      for (const f of files) {
        checkAborted(abort.signal);
        const to = join(staging, ...f.path.split("/"));
        mkdirShared(join(to, ".."), apps.spaceFolder(toSpace));
        await copyTransferFile(sourceDir, staging, f.path);
        done += f.bytes;
        progress("files");
      }
      const manifestFile = join(staging, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
      manifest.id = targetId;
      manifest.name = plan.name;
      writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
      shareTree(staging);
      checkAborted(abort.signal);
      if (existsSync(join(appsRoot, targetId)))
        throw new ApiError("conflict", `${plan.toSpace.name} already has a folder for this app.`);
      renameSync(staging, join(appsRoot, targetId));
      created = true;

      // 2. The data: the database file, copied online so the app keeps working while it goes.
      if (bringData && dbFile) {
        progress("data");
        const before = done;
        await apps.appDatabase(from, appId).backupTo(apps.appDatabase(toSpace, targetId).path, {
          signal: abort.signal,
          onProgress: (s) => {
            done = before + (s.total > 0 ? Math.round((dbFile.bytes * s.done) / s.total) : 0);
            progress("data");
          },
        });
        done = before + dbFile.bytes;
      }
      checkAborted(abort.signal);

      // 3. Installed there, built and migrated (an empty database gets the whole schema).
      if (source) {
        progress("installing");
        const targetHash = apps.projects.readManifest(toSpace, targetId);
        const result = await apps.install(toSpace, targetId, {
          principal,
          approvedHash: targetHash.ok ? manifestHash(targetHash.manifest) : undefined,
        });
        if (result.status !== "installed")
          throw new ApiError(
            "forbidden",
            "The app asks for more than its storage, and only a signed-in person can approve that.",
          );
        if (!source.enabled) apps.setEnabled(toSpace, targetId, false);
        if (bringData) {
          copyPersonValues(
            apps,
            from,
            toSpace,
            appId,
            targetId,
            mode === "copy" ? principal.personId : undefined,
          );
          if (mode === "move") copyHomes(apps, from, toSpace, appId, targetId);
        }
      }
      checkAborted(abort.signal);
    } catch (error) {
      // Undo: nothing of the app is left in the other space, and this one is as it was.
      rmSync(staging, { recursive: true, force: true });
      if (created) await apps.discard(toSpace, targetId, { removeFiles: true });
      if (pausedSource) apps.setEnabled(from, appId, true);
      this.running.delete(transferId);
      if (abort.signal.aborted) return answer("cancelled", null);
      throw error;
    }

    // 4. Only now, with the app working there, does a move take it out of this space.
    const result = answer(mode === "move" ? "moved" : "copied", targetId);
    if (mode === "move") {
      try {
        await apps.discard(from, appId, { removeFiles: true });
      } catch (error) {
        result.notes.push(
          `It works in ${plan.toSpace.name}, but it couldn't be taken out of this space (${ApiError.from(error).message}). Uninstall it here.`,
        );
      }
    }
    this.running.delete(transferId);
    progress("done", total);
    return result;
  }

  /** Stops a copy the caller started; true when there was one to stop. */
  cancel(transferId: string, principal: Principal): boolean {
    const run = this.running.get(transferId);
    if (!run || run.personId !== (principal.personId ?? null)) return false;
    run.abort.abort();
    return true;
  }

  // Reading the source

  private databaseFile(spaceId: string, appId: string): { path: string; bytes: number } | null {
    const path = this.d.apps.appDatabase(spaceId, appId).path;
    if (!existsSync(path)) return null;
    let bytes = statSync(path).size;
    if (existsSync(`${path}-wal`)) bytes += statSync(`${path}-wal`).size;
    return { path, bytes };
  }

  private async rowCount(spaceId: string, appId: string): Promise<number> {
    const db = this.d.apps.appDatabase(spaceId, appId);
    const tables = await db.query(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\' and name not like '\\_\\_tp\\_%' escape '\\'",
    );
    let rows = 0;
    for (const t of tables.rows) {
      const r = await db.query(`select count(*) as n from "${String(t.name).replace(/"/g, '""')}"`);
      rows += Number(r.rows[0]?.n ?? 0);
    }
    const kv = await db.query("select count(*) as n from __tp_kv").catch(() => ({ rows: [{ n: 0 }] }));
    return rows + Number(kv.rows[0]?.n ?? 0);
  }

  private personRows(spaceId: string, appId: string, personId: string | undefined): number {
    const db = this.d.apps.spaceDb(spaceId);
    const row =
      personId === undefined
        ? db.get<{ n: number }>("select count(*) as n from app_person_storage where app_id = ?", [appId])
        : db.get<{ n: number }>(
            "select count(*) as n from app_person_storage where app_id = ? and user_id = ?",
            [appId, personId],
          );
    return Number(row?.n ?? 0);
  }

  private homeRows(spaceId: string, appId: string): number {
    return Number(
      this.d.apps
        .spaceDb(spaceId)
        .get<{ n: number }>("select count(*) as n from app_home where app_id = ?", [appId])?.n ?? 0,
    );
  }

  /** Automation files in the space that name the app, so a move can say they stay behind. */
  private automationsMentioning(spaceId: string, appId: string): string[] {
    const root = join(this.d.apps.spaceFolder(spaceId), "automations");
    if (!existsSync(root)) return [];
    const out: string[] = [];
    for (const f of listFiles(root)) {
      if (f.bytes > 256 * 1024 || out.length >= 20) continue;
      try {
        if (readFileSync(join(root, ...f.path.split("/")), "utf8").includes(appId))
          out.push(`/space/automations/${f.path}`);
      } catch {
        // Unreadable: nothing to say about it.
      }
    }
    return out;
  }
}

/** "Leads tracker (copy)", then "(copy 2)" and on, for a name the other space already uses. */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  const base = name.slice(0, 70);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? `${base} (copy)` : `${base} (copy ${n})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** The project's files with their sizes and modes, without installed packages, test screenshots or links. */
function listFiles(root: string): { path: string; bytes: number; mode: number }[] {
  const out: { path: string; bytes: number; mode: number }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIPPED.has(name)) continue;
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile())
        out.push({ path: relative(root, abs).split(sep).join("/"), bytes: st.size, mode: st.mode & 0o777 });
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function folderBytes(root: string): number {
  return listFiles(root).reduce((n, f) => n + f.bytes, 0);
}

function copyPersonValues(
  apps: AppService,
  from: string,
  to: string,
  appId: string,
  targetId: string,
  personId: string | undefined,
): void {
  const rows = apps
    .spaceDb(from)
    .all<{ user_id: string; key: string; value: string; version: number }>(
      "select user_id, key, value, version from app_person_storage where app_id = ?",
      [appId],
    )
    .filter((r) => personId === undefined || r.user_id === personId);
  const db = apps.spaceDb(to);
  db.transaction(() => {
    for (const r of rows)
      db.run(
        `insert into app_person_storage (app_id, user_id, key, value, version) values (?, ?, ?, ?, ?)
         on conflict (app_id, user_id, key) do update set value = excluded.value, version = excluded.version`,
        [targetId, r.user_id, r.key, r.value, r.version],
      );
  });
}

/** People's Home app choices follow a moved app, but never replace a Home app they chose there. */
function copyHomes(apps: AppService, from: string, to: string, appId: string, targetId: string): void {
  const rows = apps
    .spaceDb(from)
    .all<{ user_id: string; set_at: string }>("select user_id, set_at from app_home where app_id = ?", [
      appId,
    ]);
  const db = apps.spaceDb(to);
  db.transaction(() => {
    for (const r of rows)
      db.run(
        "insert into app_home (user_id, app_id, set_at) values (?, ?, ?) on conflict (user_id) do nothing",
        [r.user_id, targetId, r.set_at],
      );
  });
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new ApiError("conflict", "The copy was cancelled.");
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
