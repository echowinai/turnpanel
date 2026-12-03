/**
 * The "/" menu (harnesses.md section 10, screens.md section 2, "Slash commands"). Typing "/" at the very start of the
 * composer offers the job's harness commands (what the harness reported: built in, skills, project and plugin
 * commands), the space's skills where the harness runs them, and TurnPanel's own commands, filtered as you type.
 * A harness command is sent as the message ("/name args"), as the harness expects; a TurnPanel command runs here.
 */
import { type CommandSource, type HarnessCommand, parseSlashCommand } from "@turnpanel/api";

export type SlashSource = CommandSource | "turnpanel";

/** A value an argument can take, offered under the hint once the command is chosen (a model for `/model`). */
export interface SlashSuggestion {
  value: string;
  label?: string | undefined;
  description?: string | undefined;
}

export interface SlashCommand {
  /** Unique in the menu: the source and the name. */
  key: string;
  name: string;
  description?: string | undefined;
  /** `<name>` is required, `[name]` optional. */
  argumentHint?: string | undefined;
  source: SlashSource;
  /** Values the argument can take, when known. */
  suggestions?: readonly SlashSuggestion[] | undefined;
  /** A TurnPanel command's own doing; absent for a harness command, which is sent as the message. */
  run?: ((args: string) => unknown) | undefined;
  /** Why it can't be used now (a turn is running, the person may not); shown dimmed with the reason. */
  disabled?: string | undefined;
}

/** A skill's command token: lowercased, whitespace collapsed to dashes. */
export const slashToken = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, "-");

/** The chip beside a row: where the command comes from. */
export function sourceLabel(source: SlashSource, harnessLabel: string): string {
  switch (source) {
    case "harness":
      return harnessLabel;
    case "skill":
      return "Skill";
    case "project":
      return "Project";
    case "user":
      return "Yours";
    case "plugin":
      return "Plugin";
    case "mcp":
      return "MCP";
    case "turnpanel":
      return "TurnPanel";
  }
}

/** A group's heading: the source, in the plural where it reads better. */
const groupLabel = (source: SlashSource, harnessLabel: string): string =>
  source === "skill" ? "Skills" : source === "plugin" ? "Plugins" : sourceLabel(source, harnessLabel);

/** The order of the groups when nothing is typed: the harness's own first, TurnPanel's last. */
const GROUP_ORDER: SlashSource[] = ["harness", "skill", "project", "user", "plugin", "mcp", "turnpanel"];

/** The harness's commands and the space's skills as menu rows; a skill the harness already lists is listed once. */
export function harnessSlashCommands(
  commands: readonly HarnessCommand[],
  skills: readonly { name: string; description?: string | undefined }[] = [],
): SlashCommand[] {
  const rows: SlashCommand[] = commands.map((c) => ({
    key: `${c.source}:${c.name}`,
    name: c.name,
    description: c.description,
    argumentHint: c.argumentHint,
    source: c.source,
  }));
  const named = new Set(rows.map((r) => r.name.toLowerCase()));
  for (const s of skills) {
    const name = slashToken(s.name);
    if (!name || named.has(name)) continue;
    named.add(name);
    rows.push({ key: `skill:${name}`, name, description: s.description, source: "skill" });
  }
  return rows;
}

/**
 * Every command the menu offers, TurnPanel's and the harness's. Where both have a name, TurnPanel's is the one typing
 * the name runs (it keeps the job's record and controls in step) and comes first; the harness's stays, picked from
 * the menu by its chip (harnesses.md section 10).
 */
export function mergeSlashCommands(
  turnpanel: readonly SlashCommand[],
  harness: readonly SlashCommand[],
): SlashCommand[] {
  return [...turnpanel, ...harness];
}

/** The command a typed name runs: the first with that name, so TurnPanel's where both have it. */
export function resolveSlash(commands: readonly SlashCommand[], name: string): SlashCommand | undefined {
  const key = name.toLowerCase();
  return commands.find((c) => c.name.toLowerCase() === key);
}

/**
 * The partial command being typed, while the field holds only "/" and a name (no space yet): the window in which
 * the menu lists commands. Null once arguments begin, or when the text isn't a slash command at all ("/" inside
 * text, a path such as `/usr/bin`, a URL).
 */
export const slashMenuQuery = (input: string): string | null => {
  const m = /^\/([^\s/]*)$/.exec(input);
  return m ? (m[1] ?? "").toLowerCase() : null;
};

/** The command whose arguments are being typed (`/model gp`), and those arguments, or null. */
export function slashArguments(
  input: string,
  commands: readonly SlashCommand[],
  chosen?: SlashCommand | null,
): { command: SlashCommand; args: string } | null {
  if (!/^\/[^\s/]+\s/.test(input)) return null;
  const parsed = parseSlashCommand(input);
  if (!parsed) return null;
  const command =
    chosen && chosen.name.toLowerCase() === parsed.name.toLowerCase()
      ? chosen
      : resolveSlash(commands, parsed.name);
  return command ? { command, args: input.replace(/^\/\S+\s/, "") } : null;
}

/** A command can't run without an argument: its hint is `<…>` and doesn't say the argument is optional. */
export const needsArguments = (c: SlashCommand): boolean =>
  Boolean(c.argumentHint && /^\s*</.test(c.argumentHint) && !/optional/i.test(c.argumentHint));

/**
 * How well a query matches a name, higher is better, or null when it doesn't: the whole name, then its start,
 * then the start of a word in it, then its letters in order (fuzzy). The description only counts when the name
 * doesn't match at all, and lowest.
 */
export function slashScore(query: string, c: Pick<SlashCommand, "name" | "description">): number | null {
  const q = query.toLowerCase();
  const name = c.name.toLowerCase();
  if (!q) return 0;
  if (name === q) return 1000;
  if (name.startsWith(q)) return 800;
  const words = name.split(/[-_:.\s]+/);
  if (words.some((w) => w.startsWith(q))) return 600;
  if (name.includes(q)) return 500;
  // Letters in order, closer together scoring higher.
  let at = -1;
  let gaps = 0;
  for (const ch of q) {
    const next = name.indexOf(ch, at + 1);
    if (next < 0) {
      at = -2;
      break;
    }
    if (at >= 0) gaps += next - at - 1;
    at = next;
  }
  if (at !== -2) return Math.max(150, 300 - gaps);
  if (q.length >= 3 && c.description?.toLowerCase().includes(q)) return 100;
  return null;
}

export interface SlashGroup {
  id: string;
  label: string;
  items: SlashCommand[];
}

/**
 * The menu for what has been typed: with nothing after "/", the recently used commands first, then one group per
 * source; once something is typed, the matches best first, recently used ones ahead of equal matches, as one group.
 */
export function slashMenu(
  commands: readonly SlashCommand[],
  query: string,
  recent: readonly string[],
  harnessLabel: string,
): SlashGroup[] {
  const recency = (c: SlashCommand) => {
    const i = recent.indexOf(c.key);
    return i < 0 ? 0 : recent.length - i;
  };
  if (query) {
    const scored = commands
      .map((c) => ({ c, score: slashScore(query, c) }))
      .filter((x): x is { c: SlashCommand; score: number } => x.score !== null)
      .sort(
        (a, b) =>
          b.score - a.score ||
          recency(b.c) - recency(a.c) ||
          a.c.name.length - b.c.name.length ||
          a.c.name.localeCompare(b.c.name),
      );
    return scored.length ? [{ id: "matches", label: "Commands", items: scored.map((x) => x.c) }] : [];
  }
  const groups: SlashGroup[] = [];
  const recentRows = recent
    .map((key) => commands.find((c) => c.key === key))
    .filter((c): c is SlashCommand => c !== undefined)
    .slice(0, 5);
  if (recentRows.length) groups.push({ id: "recent", label: "Recent", items: recentRows });
  const shown = new Set(recentRows.map((c) => c.key));
  for (const source of GROUP_ORDER) {
    const items = commands
      .filter((c) => c.source === source && !shown.has(c.key))
      .sort((a, b) => (source === "turnpanel" ? 0 : a.name.localeCompare(b.name)));
    if (items.length) groups.push({ id: source, label: groupLabel(source, harnessLabel), items });
  }
  return groups;
}

/** The suggestions for an argument being typed: those starting with it first, then those containing it. */
export function slashSuggestions(command: SlashCommand, args: string): SlashSuggestion[] {
  const list = command.suggestions ?? [];
  const q = args.trim().toLowerCase();
  if (!q) return [...list];
  const text = (s: SlashSuggestion) => `${s.value} ${s.label ?? ""}`.toLowerCase();
  const starts = list.filter(
    (s) => s.value.toLowerCase().startsWith(q) || s.label?.toLowerCase().startsWith(q),
  );
  const rest = list.filter((s) => !starts.includes(s) && text(s).includes(q));
  return [...starts, ...rest];
}

const RECENT_KEY = "tp.slash.recent";
const RECENT_MAX = 8;

/** The commands this browser used last, newest first, by key. */
export function recentSlash(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as unknown;
    return Array.isArray(raw)
      ? raw.filter((k): k is string => typeof k === "string").slice(0, RECENT_MAX)
      : [];
  } catch {
    return [];
  }
}

export function rememberSlash(key: string): string[] {
  const next = [key, ...recentSlash().filter((k) => k !== key)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage full or off: the menu just has no recent group.
  }
  return next;
}
