import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Where v1 keeps its state (docs/specs/v1-migration.md section 1). Everything here is read only.
 * The importer is handed the machine facts (home folder, platform) instead of asking the process,
 * so tests and headless installs name their own places.
 */

export interface DetectOptions {
  platform: NodeJS.Platform;
  home: string;
  /** `%APPDATA%` on Windows. */
  appData?: string | undefined;
  /** `$XDG_CONFIG_HOME` on Linux, when set. */
  xdgConfigHome?: string | undefined;
  /** A headless v1 service keeps its application data at a configured path. */
  appDataOverride?: string | undefined;
  /** v1's `TURNPANEL_AGENTS_ROOT`: where its agents tree was moved to. */
  agentsRootOverride?: string | undefined;
}

export interface V1Location {
  profileId: string;
  profileName: string;
  /** The agents tree: the root space's folder, with child spaces under `agents/`. */
  agentsRoot: string;
  /** Where this profile's JSON files (settings, schedules, MCP servers, skills) are. */
  dataDir: string | null;
}

export interface V1Layout {
  locations: V1Location[];
  /** Electron's application data folder, or null when only an agents tree was found. */
  appData: string | null;
  /** Every top-level v1 folder, for the report and for proving they were left alone. */
  folders: string[];
}

/** Electron's application data folder for an app called `name` (v1's productName). */
function appDataFor(o: DetectOptions, name: string): string {
  if (o.platform === "darwin") return join(o.home, "Library", "Application Support", name);
  if (o.platform === "win32") return join(o.appData ?? join(o.home, "AppData", "Roaming"), name);
  return join(o.xdgConfigHome ?? join(o.home, ".config"), name);
}

export function v1AppDataDir(o: DetectOptions): string {
  return o.appDataOverride ?? appDataFor(o, "TurnPanel");
}

/**
 * Where v1's application data may be, best first. v1 was called ALEX until 2026-07-29 and moved its folder to
 * "TurnPanel" the first time a renamed version ran, so a machine that never ran one still has it under "ALEX".
 */
export function v1AppDataCandidates(o: DetectOptions): string[] {
  return o.appDataOverride ? [o.appDataOverride] : [appDataFor(o, "TurnPanel"), appDataFor(o, "ALEX")];
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** The profile names v1 recorded; the default profile is called "Default" when it has no record. */
function profileNames(appData: string): Map<string, string> {
  const names = new Map<string, string>([["default", "Default"]]);
  const reg = readJson(join(appData, "profiles.json")) as
    | { profiles?: { id?: unknown; name?: unknown }[] }
    | undefined;
  for (const p of reg?.profiles ?? []) {
    if (typeof p?.id === "string" && typeof p.name === "string" && p.name) names.set(p.id, p.name);
  }
  return names;
}

/** Files only v1 writes in its application data; any one of them is enough (v1-migration.md section 1). */
const V1_MARKERS = [
  "settings.json",
  "users.json",
  "schedules.json",
  "mcp-servers.json",
  "skills.json",
  "notifications.json",
  "api-keys.json",
  "models",
  "secrets",
  "chat-attachments",
];

export const hasV1Data = (appData: string): boolean => V1_MARKERS.some((n) => existsSync(join(appData, n)));

/** What a folder holds, for the import page's list of places looked at. */
export interface CheckedPlace {
  path: string;
  what: "app_data" | "agents";
  found: boolean;
  note: string;
}

/** Every place detection looks, and what it found in each: the import page shows these when nothing is found. */
export function v1PlacesChecked(o: DetectOptions): CheckedPlace[] {
  const places: CheckedPlace[] = v1AppDataCandidates(o).map((path) => {
    if (!isDir(path)) return { path, what: "app_data", found: false, note: "Not there." };
    return hasV1Data(path)
      ? { path, what: "app_data", found: true, note: "v1's application data." }
      : {
          path,
          what: "app_data",
          found: false,
          note: `There, but none of v1's files (${V1_MARKERS.slice(0, 4).join(", ")}...) are in it.`,
        };
  });
  const root = o.agentsRootOverride ?? join(o.home, ".turnpanel", "agents");
  places.push(
    isDir(root)
      ? { path: root, what: "agents", found: true, note: "v1's agents tree." }
      : {
          path: root,
          what: "agents",
          found: false,
          note: "Not there (v1 before 2026-09-02 had no agents tree).",
        },
  );
  const profiles = join(o.home, ".turnpanel", "profiles");
  if (!o.agentsRootOverride && isDir(profiles)) {
    for (const id of readdirSync(profiles).sort()) {
      const tree = join(profiles, id, "agents");
      if (isDir(tree))
        places.push({ path: tree, what: "agents", found: true, note: `The ${id} profile's agents tree.` });
    }
  }
  return places;
}

/** Finds a v1 install, or returns null when neither the agents tree nor the application data exists. */
export function detectV1Layout(o: DetectOptions): V1Layout | null {
  const appData = v1AppDataCandidates(o).find((p) => isDir(p) && hasV1Data(p)) ?? null;
  const home = join(o.home, ".turnpanel");
  const names = appData ? profileNames(appData) : new Map<string, string>([["default", "Default"]]);
  const locations: V1Location[] = [];

  const defaultRoot = o.agentsRootOverride ?? join(home, "agents");
  if (isDir(defaultRoot)) {
    locations.push({
      profileId: "default",
      profileName: names.get("default") ?? "Default",
      agentsRoot: defaultRoot,
      dataDir: appData,
    });
  }
  const profilesDir = join(home, "profiles");
  if (!o.agentsRootOverride && isDir(profilesDir)) {
    for (const id of readdirSync(profilesDir).sort()) {
      const root = join(profilesDir, id, "agents");
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) || !isDir(root)) continue;
      const data = appData ? join(appData, "profiles", id) : null;
      locations.push({
        profileId: id,
        profileName: names.get(id) ?? id,
        agentsRoot: root,
        dataDir: data && isDir(data) ? data : null,
      });
    }
  }
  if (locations.length === 0 && !appData) return null;
  // A machine with application data but no agents tree still has settings and people to bring over.
  if (locations.length === 0 && appData) {
    locations.push({
      profileId: "default",
      profileName: names.get("default") ?? "Default",
      agentsRoot: "",
      dataDir: appData,
    });
  }
  const folders = [
    ...new Set([...locations.map((l) => l.agentsRoot).filter(Boolean), ...(appData ? [appData] : [])]),
  ];
  return { locations, appData, folders };
}
