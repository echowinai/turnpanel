import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError, appTools, type Principal } from "@turnpanel/api";
import type { ProgramState } from "../automations/state.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import {
  type AppDatabase,
  type AppDatabases,
  hasSecondStatement,
  readMigrations,
  type SqlParams,
} from "./app-database.js";
import {
  appPageHeaders,
  appRuntimeId,
  appSourceDigest,
  type BuiltApp,
  buildApp,
  type DependencyInfo,
} from "./build.js";
import { servedAppPage } from "./host-scripts.js";
import { iconProblems, readIcon } from "./icon.js";
import type { DependencyInstaller } from "./installer.js";
import { type LintFinding, lintSource, personLookingColumns } from "./lint.js";
import { AppLogs } from "./logs.js";
import {
  type AppManifest,
  type CapabilityDiff,
  declaredCapabilities,
  describeCapability,
  diffCapabilities,
  filesAllowed,
  manifestHash,
  parseCapability,
} from "./manifest.js";
import { AppProjects, type ProjectFile } from "./project.js";
import { AppStore, type InstalledApp } from "./store.js";

type AppSummary = appTools.AppSummary;

const INSPECT_KEYS_MAX = 200;

/**
 * Why this SQL is not one read-only statement, or undefined when it is. Comments and string literals are
 * skipped, so a word inside a value is not mistaken for a keyword.
 */
export function readOnlyProblem(sql: string): string | undefined {
  if (hasSecondStatement(sql)) return "Send one statement at a time.";
  const bare = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .trim()
    .replace(/;\s*$/, "");
  if (!/^(select|with)\b/i.test(bare))
    return "apps.query runs a single SELECT (or WITH ... SELECT). It can't change data.";
  if (/\b(insert|update|delete|drop|create|alter|attach|detach|pragma|vacuum|reindex)\b/i.test(bare)) {
    return "apps.query is read-only: a statement with insert, update, delete, create, drop, alter, attach, detach, pragma or vacuum is refused.";
  }
  return undefined;
}

/** What the renderer needs to run an app the way a person would meet it (apps.md section 4). */
export interface AppRenderInput {
  appId: string;
  html: string;
  /** The headers the server would serve the page with, CSP included, so the page is held to the same rules. */
  headers: Record<string, string>;
  /** The app's project folder: its `db/*.sql` migrations build the scratch database the app runs against. */
  projectDir: string;
  /** The capabilities the app asks for; calls outside them fail as they would for a person. */
  capabilities: string[];
  themes: ("light" | "dark")[];
  widths: number[];
  steps: unknown[];
  /** The host folder the screenshots are written to, and the path an agent opens them by. */
  outDir: string;
  agentDir: string;
}

export interface AppRenderResult {
  screenshots: { theme: "light" | "dark"; width: number; path: string }[];
  console: string[];
  errors: string[];
  lint: LintFinding[];
}

/** What a browser, when there is one, adds to apps.test (apps.md section 4). Absent: the test says so. */
export interface AppRenderer {
  render(input: AppRenderInput): Promise<AppRenderResult>;
}

export interface AppsSpace {
  db: Database;
  state: ProgramState;
}

export interface AppsDeps {
  space(spaceId: string): AppsSpace;
  /** The host folder behind /space: `<data>/spaces/<id>/folder/`. */
  folder(spaceId: string): string;
  /** `<data>/spaces/<id>`: where the databases and built pages live. */
  dataDir(spaceId: string): string;
  hub: Hub;
  databases: AppDatabases;
  /** Tools an app may declare with `tools:<name>`: the registry's tools exposed to apps. */
  callableTools(): readonly string[];
  installer?: DependencyInstaller;
  renderer?: AppRenderer;
  clock?: () => Date;
}

export interface CapabilityChange {
  capability: string;
  description: string;
  added: boolean;
}

export interface InstallResult {
  status: "installed" | "needs_approval";
  appId: string;
  version: string;
  manifestHash: string;
  updated: boolean;
  capabilities: CapabilityChange[];
  diff: CapabilityDiff;
}

export interface TestResult {
  ok: boolean;
  build: { ok: boolean; errors: string[]; warnings: string[]; bytes: number };
  problems: string[];
  dependencies: DependencyInfo[];
  capabilities: string[];
  rendered: boolean;
  renderNote: string | null;
  screenshots: { theme: "light" | "dark"; width: number; path: string }[];
  console: string[];
  errors: string[];
  lint: LintFinding[];
}

interface BuildRecord {
  scriptHash: string;
  styleHash: string;
  buildId: string;
  /** The host runtime it was built with (appRuntimeId); absent on builds made before it was recorded. */
  runtime?: string;
  /** The app's own files that went in and their digest at install, so a rebuild can tell the source is unchanged. */
  sources?: { files: string[]; digest: string };
}

/** Why an installed app's build was or wasn't refreshed onto the current runtime (AppService.refreshBuild). */
export type BuildRefresh = "current" | "rebuilt" | "source-changed" | "no-build" | "failed";

/** How long a failed rebuild onto the current runtime is remembered before an open tries it again (AppService.refreshBuild). */
export const REFRESH_RETRY_MS = 60 * 60_000;

/** Where apps.test leaves its screenshots, inside the app's folder (hidden, so it is not part of the app). */
export const TEST_DIR = ".test";

const NO_RENDERER_NOTE =
  "No browser is available to render the app here yet, so there are no screenshots. The build, capabilities and source checks above still apply.";

/** The topic live data for open apps travels on (api.md §4). */
export function appsTopic(spaceId: string): `space:${string}:apps` {
  return `space:${spaceId}:apps`;
}

/**
 * Apps in spaces: the projects in the space's folder, their builds, installs, grants and databases. The tools
 * and the bridge both go through here, so there is one place that decides what an install means.
 */
export class AppService {
  readonly projects: AppProjects;
  readonly logs: AppLogs;
  private readonly stores = new Map<string, AppStore>();
  private readonly refreshing = new Map<string, Promise<BuildRefresh>>();
  // Rebuilds that failed, by app, the build they failed to replace and when, so each open of that build doesn't run
  // it again (a failed rebuild may have waited on the npm registry) until REFRESH_RETRY_MS has passed.
  private readonly failedRefresh = new Map<string, { buildId: string; at: number }>();

  constructor(private readonly deps: AppsDeps) {
    this.projects = new AppProjects((spaceId) => deps.folder(spaceId));
    this.logs = new AppLogs(deps.clock);
  }

  store(spaceId: string): AppStore {
    let s = this.stores.get(spaceId);
    if (!s) {
      s = new AppStore(this.deps.space(spaceId).db);
      this.stores.set(spaceId, s);
    }
    return s;
  }

  appDatabase(spaceId: string, appId: string): AppDatabase {
    return this.deps.databases.get(spaceId, appId);
  }

  // Reading

  list(spaceId: string): AppSummary[] {
    const installed = new Map(
      this.store(spaceId)
        .list()
        .map((a) => [a.id, a]),
    );
    const out: AppSummary[] = [];
    for (const appId of new Set([...installed.keys(), ...this.projects.appIds(spaceId)])) {
      const app = installed.get(appId);
      if (app) {
        out.push(
          summary(
            app.manifest,
            "installed",
            app.enabled,
            app.grants.capabilities,
            null,
            this.iconUrl(spaceId, app.manifest),
          ),
        );
        continue;
      }
      const read = this.projects.readManifest(spaceId, appId);
      if (read.ok)
        out.push(
          summary(
            read.manifest,
            "draft",
            false,
            declaredCapabilities(read.manifest),
            null,
            this.iconUrl(spaceId, read.manifest),
          ),
        );
      else {
        out.push({
          id: appId,
          name: appId,
          description: "",
          version: "0.0.0",
          status: "draft",
          enabled: false,
          capabilities: [],
          views: [],
          iconUrl: null,
          problem: read.problems.join(" "),
        });
      }
    }
    return out;
  }

  /** The installed app, or a plain error (an app that isn't installed has no data and no rights). */
  installed(spaceId: string, appId: string): InstalledApp {
    const app = this.store(spaceId).get(appId);
    if (!app)
      throw new ApiError(
        "not_found",
        `${appId} isn't installed in this space. Install it with apps.install first.`,
      );
    return app;
  }

  // Building

  async test(
    spaceId: string,
    appId: string,
    options: { theme: "light" | "dark" | "both"; steps?: unknown[] },
  ): Promise<TestResult> {
    const read = this.projects.readManifest(spaceId, appId);
    if (!read.ok) return failedTest(read.problems);
    const problems = this.manifestProblems(spaceId, read.manifest);
    const lint = lintSource(this.sourceFiles(spaceId, appId));
    const outcome = await this.build(spaceId, appId, read.manifest);
    const capabilities = declaredCapabilities(read.manifest);
    if (!outcome.ok) {
      return {
        ok: false,
        build: { ok: false, errors: outcome.errors, warnings: outcome.warnings, bytes: 0 },
        problems,
        dependencies: [],
        capabilities,
        rendered: false,
        renderNote: null,
        screenshots: [],
        console: [],
        errors: [],
        lint,
      };
    }
    const themes = options.theme === "both" ? (["light", "dark"] as const) : ([options.theme] as const);
    let rendered = false;
    let renderNote: string | null = NO_RENDERER_NOTE;
    let screenshots: TestResult["screenshots"] = [];
    let consoleLines: string[] = [];
    let errors: string[] = [];
    const findings = [...lint];
    if (this.deps.renderer) {
      try {
        const r = await this.deps.renderer.render({
          appId,
          html: servedAppPage(outcome.built.html),
          headers: appPageHeaders(outcome.built),
          projectDir: this.projects.dir(spaceId, appId),
          capabilities,
          themes: [...themes],
          widths: [390, 1280],
          steps: options.steps ?? [],
          outDir: join(this.projects.dir(spaceId, appId), TEST_DIR),
          agentDir: `/space/apps/${appId}/${TEST_DIR}`,
        });
        rendered = true;
        renderNote = null;
        screenshots = r.screenshots;
        consoleLines = r.console;
        errors = r.errors;
        findings.push(...r.lint);
      } catch (error) {
        renderNote = `The app could not be rendered: ${error instanceof Error ? error.message : String(error)} The build, capabilities and source checks above still apply.`;
      }
    }
    const migrations = this.migrationSql(spaceId, appId);
    for (const column of personLookingColumns(migrations)) {
      findings.push({
        rule: "private-data",
        blocking: false,
        message: `The database has a column that looks personal (${column}). Everyone who can open the app can read the whole database; keep private values in person storage.`,
      });
    }
    const blocking = findings.some((f) => f.blocking);
    return {
      ok: problems.length === 0 && !blocking && errors.length === 0,
      build: { ok: true, errors: [], warnings: outcome.warnings, bytes: outcome.built.bytes },
      problems,
      dependencies: outcome.built.dependencies,
      capabilities,
      rendered,
      renderNote,
      screenshots,
      console: consoleLines,
      errors,
      lint: findings,
    };
  }

  /** Problems with the manifest beyond its shape: tools an app may not declare. */
  /** Where the UI loads the app's icon from, or null when it has none (or it isn't acceptable). */
  iconUrl(spaceId: string, manifest: AppManifest): string | null {
    const icon = readIcon(this.projects.dir(spaceId, manifest.id), manifest.icon);
    return icon
      ? `/app-icon/${encodeURIComponent(spaceId)}/${encodeURIComponent(manifest.id)}?v=${icon.version}`
      : null;
  }

  /** The icon's SVG text for the icon route. */
  iconSvg(spaceId: string, appId: string): string | null {
    const read = this.projects.readManifest(spaceId, appId);
    return read.ok ? (readIcon(this.projects.dir(spaceId, appId), read.manifest.icon)?.svg ?? null) : null;
  }

  private manifestProblems(spaceId: string, manifest: AppManifest): string[] {
    const callable = new Set(this.deps.callableTools());
    const problems: string[] = iconProblems(this.projects.dir(spaceId, manifest.id), manifest.icon);
    for (const c of manifest.capabilities) {
      const p = parseCapability(c);
      if (p.ok && p.capability.kind === "tools" && !callable.has(p.capability.tool)) {
        problems.push(
          `manifest.json capabilities: ${p.capability.tool} isn't a tool apps can call. Apps can call: ${[...callable].sort().join(", ")}.`,
        );
      }
    }
    if (manifest.libs.length > 0) {
      problems.push(
        `manifest.json libs: ${manifest.libs.join(", ")} isn't available in this build yet. Remove it, or add the package as a dependency.`,
      );
    }
    return problems;
  }

  private async build(spaceId: string, appId: string, manifest: AppManifest) {
    const dir = this.projects.dir(spaceId, appId);
    try {
      await this.deps.installer?.install(dir, manifest.dependencies);
    } catch (error) {
      const e = ApiError.from(error);
      return { ok: false as const, errors: [e.message], warnings: [] as string[] };
    }
    if (Object.keys(manifest.dependencies).length > 0 && !this.deps.installer) {
      return {
        ok: false as const,
        errors: ["This app lists npm dependencies, but installing them isn't set up on this server."],
        warnings: [] as string[],
      };
    }
    return buildApp(dir, manifest);
  }

  private sourceFiles(spaceId: string, appId: string) {
    const dir = this.projects.dir(spaceId, appId);
    return this.projects
      .list(spaceId, appId)
      .filter((p) => /\.(css|jsx|tsx|js)$/.test(p))
      .map((p) => ({ path: p, text: readFileSync(join(dir, p), "utf8") }));
  }

  private migrationSql(spaceId: string, appId: string): string {
    try {
      return readMigrations(this.projects.dir(spaceId, appId))
        .map((m) => m.sql)
        .join("\n");
    } catch {
      return "";
    }
  }

  // Installing

  async install(
    spaceId: string,
    appId: string,
    by: { principal: Principal; approvedHash?: string | undefined; confirmedDirectly?: boolean | undefined },
  ): Promise<InstallResult> {
    const read = this.projects.readManifest(spaceId, appId);
    if (!read.ok)
      throw new ApiError("invalid_input", `The app can't be installed yet:\n${read.problems.join("\n")}`);
    const manifest = read.manifest;
    const problems = this.manifestProblems(spaceId, manifest);
    if (problems.length > 0)
      throw new ApiError("invalid_input", `The app can't be installed yet:\n${problems.join("\n")}`);

    const outcome = await this.build(spaceId, appId, manifest);
    if (!outcome.ok)
      throw new ApiError(
        "invalid_input",
        `The app doesn't build, so it wasn't installed:\n${outcome.errors.join("\n")}`,
      );
    const blocking = lintSource(this.sourceFiles(spaceId, appId)).filter((f) => f.blocking);
    if (blocking.length > 0) {
      throw new ApiError(
        "invalid_input",
        `The app has accessibility problems that block install. Fix them and run apps.test:\n${blocking.map((f) => f.message).join("\n")}`,
      );
    }

    const store = this.store(spaceId);
    const existing = store.get(appId);
    const hash = manifestHash(manifest);
    const wanted = declaredCapabilities(manifest);
    const had = existing?.grants.capabilities ?? ["storage"];
    const diff = diffCapabilities(had, wanted);
    const newlyAsked = diff.added.filter((c) => c !== "storage");
    const changes: CapabilityChange[] = wanted.map((capability) => ({
      capability,
      description: describeCapability(capability),
      added: !had.includes(capability),
    }));
    const result = (status: InstallResult["status"]): InstallResult => ({
      status,
      appId,
      version: manifest.version,
      manifestHash: hash,
      updated: existing !== undefined,
      capabilities: changes,
      diff,
    });

    // Only a signed-in person can approve, and only the manifest they were shown.
    const reviewed = by.principal.caller === "director" && by.confirmedDirectly;
    if (reviewed && by.approvedHash !== hash)
      throw new ApiError("conflict", "The manifest changed. Review the new capabilities before installing.");
    const approved = (by.principal.caller === "session" || reviewed) && by.approvedHash === hash;
    if (newlyAsked.length > 0 && !approved) return result("needs_approval");

    const db = this.appDatabase(spaceId, appId);
    // A failing migration throws before anything below changes, so the old code and data stay together.
    await db.migrate(readMigrations(this.projects.dir(spaceId, appId)));

    this.writeBuild(spaceId, appId, outcome.built);
    const now = (this.deps.clock?.() ?? new Date()).toISOString();
    store.save({
      id: appId,
      version: manifest.version,
      manifest,
      grants: {
        capabilities: wanted,
        grantedBy: by.principal.personId ?? null,
        grantedAt: now,
        manifestHash: hash,
      },
      installedBy: existing?.installedBy ?? by.principal.personId ?? null,
      installedAt: existing?.installedAt ?? now,
      enabled: existing?.enabled ?? true,
    });
    this.deps.hub.publish(appsTopic(spaceId), {
      appId,
      topic: "app.changed",
      data: { version: manifest.version },
    });
    return result("installed");
  }

  // The Home app (apps.md section 3a)

  /** A person's Home app in the space, or null when they chose none. */
  home(spaceId: string, personId: string): string | null {
    return this.store(spaceId).home(personId);
  }

  /** Sets or clears a person's Home app. Only an installed app that is turned on can be one. */
  setHome(spaceId: string, personId: string, appId: string | null): string | null {
    if (appId !== null) {
      const app = this.installed(spaceId, appId);
      if (!app.enabled)
        throw new ApiError(
          "conflict",
          `${app.manifest.name} is turned off. Turn it on from the Apps page first.`,
        );
    }
    this.store(spaceId).setHome(personId, appId, (this.deps.clock?.() ?? new Date()).toISOString());
    return this.home(spaceId, personId);
  }

  async uninstall(spaceId: string, appId: string, options: { removeFiles: boolean }): Promise<void> {
    this.installed(spaceId, appId);
    await this.discard(spaceId, appId, options);
  }

  /**
   * Takes an app out of a space, installed or not: its database, its row (people's saved values and Home app
   * choices go with it), logs and build, and with `removeFiles` its folder. Uninstall, the end of a move and the
   * undoing of a copy that didn't finish all go through here.
   */
  async discard(spaceId: string, appId: string, options: { removeFiles: boolean }): Promise<void> {
    await this.deps.databases.drop(spaceId, appId, true);
    this.store(spaceId).delete(appId);
    this.logs.clear(spaceId, appId);
    rmSync(this.buildDir(spaceId, appId), { recursive: true, force: true });
    if (options.removeFiles) this.projects.remove(spaceId, appId);
    this.changed(spaceId, appId, { removed: true });
  }

  /** Turns an installed app on or off: off, its page, tools and data calls are refused. */
  setEnabled(spaceId: string, appId: string, enabled: boolean): void {
    const app = this.installed(spaceId, appId);
    if (app.enabled === enabled) return;
    this.store(spaceId).save({ ...app, enabled });
    this.changed(spaceId, appId, { enabled });
  }

  /** Tells open pages and lists that the app changed (installed, removed, turned on or off). */
  changed(spaceId: string, appId: string, data: Record<string, unknown>): void {
    this.deps.hub.publish(appsTopic(spaceId), { appId, topic: "app.changed", data });
  }

  /** The host folder behind the space's /space. */
  spaceFolder(spaceId: string): string {
    return this.deps.folder(spaceId);
  }

  /** The space's database (the apps table, people's saved values, Home app choices). */
  spaceDb(spaceId: string): Database {
    return this.deps.space(spaceId).db;
  }

  /** Copies or moves report their progress here, on the space's apps topic, for the person who started them. */
  publish(
    spaceId: string,
    event: { appId: string; topic: "app.transfer"; data: unknown; personId?: string },
  ) {
    this.deps.hub.publish(appsTopic(spaceId), event);
  }

  // Serving

  private buildDir(spaceId: string, appId: string): string {
    return join(this.deps.dataDir(spaceId), "apps", `${appId}.build`);
  }

  private writeBuild(spaceId: string, appId: string, built: BuiltApp): void {
    const dir = this.buildDir(spaceId, appId);
    mkdirSync(dir, { recursive: true });
    const buildId = createHash("sha256").update(built.html).digest("hex").slice(0, 16);
    writeFileSync(join(dir, "index.html"), built.html);
    const record: BuildRecord = {
      scriptHash: built.scriptHash,
      styleHash: built.styleHash,
      buildId,
      runtime: built.runtime,
      sources: built.sources,
    };
    writeFileSync(join(dir, "build.json"), JSON.stringify(record));
  }

  /** Whether the installed app's build was made with an older host runtime (SDK, React or base stylesheet). */
  buildIsStale(spaceId: string, appId: string): boolean {
    const record = this.buildRecord(spaceId, appId);
    return record !== undefined && record.runtime !== appRuntimeId();
  }

  /**
   * Rebuilds an installed app on the current runtime when its build is older, so fixes in the SDK (such as lists
   * that refresh without flicker) reach apps that were installed before them, without anyone editing the app. It
   * only rebuilds the source that was installed: when the app's files changed since (an edit not yet installed),
   * it leaves the build alone, because shipping that edit is apps.install's decision. Grants, data and the manifest
   * stay as they are. A rebuild tells open pages (`app.changed`), which open the new build.
   */
  refreshBuild(spaceId: string, appId: string): Promise<BuildRefresh> {
    const key = `${spaceId}/${appId}`;
    const running = this.refreshing.get(key);
    if (running) return running;
    const buildId = this.buildRecord(spaceId, appId)?.buildId;
    const now = (this.deps.clock?.() ?? new Date()).getTime();
    const failed = this.failedRefresh.get(key);
    if (failed && failed.buildId === buildId && now - failed.at < REFRESH_RETRY_MS)
      return Promise.resolve("failed");
    const work = this.rebuildIfUnchanged(spaceId, appId)
      .then((outcome) => {
        if (outcome === "failed" && buildId) this.failedRefresh.set(key, { buildId, at: now });
        else this.failedRefresh.delete(key);
        return outcome;
      })
      .finally(() => this.refreshing.delete(key));
    this.refreshing.set(key, work);
    return work;
  }

  private async rebuildIfUnchanged(spaceId: string, appId: string): Promise<BuildRefresh> {
    const record = this.buildRecord(spaceId, appId);
    const app = this.store(spaceId).get(appId);
    if (!record || !app) return "no-build";
    if (record.runtime === appRuntimeId()) return "current";
    if (!this.sourceUnchanged(spaceId, appId, record)) return "source-changed";
    const read = this.projects.readManifest(spaceId, appId);
    if (!read.ok || manifestHash(read.manifest) !== app.grants.manifestHash) return "source-changed";
    const outcome = await this.build(spaceId, appId, read.manifest);
    if (!outcome.ok) {
      this.logs.add(spaceId, appId, {
        level: "warn",
        source: "bridge",
        message: `The app couldn't be rebuilt on the current runtime, so it keeps its last build: ${outcome.errors.join(" ")}`,
        personId: null,
        view: null,
      });
      return "failed";
    }
    // Built from the same files as before: anything else is an edit to install, not a refresh.
    if (record.sources && outcome.built.sources.digest !== record.sources.digest) return "source-changed";
    this.writeBuild(spaceId, appId, outcome.built);
    this.deps.hub.publish(appsTopic(spaceId), {
      appId,
      topic: "app.changed",
      data: { version: app.version, rebuilt: true },
    });
    return "rebuilt";
  }

  /**
   * Whether the project's files are the ones that were installed. Builds that recorded their sources compare the
   * digest; older builds didn't, so they count as unchanged only when no file in the folder is newer than the build.
   */
  private sourceUnchanged(spaceId: string, appId: string, record: BuildRecord): boolean {
    const dir = this.projects.dir(spaceId, appId);
    if (record.sources) return appSourceDigest(dir, record.sources.files) === record.sources.digest;
    let builtAt: number;
    try {
      builtAt = statSync(join(this.buildDir(spaceId, appId), "index.html")).mtimeMs;
    } catch {
      return false;
    }
    return this.projects
      .list(spaceId, appId)
      .filter((path) => !path.startsWith("bin/"))
      .every((path) => statSync(join(dir, path)).mtimeMs <= builtAt);
  }

  private buildRecord(spaceId: string, appId: string): BuildRecord | undefined {
    const file = join(this.buildDir(spaceId, appId), "build.json");
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as BuildRecord;
    } catch {
      return undefined;
    }
  }

  /** The installed app's built page and the hashes its CSP needs; undefined when it has no build on disk. */
  builtPage(
    spaceId: string,
    appId: string,
  ): { html: string; scriptHash: string; styleHash: string; buildId: string } | undefined {
    const dir = this.buildDir(spaceId, appId);
    if (!existsSync(join(dir, "index.html")) || !existsSync(join(dir, "build.json"))) return undefined;
    const record = JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as BuildRecord;
    return { html: readFileSync(join(dir, "index.html"), "utf8"), ...record };
  }

  // Debugging

  /** The app's manifest, build, grants, tables and storage key names; never a stored value. */
  async inspect(spaceId: string, appId: string) {
    const app = this.installed(spaceId, appId);
    const db = this.appDatabase(spaceId, appId);
    const info = await db.info();
    const named = await db.query(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\' and name not like '\\_\\_tp\\_%' escape '\\' order by name",
    );
    const tables = [];
    for (const row of named.rows) {
      const name = String(row.name);
      const quoted = `"${name.replace(/"/g, '""')}"`;
      const columns = await db.query(`pragma table_info(${quoted})`);
      const count = await db.query(`select count(*) as n from ${quoted}`);
      tables.push({
        name,
        rows: Number(count.rows[0]?.n ?? 0),
        columns: columns.rows.map((c) => ({
          name: String(c.name),
          type: String(c.type ?? ""),
          notNull: Number(c.notnull) === 1,
          primaryKey: Number(c.pk) > 0,
        })),
      });
    }
    const keys = await db.kvList("", INSPECT_KEYS_MAX + 1);
    return {
      appId,
      name: app.manifest.name,
      version: app.version,
      buildId: this.builtPage(spaceId, appId)?.buildId ?? null,
      enabled: app.enabled,
      installedAt: app.installedAt,
      manifest: app.manifest as unknown as Record<string, unknown>,
      capabilities: app.grants.capabilities,
      tools: app.manifest.tools.map((t) => ({
        name: `apps.${appId}.${t.name}`,
        description: t.description,
        program: `bin/${t.program}`,
        programExists: existsSync(join(this.projects.dir(spaceId, appId), "bin", t.program)),
      })),
      database: { version: info.version, bytes: info.bytes, tables },
      storage: { appKeys: keys.slice(0, INSPECT_KEYS_MAX), truncated: keys.length > INSPECT_KEYS_MAX },
    };
  }

  /** One read-only statement on the app's database. The worker's authorizer refuses writes too; this refuses them first, in words. */
  async query(spaceId: string, appId: string, sql: string, params: SqlParams) {
    this.installed(spaceId, appId);
    const problem = readOnlyProblem(sql);
    if (problem) throw new ApiError("invalid_input", problem);
    const r = await this.appDatabase(spaceId, appId).query(sql, params);
    const max = appTools.APPS_QUERY_MAX_ROWS;
    return {
      columns: r.columns,
      rows: r.rows.slice(0, max),
      truncated: r.truncated || r.rows.length > max,
    };
  }

  // Files

  /**
   * Whether an app may touch a path through the file tools: only under a `files:<path>` capability it was
   * granted. Wire this as `SpaceFiles`'s `appMayAccess`.
   */
  mayAccessFiles(principal: Principal, spaceId: string, path: string, mode: "read" | "write"): boolean {
    if (!principal.appId) return false;
    const app = this.store(spaceId).get(principal.appId);
    return app?.enabled === true && filesAllowed(app.grants.capabilities, path, mode);
  }

  /** Writes files through the project rules; returns the manifest's problems right away. */
  write(spaceId: string, appId: string, files: readonly ProjectFile[], deletions: readonly string[]) {
    const result = this.projects.write(spaceId, appId, files, deletions);
    const read = this.projects.readManifest(spaceId, appId);
    const problems = read.ok ? this.manifestProblems(spaceId, read.manifest) : read.problems;
    return { ...result, problems };
  }
}

function summary(
  manifest: AppManifest,
  status: "draft" | "installed",
  enabled: boolean,
  capabilities: string[],
  problem: string | null,
  iconUrl: string | null,
): AppSummary {
  return {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    version: manifest.version,
    status,
    enabled,
    capabilities,
    views: manifest.views,
    iconUrl,
    problem,
  };
}

function failedTest(problems: string[]): TestResult {
  return {
    ok: false,
    build: { ok: false, errors: [], warnings: [], bytes: 0 },
    problems,
    dependencies: [],
    capabilities: [],
    rendered: false,
    renderNote: null,
    screenshots: [],
    console: [],
    errors: [],
    lint: [],
  };
}
