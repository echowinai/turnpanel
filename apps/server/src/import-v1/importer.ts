import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ApiError } from "@turnpanel/api";
import {
  IMPORT_STEPS,
  type ImportAttention,
  type ImportDetection,
  type ImportProgressEvent,
  type ImportReport,
  type ImportStatus,
  type ImportStepId,
} from "@turnpanel/api/tools/import";
import { isConversationMessage } from "./chat-events.js";
import { Ctx, listFiles, loadV1Data, STEP_LABELS, type V1Data } from "./context.js";
import type { ImportDeps } from "./deps.js";
import { emptyJournal, Journal, type JournalInput } from "./journal.js";
import { buildManifest, checkUntouched, listV1Files, readManifest, writeManifest } from "./manifest.js";
import { type DetectOptions, detectV1Layout, hasV1Data, type V1Layout, v1PlacesChecked } from "./paths.js";
import { automationsStep, integrationsStep, modelsStep, secretsStep, settingsStep } from "./step-config.js";
import { appsStep, contentStep, scriptsStep } from "./step-content.js";
import { jobsStep } from "./step-jobs.js";
import { peopleStep, spacesStep } from "./step-people.js";
import { conversationFiles, readApps, readChat, readScripts } from "./v1-read.js";

/**
 * The one v1 importer (docs/specs/v1-migration.md): detects an install, records a manifest, runs the
 * steps in order with progress on `workspace:import`, resumes where it stopped, verifies against the
 * manifest, and ends with a report. It reads v1's folders and never changes them.
 */

const STEP_FNS: Partial<Record<ImportStepId, (ctx: Ctx) => Promise<void>>> = {
  people: peopleStep,
  spaces: spacesStep,
  space_content: contentStep,
  jobs: jobsStep,
  scripts: scriptsStep,
  apps: appsStep,
  secrets: secretsStep,
  models: modelsStep,
  integrations: integrationsStep,
  automations: automationsStep,
  settings: settingsStep,
};

const DAY = 24 * 3600 * 1000;
export const KEEP_V1_DAYS = 30;

export const NOT_IMPORTED: { what: string; reason: string }[] = [
  {
    what: "MARS models and settings, hybrid routing and the command guard",
    reason: "They were removed in v2.",
  },
  { what: "The API gateway's keys and settings, and the ROI calculator", reason: "They were removed in v2." },
  {
    what: "The agent browser's cookies and signed-in sites",
    reason: "v1's Chromium profile is tied to v1's app and can't move into a VM; agents sign in again.",
  },
  {
    what: "Web sessions and the emoji pairing",
    reason: "People sign in again with the password or link they are given.",
  },
  { what: "Usage history and tool-usage statistics", reason: "v2 starts its own." },
  { what: "The managed Python runtime and its packages", reason: "Spaces bring their own tools." },
  {
    what: "Developer settings, profiles' separate settings and the beta agreement acceptance",
    reason: "Nothing is re-asked.",
  },
];

/** An ApiError says what to do; anything else is shown as it is, because the person is looking at a log and needs the cause. */
function errorText(err: unknown): string {
  return err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
}

export class V1Importer {
  private running: Promise<void> | undefined;
  private journal: Journal | undefined;

  constructor(private readonly deps: ImportDeps) {}

  private now(): string {
    return (this.deps.clock?.() ?? new Date()).toISOString();
  }

  private alreadyImported(): boolean {
    const row = this.deps.cluster.get<{ settings: string }>("select settings from workspace limit 1");
    if (!row) return false;
    try {
      return (JSON.parse(row.settings) as Record<string, unknown>).migrated_from_v1 !== undefined;
    } catch {
      return false;
    }
  }

  // ---- detect ----------------------------------------------------------------------------------

  /** Detection's places, with v1's folders named by hand (checked first) in place of the usual ones. */
  private where(
    folders: { appData?: string | undefined; agentsRoot?: string | undefined } = {},
  ): DetectOptions {
    for (const [name, path] of Object.entries(folders)) {
      if (path === undefined) continue;
      if (!isAbsolute(path))
        throw new ApiError("invalid_input", `${path} isn't a full path. Give the whole path, from /.`);
      let dir = false;
      try {
        dir = statSync(path).isDirectory();
      } catch {
        // Not there.
      }
      if (!dir) throw new ApiError("not_found", `There is no folder at ${path} on this machine.`);
      if (name === "appData" && !hasV1Data(path))
        throw new ApiError(
          "invalid_input",
          `${path} doesn't look like v1's application data: it has none of settings.json, users.json, schedules.json or mcp-servers.json.`,
        );
      if (name === "agentsRoot" && !existsSync(join(path, "agent.json")) && !existsSync(join(path, "agents")))
        throw new ApiError(
          "invalid_input",
          `${path} doesn't look like v1's agents tree: it has no agent.json and no agents folder.`,
        );
    }
    return {
      ...this.deps.detect,
      ...(folders.appData ? { appDataOverride: folders.appData } : {}),
      ...(folders.agentsRoot ? { agentsRootOverride: folders.agentsRoot } : {}),
    };
  }

  detect(folders: { appData?: string | undefined; agentsRoot?: string | undefined } = {}): ImportDetection {
    const where = this.where(folders);
    const layout = detectV1Layout(where);
    const checked = v1PlacesChecked(where);
    const empty = {
      spaces: 0,
      people: 0,
      conversations: 0,
      scripts: 0,
      apps: 0,
      schedules: 0,
      models: 0,
      bytes: 0,
    };
    if (!layout) {
      return {
        found: false,
        alreadyImported: this.alreadyImported(),
        agentsRoots: [],
        appData: null,
        summary: empty,
        canRunSpaces: this.deps.canRunSpaces,
        checked,
      };
    }
    const v1 = loadV1Data(layout);
    let conversations = 0;
    let scripts = 0;
    let apps = 0;
    for (const s of v1.spaces) {
      conversations += conversationFiles(s).length;
      scripts += readScripts(s).length;
      apps += readApps(s).length;
    }
    let bytes = 0;
    for (const f of listV1Files(layout)) bytes += statSync(f.abs).size;
    return {
      found: true,
      alreadyImported: this.alreadyImported(),
      agentsRoots: layout.locations
        .filter((l) => l.agentsRoot)
        .map((l) => ({ profileId: l.profileId, profileName: l.profileName, path: l.agentsRoot })),
      appData: layout.appData,
      summary: {
        spaces: v1.spaces.length,
        people: v1.users.length + 1,
        conversations,
        scripts,
        apps,
        schedules: v1.schedules.length,
        models: v1.models.length,
        bytes,
      },
      canRunSpaces: this.deps.canRunSpaces,
      checked,
    };
  }

  // ---- running ---------------------------------------------------------------------------------

  /** Starts the import, or carries on with an interrupted one. Returns at once; follow it on `workspace:import`. */
  async start(
    input: {
      ownerEmail?: string | undefined;
      ownerName?: string | undefined;
      appData?: string | undefined;
      agentsRoot?: string | undefined;
    } = {},
  ): Promise<ImportStatus> {
    if (this.running) return this.status();
    const existing = Journal.exists(this.deps.dataDir) ? this.openJournal({}) : undefined;
    // Folders named now win; an interrupted import carries on from the ones it started with.
    const folders = {
      appData: input.appData ?? existing?.data.input.appData,
      agentsRoot: input.agentsRoot ?? existing?.data.input.agentsRoot,
    };
    const layout = detectV1Layout(this.where(folders));
    if (this.alreadyImported() && !(existing && existing.data.finishedAt === null)) {
      throw new ApiError(
        "conflict",
        "This organization was already imported from v1. Read the report, or delete the organization's data to import again.",
      );
    }
    if (!layout) {
      throw new ApiError(
        "not_found",
        "There is no v1 install on this machine to import. If v1 keeps its data somewhere else, tell the server where.",
      );
    }
    const clean: JournalInput = {};
    if (input.ownerEmail) clean.ownerEmail = input.ownerEmail;
    if (input.ownerName) clean.ownerName = input.ownerName;
    if (folders.appData) clean.appData = folders.appData;
    if (folders.agentsRoot) clean.agentsRoot = folders.agentsRoot;
    const journal = existing ?? this.openJournal(clean);
    this.journal = journal;
    // Answers given when starting again win over what was given the first time.
    Object.assign(journal.data.input, clean);
    journal.data.error = null;
    journal.save();
    this.running = this.run(layout, journal).finally(() => {
      this.running = undefined;
    });
    return this.status();
  }

  /** At server start: finishes an import that was running when the process stopped. */
  async resume(): Promise<void> {
    if (this.running || !Journal.exists(this.deps.dataDir)) return;
    const journal = this.openJournal({});
    if (journal.data.finishedAt !== null) return;
    let layout: V1Layout | null;
    try {
      layout = detectV1Layout(
        this.where({ appData: journal.data.input.appData, agentsRoot: journal.data.input.agentsRoot }),
      );
    } catch {
      return; // A folder named by hand is gone; the import page says so when it is opened.
    }
    if (!layout) return;
    this.journal = journal;
    this.running = this.run(layout, journal).finally(() => {
      this.running = undefined;
    });
  }

  /** Resolves when the running import ends (for tests and shutdown). */
  async idle(): Promise<void> {
    await this.running;
  }

  private openJournal(input: JournalInput): Journal {
    return Journal.open(this.deps.dataDir, () => emptyJournal(this.now(), input));
  }

  private view(id: ImportStepId, journal: Journal | undefined) {
    const rec = journal?.data.steps[id];
    return {
      id,
      label: STEP_LABELS[id],
      status: rec?.status ?? ("pending" as const),
      done: rec?.done ?? 0,
      total: rec?.total ?? 0,
      message: rec?.message ?? null,
    };
  }

  status(): ImportStatus {
    const journal = this.journal ?? (Journal.exists(this.deps.dataDir) ? this.openJournal({}) : undefined);
    if (!journal)
      return {
        state: "idle",
        startedAt: null,
        finishedAt: null,
        steps: IMPORT_STEPS.map((id) => this.view(id, undefined)),
        error: null,
      };
    const d = journal.data;
    const state: ImportStatus["state"] = d.error
      ? "failed"
      : d.finishedAt
        ? "complete"
        : this.running
          ? "running"
          : "idle";
    return {
      state,
      startedAt: d.startedAt,
      finishedAt: d.finishedAt,
      steps: IMPORT_STEPS.map((id) => this.view(id, journal)),
      error: d.error,
    };
  }

  private publish(journal: Journal, id: ImportStepId): void {
    const status = this.status();
    const event: ImportProgressEvent = {
      state: status.state,
      step: this.view(id, journal),
      error: journal.data.error,
    };
    this.deps.hub.publish("workspace:import", event);
  }

  private async run(layout: V1Layout, journal: Journal): Promise<void> {
    try {
      for (const id of IMPORT_STEPS) {
        const rec = journal.data.steps[id];
        if (rec?.status === "done" || rec?.status === "skipped") continue;
        journal.data.steps[id] = { status: "running", done: 0, total: 0, message: null };
        journal.save();
        this.publish(journal, id);
        const v1 = loadV1Data(layout);
        const ctx = new Ctx(this.deps, layout, v1, journal, id, (s) => this.publish(journal, s));
        try {
          await this.runStep(id, ctx, layout, v1, journal);
        } catch (err) {
          const message = errorText(err);
          const r = journal.data.steps[id];
          if (r) r.status = "failed";
          journal.data.error = `The import stopped at "${STEP_LABELS[id]}": ${message} Fix that and start the import again; it carries on from here.`;
          journal.save();
          this.publish(journal, id);
          return;
        }
        const r = journal.data.steps[id];
        if (r) {
          r.status = "done";
          r.done = Math.max(r.done, r.total);
        }
        journal.save();
        this.publish(journal, id);
      }
      journal.data.finishedAt = this.now();
      journal.data.error = null;
      journal.save();
      this.publish(journal, "finish");
    } catch (err) {
      journal.data.error = errorText(err);
      journal.save();
    }
  }

  private async runStep(
    id: ImportStepId,
    ctx: Ctx,
    layout: V1Layout,
    v1: V1Data,
    journal: Journal,
  ): Promise<void> {
    if (id === "survey") {
      // Before anything changes: what v1 holds, with sizes and hashes. Kept if an earlier run already wrote it.
      if (!readManifest(this.deps.dataDir)) {
        ctx.total(listV1Files(layout).length);
        const manifest = await buildManifest(layout, this.now(), (done, total) => {
          const rec = journal.data.steps.survey;
          if (rec) {
            rec.done = done;
            rec.total = total;
          }
          if (done % 50 === 0 || done === total) this.publish(journal, "survey");
        });
        writeManifest(this.deps.dataDir, manifest);
      }
      return;
    }
    if (id === "verify") return this.verify(ctx, v1, journal);
    if (id === "finish") return this.finish(layout, journal);
    const fn = STEP_FNS[id];
    if (fn) await fn(ctx);
  }

  // ---- verify and finish -----------------------------------------------------------------------

  private async verify(ctx: Ctx, v1: V1Data, journal: Journal): Promise<void> {
    const { deps } = this;
    const checks: { name: string; expected: number; actual: number; ok: boolean }[] = [];
    const check = (name: string, expected: number, actual: number) =>
      checks.push({ name, expected, actual, ok: expected === actual });
    ctx.total(3);

    check(
      "spaces",
      v1.spaces.length,
      v1.spaces.filter((s) => {
        const id = ctx.spaceId(s.key);
        return id !== undefined && deps.spaces.get(id) !== undefined;
      }).length,
    );
    const withEmail = v1.users.filter((u) => u.email);
    const skippedInvites = journal.data.skipped.filter((s) => s.what.startsWith("Invitation for ")).length;
    check(
      "people",
      withEmail.length,
      withEmail.filter((u) => journal.id("people", u.id) || journal.id("invitations", u.id)).length +
        skippedInvites,
    );
    await ctx.unit("spaces and people");

    let chats = 0;
    let importedChats = 0;
    let wantedMessages = 0;
    let gotMessages = 0;
    let wantedFiles = 0;
    let gotFiles = 0;
    let scripts = 0;
    let programs = 0;
    let apps = 0;
    let appFolders = 0;
    const manifest = readManifest(deps.dataDir);
    for (const s of v1.spaces) {
      const spaceId = ctx.spaceId(s.key);
      if (!spaceId) continue;
      const handle = deps.space(spaceId);
      for (const file of conversationFiles(s)) {
        const chat = readChat(file, s);
        if (!chat) continue;
        chats += 1;
        const jobId = journal.id("jobs", `${s.key}/${chat.id}`);
        if (jobId && handle.db.get("select 1 as x from jobs where id = ?", [jobId])) {
          importedChats += 1;
          wantedMessages += chat.messages.filter(isConversationMessage).length;
          gotMessages +=
            handle.db.get<{ n: number }>(
              "select count(*) as n from job_events where job_id = ? and kind in ('message.user', 'message.assistant')",
              [jobId],
            )?.n ?? 0;
        } else {
          wantedMessages += chat.messages.filter(isConversationMessage).length;
        }
      }
      // Files copied as they were must match the manifest's hash (the memory index is rewritten, so it isn't compared).
      for (const area of ["memory", "skills"]) {
        for (const rel of listFiles(
          join(s.dir, area),
          (r) => r === ".format" || r.startsWith(".migrating") || (area === "skills" && r.startsWith(".")),
        )) {
          if (area === "memory" && rel === "MEMORY.md") continue;
          const src = join(s.dir, area, ...rel.split("/"));
          const want = sha(src);
          wantedFiles += 1;
          const dest = join(handle.folder, area, ...rel.split("/"));
          if (existsSync(dest) && sha(dest) === want) gotFiles += 1;
        }
      }
      for (const sc of readScripts(s)) {
        scripts += 1;
        if (existsSync(join(handle.folder, "bin", sc.id.replace(/[^A-Za-z0-9._-]/g, "-")))) programs += 1;
      }
      if (deps.apps) {
        for (const a of readApps(s).filter((x) => x.runtime === "web")) {
          apps += 1;
          const appId = journal.id("apps", `${s.key}/${a.id}`);
          if (appId && existsSync(join(handle.folder, "apps", appId, "manifest.json"))) appFolders += 1;
        }
      }
    }
    check("conversations", chats, importedChats);
    check("messages", wantedMessages, gotMessages);
    check("memory and skill files", wantedFiles, gotFiles);
    check("scripts", scripts, programs);
    if (deps.apps) check("apps", apps, appFolders);
    if (deps.models)
      check(
        "models",
        v1.models.filter((m) => !journal.id("retiredModels", m.path)).length,
        v1.models.filter((m) => deps.models?.store.listModels().some((x) => x.source === `file:${m.path}`))
          .length,
      );
    await ctx.unit("counts");

    const untouched = manifest
      ? await checkUntouched(manifest)
      : { ok: false, problems: ["The manifest is missing."] };
    await ctx.unit("v1 untouched");
    const ok = checks.every((c) => c.ok) && untouched.ok;
    journal.data.verification = { ok, checks, v1Untouched: untouched.ok };
    journal.moved("conversations", importedChats);
    journal.moved("messages", gotMessages);
    journal.moved("scripts", programs);
    journal.moved("apps", appFolders);
    journal.save();
    if (!ok) {
      const bad = [
        ...checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.actual} of ${c.expected})`),
        ...(untouched.ok ? [] : untouched.problems.slice(0, 3)),
      ];
      throw new ApiError("conflict", `Checking the result found a difference: ${bad.join("; ")}.`);
    }
    journal.data.verifiedAt = this.now();
  }

  private async finish(layout: V1Layout, journal: Journal): Promise<void> {
    const at = journal.data.verifiedAt ?? this.now();
    // The marker that stops the importer offering itself again.
    this.deps.cluster.run(
      "update workspace set settings = json_set(coalesce(nullif(settings, ''), '{}'), '$.migrated_from_v1', json(?))",
      [JSON.stringify({ at, spaces: journal.count("spaces") })],
    );
    // v1's folders are only marked: the importer never deletes them (docs/specs/v1-migration.md section 2).
    mkdirSync(join(this.deps.dataDir, "migration"), { recursive: true });
    writeFileSync(
      join(this.deps.dataDir, "migration", "v1-folders.json"),
      JSON.stringify(
        {
          paths: layout.folders,
          verifiedAt: at,
          offerDeleteAfter: new Date(Date.parse(at) + KEEP_V1_DAYS * DAY).toISOString(),
          deleted: false,
        },
        null,
        2,
      ),
    );
  }

  // ---- report ----------------------------------------------------------------------------------

  report(): ImportReport {
    const journal = this.journal ?? (Journal.exists(this.deps.dataDir) ? this.openJournal({}) : undefined);
    const d = journal?.data;
    const marker = (() => {
      const f = join(this.deps.dataDir, "migration", "v1-folders.json");
      if (!existsSync(f)) return undefined;
      try {
        return JSON.parse(readFileSync(f, "utf8")) as {
          paths: string[];
          verifiedAt: string;
          offerDeleteAfter: string;
        };
      } catch {
        return undefined;
      }
    })();
    const manifest = readManifest(this.deps.dataDir);
    const attention: ImportAttention[] = [...(d?.attention ?? [])];
    for (const p of d?.needsPassword ?? []) {
      attention.push({
        kind: "set_password",
        spaceId: null,
        spaceName: null,
        title: `${p.name || p.email} needs a way to sign in`,
        detail: p.link
          ? `Share this link: ${p.link}`
          : "Create a reset link for them from People, or run `turnpanel users reset` on this machine.",
      });
    }
    return {
      generatedAt: this.now(),
      complete: Boolean(d?.finishedAt) && !d?.error,
      moved: { ...(d?.moved ?? {}) },
      attention,
      skipped: d?.skipped ?? [],
      notImported: NOT_IMPORTED,
      needsPassword: d?.needsPassword ?? [],
      invitations: d?.invitations ?? [],
      verification: d?.verification ?? { ok: false, checks: [], v1Untouched: false },
      v1Folders: {
        paths: marker?.paths ?? manifest?.folders ?? [],
        verifiedAt: marker?.verifiedAt ?? null,
        offerDeleteAfter: marker?.offerDeleteAfter ?? null,
        deleted: false,
      },
    };
  }
}

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
