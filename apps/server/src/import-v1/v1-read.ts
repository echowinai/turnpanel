import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { V1Location } from "./paths.js";

/**
 * Readers for every v1 format. This file and its siblings in this folder are the only code that
 * knows v1's shapes (AGENTS.md). Each reader is forgiving, like v1's own: a missing file is "none",
 * a broken record is skipped and named, and nothing here writes.
 */

type Json = Record<string, unknown>;
export const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
export const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
export const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");

export function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export const isDirectory = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function entries(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

// ---- spaces -----------------------------------------------------------------------------------

export interface V1Space {
  /** `<profileId>:<agentId>`: v1 ids are only unique within a profile. */
  key: string;
  profileId: string;
  profileName: string;
  id: string;
  dir: string;
  parentKey: string | null;
  isRoot: boolean;
  name: string;
  icon: string | null;
  order: number;
  createdAt: string;
  /** A folder the space was pointed at, outside its own directory. */
  folderPath: string | null;
  /** Host folders granted to its jobs. */
  grants: { path: string; access: "read" | "read-write" }[];
  /** v1's default model for new jobs, from the shapes that stored one. */
  legacyModel: string | null;
  /** Settings v2 has no equivalent for, by name, for the report. */
  dropped: string[];
}

const DROPPED_DEFAULTS = [
  "preset",
  "reach",
  "memory",
  "history",
  "tools",
  "connections",
  "autonomy",
  "toolFamilies",
];

/** The root space is the owner's default assistant; its name lives in settings, not in agent.json. */
export function readSpaces(loc: V1Location, rootName: string): V1Space[] {
  if (!loc.agentsRoot || !isDirectory(loc.agentsRoot)) return [];
  const out: V1Space[] = [];
  const walk = (dir: string, id: string, parentKey: string | null, fallbackOrder: number): void => {
    const raw = readJsonFile(join(dir, "agent.json"));
    const a = isObj(raw) ? raw : {};
    const key = `${loc.profileId}:${id}`;
    const isRoot = parentKey === null;
    const icon = isObj(a.icon) ? str(a.icon.emoji) : undefined;
    const defaults = isObj(a.defaults) ? a.defaults : {};
    const folder = isObj(a.folder) ? a.folder : {};
    const dropped: string[] = [];
    for (const k of DROPPED_DEFAULTS) if (defaults[k] !== undefined) dropped.push(`defaults.${k}`);
    if (a.access !== undefined && a.access !== "nobody") dropped.push("access");
    if (a.private === true) dropped.push("private");
    if (a.browserAccess === "incognito") dropped.push("browserAccess");
    if (a.memberCommands === true) dropped.push("memberCommands");
    for (const k of [
      "workspacePermissions",
      "helperLimits",
      "allowedHelperModels",
      "externalHelpers",
      "enginePermissionModes",
      "alwaysOn",
    ]) {
      const v = a[k];
      if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)) dropped.push(k);
    }
    // A profile's root space keeps its profile's name when it is not the default profile's.
    const rootLabel = loc.profileId === "default" ? rootName : `${loc.profileName} (v1 profile)`;
    out.push({
      key,
      profileId: loc.profileId,
      profileName: loc.profileName,
      id,
      dir,
      parentKey,
      isRoot,
      name: isRoot ? rootLabel : (str(a.name) ?? id),
      icon: icon ?? null,
      order: num(a.order) ?? fallbackOrder,
      createdAt: str(a.createdAt) ?? new Date(0).toISOString(),
      folderPath: str(folder.path) ?? null,
      grants: list(folder.grants)
        .filter(isObj)
        .map((g) => ({
          path: str(g.path) ?? "",
          access: g.access === "read" ? ("read" as const) : ("read-write" as const),
        }))
        .filter((g) => g.path),
      legacyModel: str(defaults.model) ?? null,
      dropped,
    });
    const children = join(dir, "agents");
    const names = entries(children).filter((n) => isDirectory(join(children, n)));
    names.forEach((child, i) => {
      walk(join(children, child), child, key, i);
    });
  };
  walk(loc.agentsRoot, "root", null, 0);
  // Siblings follow their `order`, then their creation time, which is how v1's sidebar sorted them.
  const parentOrder = new Map<string, V1Space[]>();
  for (const s of out) {
    const k = s.parentKey ?? "";
    parentOrder.set(k, [...(parentOrder.get(k) ?? []), s]);
  }
  const sorted: V1Space[] = [];
  const emit = (parent: string): void => {
    const kids = (parentOrder.get(parent) ?? []).sort(
      (x, y) => x.order - y.order || x.createdAt.localeCompare(y.createdAt) || x.id.localeCompare(y.id),
    );
    for (const k of kids) {
      sorted.push(k);
      emit(k.key);
    }
  };
  emit("");
  return sorted;
}

// ---- conversations -----------------------------------------------------------------------------

export interface V1Message {
  id: string | undefined;
  role: "system" | "user" | "assistant";
  content: string;
  createdAt: string | undefined;
  kind: string | undefined;
  attachments: { name: string; path: string }[];
  trace: Json[];
  senderUserId: string | undefined;
}

export interface V1Chat {
  id: string;
  file: string;
  spaceKey: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  pinned: boolean;
  /** The coding tool, or null for TurnPanel's own agent. */
  engine: string | null;
  engineModel: string | null;
  model: string | null;
  subChatOf: string | null;
  messages: V1Message[];
}

export function conversationFiles(space: V1Space): string[] {
  const dir = join(space.dir, "conversations");
  return entries(dir)
    .filter((n) => n.endsWith(".json") && !n.endsWith(".json.tmp"))
    .map((n) => join(dir, n));
}

function modelName(sel: unknown): string | null {
  if (!isObj(sel)) return null;
  return str(sel.model) ?? null;
}

export function readChat(file: string, space: V1Space): V1Chat | null {
  const raw = readJsonFile(file);
  if (!isObj(raw)) return null;
  const id = str(raw.id) ?? file.replace(/^.*[\\/]/, "").replace(/\.json$/, "");
  const engine = isObj(raw.engine) ? str(raw.engine.engine) : undefined;
  const messages: V1Message[] = [];
  for (const m of list(raw.messages)) {
    if (!isObj(m)) continue;
    const role = m.role === "assistant" || m.role === "system" ? m.role : "user";
    messages.push({
      id: str(m.id),
      role,
      content: typeof m.content === "string" ? m.content : "",
      createdAt: str(m.createdAt),
      kind: str(m.kind),
      attachments: list(m.attachments)
        .filter(isObj)
        .map((x) => ({ name: str(x.name) ?? "attachment", path: str(x.path) ?? "" }))
        .filter((x) => x.path),
      trace: list(m.trace).filter(isObj),
      senderUserId: str(m.senderUserId),
    });
  }
  return {
    id,
    file,
    spaceKey: space.key,
    title: str(raw.title) ?? "Untitled conversation",
    createdAt: str(raw.createdAt) ?? new Date(0).toISOString(),
    updatedAt: str(raw.updatedAt) ?? str(raw.createdAt) ?? new Date(0).toISOString(),
    archivedAt: str(raw.archivedAt) ?? null,
    pinned: raw.pinned === true,
    engine: engine ?? null,
    engineModel: isObj(raw.engine) ? (str(raw.engine.model) ?? null) : null,
    model: modelName(raw.modelSelection),
    subChatOf: str(raw.subChatOf) ?? null,
    messages,
  };
}

// ---- people ------------------------------------------------------------------------------------

export interface V1User {
  id: string;
  email: string | null;
  name: string | null;
  role: "admin" | "member";
  /** Granted v1 space ids; each covers the space's subtree. */
  spaces: string[];
  status: "invited" | "active";
  addedAt: string;
}

export function readUsers(appData: string | null): V1User[] {
  if (!appData) return [];
  const raw = readJsonFile(join(appData, "users.json"));
  const out: V1User[] = [];
  for (const u of list(isObj(raw) ? raw.users : undefined)) {
    if (!isObj(u)) continue;
    const id = str(u.id);
    if (!id || id === "owner") continue;
    out.push({
      id,
      email: str(u.email)?.trim().toLowerCase() ?? null,
      name: str(u.name) ?? null,
      role: u.role === "admin" ? "admin" : "member",
      spaces: strings(u.spaces),
      status: u.status === "active" ? "active" : "invited",
      addedAt: str(u.addedAt) ?? new Date(0).toISOString(),
    });
  }
  return out;
}

// ---- settings ----------------------------------------------------------------------------------

export function readSettings(dataDir: string | null): Json {
  if (!dataDir) return {};
  const raw = readJsonFile(join(dataDir, "settings.json"));
  return isObj(raw) ? raw : {};
}

export interface V1Account {
  email: string | null;
  userId: string | null;
  name: string | null;
}

export function accountOf(settings: Json): V1Account {
  const a = isObj(settings.account) ? settings.account : {};
  return {
    email: str(a.email)?.trim().toLowerCase() ?? null,
    userId: str(a.userId) ?? null,
    name: str(a.name) ?? null,
  };
}

export function rootNameOf(settings: Json): string {
  const a = isObj(settings.agent) ? settings.agent : {};
  return str(a.name) ?? "General";
}

/** v1's tunnel, for the "keep your address" note. Its licence isn't read: the address belongs to the account. */
export interface V1Tunnel {
  enabled: boolean;
  hostname: string;
}

export function tunnelOf(settings: Json): V1Tunnel | null {
  const t = isObj(settings.tunnel) ? settings.tunnel : null;
  const hostname = t ? str(t.hostname) : undefined;
  return t && hostname ? { enabled: t.enabled === true, hostname } : null;
}

/** v1's notification categories on the channels they used. */
export function notificationPrefsOf(
  settings: Json,
): Record<string, { push: boolean; app: boolean; email: boolean }> {
  const out: Record<string, { push: boolean; app: boolean; email: boolean }> = {};
  const types =
    isObj(settings.notifications) && isObj(settings.notifications.types) ? settings.notifications.types : {};
  for (const [name, v] of Object.entries(types)) {
    if (!isObj(v)) continue;
    out[name] = { push: v.push === true, app: v.app !== false, email: v.email === true };
  }
  return out;
}

export interface V1ProviderSecret {
  /** A stable label for the secret's name in v2. */
  slot: string;
  kind: "openrouter" | "google" | "openai_compatible" | "anthropic";
  baseUrl: string | null;
  /** The stored (possibly encrypted) value. */
  stored: string;
  models: string[];
}

/** Every provider key in settings.json, still in the form v1 stored it. */
export function providerSecretsOf(settings: Json): V1ProviderSecret[] {
  const ai = isObj(settings.ai) ? settings.ai : {};
  const out: V1ProviderSecret[] = [];
  const openrouter = str(ai.openrouterApiKey);
  if (openrouter)
    out.push({
      slot: "openrouter",
      kind: "openrouter",
      baseUrl: null,
      stored: openrouter,
      models: strings([ai.openrouterModel]),
    });
  const gemini = str(ai.geminiApiKey);
  if (gemini) out.push({ slot: "gemini", kind: "google", baseUrl: null, stored: gemini, models: [] });
  const custom = str(ai.apiKey);
  if (custom)
    out.push({
      slot: "custom-endpoint",
      kind: "openai_compatible",
      baseUrl: str(ai.baseUrl) ?? null,
      stored: custom,
      models: strings([ai.model]),
    });
  const opencode = str(ai.opencodeApiKey);
  if (opencode)
    out.push({
      slot: "opencode",
      kind: "openai_compatible",
      baseUrl: str(ai.opencodeBaseUrl) ?? "https://opencode.ai/zen/v1",
      stored: opencode,
      models: [],
    });
  for (const m of list(ai.customOnlineModels)) {
    if (!isObj(m)) continue;
    const key = str(m.apiKey);
    const id = str(m.id);
    if (!key || !id) continue;
    out.push({
      slot: `model-${id}`.slice(0, 60),
      kind: "openai_compatible",
      baseUrl: str(m.baseUrl) ?? null,
      stored: key,
      models: strings([m.modelId]),
    });
  }
  return out;
}

// ---- schedules ---------------------------------------------------------------------------------

export interface V1Schedule {
  id: string;
  name: string;
  message: string;
  status: "active" | "paused" | "completed";
  kind: "agent" | "script";
  scriptId: string | null;
  scriptArgs: string[];
  agentId: string | null;
  intervalMs: number | null;
  recurrence: {
    timezone: string;
    time: string;
    repeat: "none" | "daily" | "weekly";
    daysOfWeek: number[];
    date: string | null;
  } | null;
  triggerKind: string;
  modelId: string | null;
  createdByUserId: string | null;
  nextRunAt: number | null;
  webhook: boolean;
}

export function readSchedules(dataDir: string | null): V1Schedule[] {
  if (!dataDir) return [];
  const raw = readJsonFile(join(dataDir, "schedules.json"));
  const out: V1Schedule[] = [];
  for (const s of list(raw)) {
    if (!isObj(s)) continue;
    const id = str(s.id);
    if (!id) continue;
    const r = isObj(s.recurrence) ? s.recurrence : null;
    const repeat = r?.repeat === "daily" || r?.repeat === "weekly" ? r.repeat : "none";
    const trigger = isObj(s.trigger) ? (str(s.trigger.kind) ?? "time") : "time";
    out.push({
      id,
      name: str(s.name) ?? id,
      message: str(s.message) ?? "",
      status: s.status === "paused" ? "paused" : s.status === "completed" ? "completed" : "active",
      kind: s.kind === "script" ? "script" : "agent",
      scriptId: str(s.scriptId) ?? null,
      scriptArgs: strings(s.scriptArgs),
      agentId: str(s.agentId) ?? str(s.chatFolderId) ?? null,
      intervalMs: num(s.intervalMs) ?? null,
      recurrence: r
        ? {
            timezone: str(r.timezone) ?? "UTC",
            time: str(r.time) ?? "09:00",
            repeat,
            daysOfWeek: list(r.daysOfWeek).filter((d): d is number => typeof d === "number"),
            date: str(r.date) ?? null,
          }
        : null,
      triggerKind: trigger,
      modelId: modelName(s.modelSelection),
      createdByUserId: str(s.createdByUserId) ?? null,
      nextRunAt: num(s.nextRunAt) ?? null,
      webhook: trigger === "webhook",
    });
  }
  return out;
}

// ---- MCP servers -------------------------------------------------------------------------------

export interface V1McpServer {
  id: string;
  name: string;
  enabled: boolean;
  transport: "stdio" | "http" | "sse";
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  headers: Record<string, string>;
  auth: "none" | "bearer" | "oauth";
  bearerToken: string | null;
}

export function readMcpServers(dataDir: string | null): V1McpServer[] {
  if (!dataDir) return [];
  const raw = readJsonFile(join(dataDir, "mcp-servers.json"));
  const out: V1McpServer[] = [];
  const stringMap = (v: unknown): Record<string, string> =>
    isObj(v)
      ? (Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<
          string,
          string
        >)
      : {};
  for (const s of list(raw)) {
    if (!isObj(s)) continue;
    const id = str(s.id);
    if (!id) continue;
    out.push({
      id,
      name: str(s.name) ?? id,
      enabled: s.enabled !== false,
      transport: s.transport === "http" || s.transport === "sse" ? s.transport : "stdio",
      command: str(s.command) ?? null,
      args: strings(s.args),
      env: stringMap(s.env),
      url: str(s.url) ?? null,
      headers: stringMap(s.headers),
      auth: s.auth === "bearer" || s.auth === "oauth" ? s.auth : "none",
      bearerToken: str(s.bearerToken) ?? null,
    });
  }
  return out;
}

// ---- skills ------------------------------------------------------------------------------------

export interface V1SkillRevision {
  skillName: string;
  /** The v1 space the skill belonged to (a v1 agent id). */
  workspaceId: string;
  action: string;
  before: string;
  createdAt: string;
}

export function readSkillRevisions(dataDir: string | null): V1SkillRevision[] {
  if (!dataDir) return [];
  const raw = readJsonFile(join(dataDir, "skill-revisions.json"));
  const out: V1SkillRevision[] = [];
  for (const r of list(isObj(raw) ? raw.revisions : undefined)) {
    if (!isObj(r) || r.group !== undefined) continue;
    const skillName = str(r.skillName);
    const createdAt = str(r.createdAt);
    if (!skillName || !createdAt || typeof r.before !== "string") continue;
    out.push({
      skillName,
      workspaceId: str(r.workspaceId) ?? "root",
      action: str(r.action) ?? "curate",
      before: r.before,
      createdAt,
    });
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// ---- scripts, apps, state ----------------------------------------------------------------------

export interface V1Script {
  id: string;
  dir: string;
  /** `.turnpanel/state.json`, the pre-state-service store. */
  legacyState: Record<string, unknown>;
}

export function readScripts(space: V1Space): V1Script[] {
  const root = join(space.dir, "scripts");
  return entries(root)
    .filter((n) => !n.startsWith(".") && isDirectory(join(root, n)))
    .map((id) => {
      const legacy = readJsonFile(join(root, id, ".turnpanel", "state.json"));
      const entriesOf = isObj(legacy) && isObj(legacy.entries) ? legacy.entries : isObj(legacy) ? legacy : {};
      return { id, dir: join(root, id), legacyState: entriesOf };
    });
}

export interface V1App {
  id: string;
  dir: string;
  runtime: "web" | "view";
  name: string;
  version: string;
  description: string;
  entry: string;
  manifestText: string;
  grants: string[];
  enabled: boolean;
}

export function readApps(space: V1Space): V1App[] {
  const root = join(space.dir, "apps");
  const registry = readJsonFile(join(space.dir, ".state", "apps", "registry.json"));
  const records = new Map<string, Json>();
  for (const a of list(isObj(registry) ? registry.apps : undefined))
    if (isObj(a) && str(a.id)) records.set(str(a.id) as string, a);
  return entries(root)
    .filter((n) => !n.startsWith(".") && isDirectory(join(root, n)))
    .flatMap((id) => {
      const file = join(root, id, "turnpanel.app.json");
      if (!existsSync(file)) return [];
      const text = readFileSync(file, "utf8");
      const m = readJsonFile(file);
      if (!isObj(m)) return [];
      const rec = records.get(id);
      const grants = isObj(rec?.grants)
        ? Object.entries(rec.grants)
            .filter(([, v]) => v === true || (isObj(v) && v.granted === true))
            .map(([k]) => k)
        : [];
      return [
        {
          id,
          dir: join(root, id),
          runtime: m.runtime === "web" ? ("web" as const) : ("view" as const),
          name: str(m.name) ?? id,
          version: str(m.version) ?? "0.1.0",
          description: str(m.description) ?? "",
          entry: str(m.entry) ?? (m.runtime === "web" ? "main.jsx" : "app.js"),
          manifestText: text,
          grants,
          enabled: rec?.enabled !== false,
        },
      ];
    });
}

export interface V1StateNamespace {
  namespace: string;
  entries: Record<string, unknown>;
}

/** `<space>/.state/store/<namespace>.json`: `:` was written as `~`. */
export function readStateNamespaces(space: V1Space): V1StateNamespace[] {
  const dir = join(space.dir, ".state", "store");
  const out: V1StateNamespace[] = [];
  for (const n of entries(dir)) {
    if (!n.endsWith(".json")) continue;
    const raw = readJsonFile(join(dir, n));
    const e = isObj(raw) && isObj(raw.entries) ? raw.entries : {};
    out.push({ namespace: n.slice(0, -5).replace("~", ":"), entries: e });
  }
  return out;
}

/** The pre-state-service `storage.json` of an app. */
export function readLegacyAppStorage(space: V1Space, appId: string): Record<string, unknown> {
  const raw = readJsonFile(join(space.dir, ".state", "apps", appId, "storage.json"));
  return isObj(raw) ? raw : {};
}

// ---- models ------------------------------------------------------------------------------------

export interface V1Model {
  /** The model's name in v2: the folder or file name. */
  name: string;
  /** A folder holding the weights, or a single GGUF file. */
  path: string;
  mmproj: string | null;
}

/** Downloaded models: one folder each under `models/`, plus GGUF files registered in place. */
export function readModels(appData: string | null): V1Model[] {
  if (!appData) return [];
  const root = join(appData, "models");
  const out: V1Model[] = [];
  const seen = new Set<string>();
  for (const n of entries(root)) {
    const p = join(root, n);
    if (n.startsWith(".") || !isDirectory(p)) continue;
    const ggufs = entries(p).filter((f) => f.toLowerCase().endsWith(".gguf"));
    if (ggufs.length === 0) continue;
    out.push({
      name: n,
      path: p,
      mmproj: ggufs.find((f) => f.toLowerCase().includes("mmproj")) ? "mmproj" : null,
    });
    seen.add(p);
  }
  const reg = readJsonFile(join(root, "models.json"));
  for (const m of list(isObj(reg) ? reg.imported : undefined)) {
    if (!isObj(m)) continue;
    const path = str(m.modelPath);
    const name = str(m.name);
    if (!path || !name || seen.has(path) || !existsSync(path)) continue;
    out.push({ name: name.replace(/\s+/g, "-"), path, mmproj: str(m.mmprojPath) ?? null });
  }
  return out;
}

export function voiceModelFolders(appData: string | null): string[] {
  if (!appData) return [];
  return ["supertonic", "stt", "voice", "dictation"].filter((n) => isDirectory(join(appData, n)));
}

export function extensionNames(appData: string | null, dataDir: string | null): string[] {
  const dir = join(dataDir ?? appData ?? "", "extensions");
  if (!(dataDir ?? appData)) return [];
  return entries(dir).filter((n) => !n.startsWith("."));
}

export function engineFolders(appData: string | null): string[] {
  if (!appData) return [];
  return ["engines", "llama-bin"].filter((n) => isDirectory(join(appData, n)));
}
