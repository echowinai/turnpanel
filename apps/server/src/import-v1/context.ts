import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ImportStepId } from "@turnpanel/api/tools/import";
import { mkdirShared, shareInSpace, shareTree } from "../spaces/shared-files.js";
import type { ImportDeps } from "./deps.js";
import type { Journal, StepRecord } from "./journal.js";
import type { V1Layout } from "./paths.js";
import {
  accountOf,
  notificationPrefsOf,
  providerSecretsOf,
  readMcpServers,
  readModels,
  readSchedules,
  readSettings,
  readSkillRevisions,
  readSpaces,
  readUsers,
  rootNameOf,
  tunnelOf,
  type V1Account,
  type V1McpServer,
  type V1Model,
  type V1ProviderSecret,
  type V1Schedule,
  type V1SkillRevision,
  type V1Space,
  type V1Tunnel,
  type V1User,
} from "./v1-read.js";

/** Everything the steps read from v1, parsed once per run. */
export interface V1Data {
  settings: Record<string, unknown>;
  account: V1Account;
  rootName: string;
  spaces: V1Space[];
  users: V1User[];
  schedules: V1Schedule[];
  mcp: V1McpServer[];
  models: V1Model[];
  skillRevisions: V1SkillRevision[];
  tunnel: V1Tunnel | null;
  notificationPrefs: Record<string, { push: boolean; app: boolean; email: boolean }>;
  providerSecrets: V1ProviderSecret[];
}

export function loadV1Data(layout: V1Layout): V1Data {
  const main = layout.locations.find((l) => l.profileId === "default");
  const dataDir = main?.dataDir ?? layout.appData;
  const settings = readSettings(dataDir);
  const rootName = rootNameOf(settings);
  return {
    settings,
    account: accountOf(settings),
    rootName,
    spaces: layout.locations.flatMap((l) => readSpaces(l, rootName)),
    users: readUsers(layout.appData),
    schedules: readSchedules(dataDir),
    mcp: readMcpServers(dataDir),
    models: readModels(layout.appData),
    skillRevisions: readSkillRevisions(dataDir),
    tunnel: tunnelOf(settings),
    notificationPrefs: notificationPrefsOf(settings),
    providerSecrets: providerSecretsOf(settings),
  };
}

export const STEP_LABELS: Record<ImportStepId, string> = {
  survey: "Recording what v1 holds",
  people: "People",
  spaces: "Spaces",
  space_content: "Instructions, memory, skills and files",
  jobs: "Conversations",
  scripts: "Scripts",
  apps: "Apps",
  secrets: "Keys and secrets",
  models: "Models",
  integrations: "Tool servers",
  automations: "Schedules",
  settings: "Settings and notifications",
  verify: "Checking the result",
  finish: "Finishing",
};

/** What a step can do: its data, its journal, progress, and the crash hook. */
export class Ctx {
  private unitIndex = 0;

  constructor(
    readonly deps: ImportDeps,
    readonly layout: V1Layout,
    readonly v1: V1Data,
    readonly journal: Journal,
    private readonly stepId: ImportStepId,
    private readonly publish: (step: ImportStepId) => void,
  ) {}

  now(): string {
    return (this.deps.clock?.() ?? new Date()).toISOString();
  }

  get ownerId(): string {
    const id = this.journal.fact<string>("ownerId");
    if (!id) throw new Error("The import has no owner yet. Run the people step first.");
    return id;
  }

  /** The v2 space a v1 space key became. */
  spaceId(key: string): string | undefined {
    return this.journal.id("spaces", key);
  }

  spaceName(spaceId: string | null): string | null {
    return spaceId ? (this.deps.spaces.get(spaceId)?.name ?? null) : null;
  }

  private record(): StepRecord {
    let rec = this.journal.data.steps[this.stepId];
    if (!rec) {
      rec = { status: "running", done: 0, total: 0, message: null };
      this.journal.data.steps[this.stepId] = rec;
    }
    return rec;
  }

  total(n: number, message?: string): void {
    const rec = this.record();
    rec.total = n;
    rec.done = Math.min(rec.done, n);
    if (message !== undefined) rec.message = message;
    this.journal.save();
    this.publish(this.stepId);
  }

  /** One unit finished: journal, tell watchers, and give a test its chance to crash here. */
  private lastSave = 0;
  private lastYield = Date.now();

  /**
   * One unit of work done. The journal is saved at most every 250 ms (steps are
   * idempotent, so a crash only redoes that much), and the import gives the server's
   * event loop a turn every ~20 ms so the workspace stays responsive while it runs.
   */
  async unit(message?: string): Promise<void> {
    const rec = this.record();
    rec.done += 1;
    if (message !== undefined) rec.message = message;
    const now = Date.now();
    if (now - this.lastSave >= 250 || rec.done >= rec.total) {
      this.journal.save();
      this.lastSave = now;
      this.publish(this.stepId);
    }
    this.deps.hooks?.afterUnit?.(this.stepId, this.unitIndex++);
    if (now - this.lastYield >= 20) {
      await new Promise((resolve) => setImmediate(resolve));
      this.lastYield = Date.now();
    }
  }
}

// ---- file helpers --------------------------------------------------------------------------------

const SKIP = new Set(["node_modules", ".git", "__pycache__", ".venv"]);

/** Copies a folder without following links, and returns how many files it copied. */
export function copyTree(src: string, dest: string, skip: (rel: string) => boolean = () => false): number {
  if (!existsSync(src)) return 0;
  let n = 0;
  const walk = (from: string, to: string, rel: string): void => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      if (SKIP.has(name) || skip(r)) continue;
      const p = join(from, name);
      const info = lstatSync(p);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) walk(p, join(to, name), r);
      else if (info.isFile()) {
        cpSync(p, join(to, name), { force: true });
        n += 1;
      }
    }
  };
  walk(src, dest, "");
  return n;
}

/** Copies one file into a space's folder, opening it and any folders it makes to the sandbox. */
export function copyFileTo(src: string, dest: string, folder: string): void {
  mkdirShared(dirname(dest), folder);
  cpSync(src, dest, { force: true });
  shareInSpace(dest);
}

/** copyTree for a destination in a space's folder (or its work folder): everything it makes is opened to the sandbox. */
export function copyTreeIntoSpace(
  src: string,
  dest: string,
  folder: string,
  skip?: (rel: string) => boolean,
): number {
  if (!existsSync(src)) return 0;
  mkdirShared(dest, folder);
  const n = copyTree(src, dest, skip);
  shareTree(dest);
  return n;
}

export function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function listFiles(root: string, skip: (rel: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      if (SKIP.has(name) || skip(r)) continue;
      const p = join(dir, name);
      const info = lstatSync(p);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) walk(p, r);
      else if (info.isFile()) out.push(r);
    }
  };
  walk(root, "");
  return out;
}
