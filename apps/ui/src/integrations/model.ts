import type { integrationTools } from "@turnpanel/api";
import type { ToolOutput } from "../api/tools";

export type Target = ToolOutput<"integrations.catalogue">["targets"][number];
export type Route = Target["routes"][number];
export type Connection = ToolOutput<"integrations.list">["items"][number];
export type Category = integrationTools.IntegrationCategory;

export const CATEGORY_LABELS: Record<Category, string> = {
  dev: "Dev",
  docs: "Docs",
  files: "Files",
  chat: "Chat",
  mail: "Mail",
  hubs: "Hubs",
  other: "Other",
};

export const DIFFICULTY_WORDS = { easy: "Easy", medium: "Medium", hard: "Hard" } as const;

/** Category chips appear once the grid is big enough to need them. */
export const CHIPS_FROM = 8;

export const KIND_WORDS: Record<Route["kind"], string> = {
  remote_mcp: "Remote MCP server",
  stdio_mcp: "Local MCP server",
  hub: "Hub",
  cli: "Command line",
};

export const STATE_WORDS: Record<Connection["state"], string> = {
  connected: "Connected",
  needs_authorization: "Needs sign-in",
  failing: "Failing",
  disabled: "Off",
};

/** The first letter of the name: the mark for a target with no artwork. */
export function monogram(label: string): string {
  return (label.trim().split(/\s+/)[0] ?? "").slice(0, 1).toUpperCase() || "?";
}

/** Where `query` appears in `text`, case-insensitively, or null. Whole-string substring only. */
export function matchRange(query: string, text: string): [number, number] | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const at = text.toLowerCase().indexOf(q);
  return at < 0 ? null : [at, at + q.length];
}

/** A target matches a search if the text is in its name, its category, or the name of a way in. */
export function targetMatches(target: Target, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    target.label,
    CATEGORY_LABELS[target.category],
    ...target.routes.flatMap((r) => [r.label, KIND_WORDS[r.kind]]),
  ]
    .join(" ")
    .toLowerCase();
  return q.split(/\s+/).every((word) => hay.includes(word));
}

/** Matches in the name come first. */
export function rankTargets(targets: readonly Target[], query: string): Target[] {
  return targets
    .filter((t) => targetMatches(t, query))
    .map((t, i) => ({ t, i, hit: matchRange(query, t.label) ? 0 : 1 }))
    .sort((a, b) => a.hit - b.hit || a.i - b.i)
    .map((x) => x.t);
}

export interface TargetSummary {
  /** Connections of this target in the space. */
  connected: Connection[];
  needsPerson: boolean;
  easiest: Route["difficulty"];
}

const RUNGS = ["easy", "medium", "hard"] as const;

export function summarise(target: Target, connections: readonly Connection[]): TargetSummary {
  const connected = connections.filter((c) => c.target === target.id);
  const easiest = target.routes.reduce<Route["difficulty"]>(
    (best, r) => (RUNGS.indexOf(r.difficulty) < RUNGS.indexOf(best) ? r.difficulty : best),
    "hard",
  );
  return {
    connected,
    needsPerson: connected.some((c) => c.state === "needs_authorization" || c.state === "failing"),
    easiest,
  };
}

/** The one line under a tile's name. */
export function caption(target: Target, s: TargetSummary): string {
  if (s.needsPerson) return s.connected.some((c) => c.state === "failing") ? "Failing" : "Needs sign-in";
  if (s.connected.length > 0) return "Connected";
  if (target.routes.length === 0) return "No way in yet";
  return DIFFICULTY_WORDS[s.easiest];
}

/** What a settings object says about where a connection points, for one line of detail. */
export function whereWords(c: Pick<Connection, "settings" | "kind">): string {
  const s = c.settings;
  if (s.spaceId) return "another space in this organization";
  if (s.url) {
    try {
      return new URL(s.url).host;
    } catch {
      return s.url;
    }
  }
  if (s.command) return [s.command, ...(s.args ?? [])].join(" ");
  return KIND_WORDS[c.kind];
}

/** A name for a tool without its `int.<connection>.` prefix. */
export function shortToolName(name: string): string {
  return name.replace(/^int\.[^.]+\./, "");
}

/** A server read from a pasted `mcpServers` config, ready for `integrations.connect`. */
export interface ImportedServer {
  name: string;
  route: "remote" | "stdio";
  settings: {
    name: string;
    url?: string;
    transport?: "http" | "sse";
    command?: string;
    args?: string[];
    env?: Record<string, string>;
  };
  /** Header values, sent as secret headers since they usually carry tokens. */
  secretHeaders: Record<string, string>;
}

const strings = (v: unknown): Record<string, string> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"))
    : {};

/** Lowercase, keep letters and digits, start at the first letter, at most 24 characters. */
export function importName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^[0-9]+/, "")
    .slice(0, 24);
}

/**
 * Reads the config Claude Desktop and Cursor use, `{"mcpServers": {"name": {...}}}`, or the inner object alone.
 * An entry that can't be read comes back with a `problem` instead of a server.
 */
export function parseServers(
  text: string,
): { servers: ImportedServer[]; problems: { name: string; text: string }[] } | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { error: "That isn't valid JSON." };
  }
  const outer =
    json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  const inner = outer?.mcpServers ?? outer;
  if (!inner || typeof inner !== "object" || Array.isArray(inner) || Object.keys(inner).length === 0)
    return { error: 'Paste an object with an "mcpServers" entry for each server.' };
  const servers: ImportedServer[] = [];
  const problems: { name: string; text: string }[] = [];
  for (const [raw, value] of Object.entries(inner)) {
    const name = importName(raw);
    if (!name) {
      problems.push({ name: raw, text: "Its name has no letters to use. Rename it and try again." });
      continue;
    }
    const e = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    if (typeof e.command === "string" && e.command.trim()) {
      const args = Array.isArray(e.args) ? e.args.filter((a): a is string => typeof a === "string") : [];
      const env = strings(e.env);
      servers.push({
        name,
        route: "stdio",
        settings: {
          name,
          command: e.command.trim(),
          ...(args.length ? { args } : {}),
          ...(Object.keys(env).length ? { env } : {}),
        },
        secretHeaders: {},
      });
    } else if (typeof e.url === "string" && e.url.trim()) {
      const kind = typeof e.type === "string" ? e.type : typeof e.transport === "string" ? e.transport : "";
      const transport =
        kind === "sse" ? "sse" : kind === "http" || kind === "streamable-http" ? "http" : undefined;
      servers.push({
        name,
        route: "remote",
        settings: { name, url: e.url.trim(), ...(transport ? { transport } : {}) },
        secretHeaders: strings(e.headers),
      });
    } else {
      problems.push({ name: raw, text: 'It needs a "command" or a "url".' });
    }
  }
  return { servers, problems };
}
