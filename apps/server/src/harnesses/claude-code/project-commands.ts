import { posix } from "node:path";
import type { HarnessCommand } from "@turnpanel/api";
import { parseFrontmatter } from "../../files/frontmatter.js";

/**
 * A project's own Claude Code commands (`.claude/commands/*.md` in the job's working folder; harnesses.md section 10).
 * TurnPanel starts Claude Code with `--setting-sources user`, so a cloned repo's settings and hooks never load, and
 * with them Claude Code's own reading of these files. TurnPanel lists them for the "/" menu and, when a message runs
 * one, sends Claude Code the command's prompt with its arguments filled in. Only the prompt: a command's `!` shell
 * lines and `allowed-tools` aren't honoured, so a repo can't run anything or widen permissions through them.
 */

export const PROJECT_COMMANDS_DIR = ".claude/commands";
/** At most this many are listed, so a huge folder can't slow the menu. */
const MAX_LISTED = 100;
const MAX_BYTES = 64 * 1024;
const PART = /^[\w.-]+$/;

/** The file a command name runs: `review` is `review.md`, `frontend:component` is `frontend/component.md`. */
export function projectCommandPath(workdir: string, name: string): string | undefined {
  const parts = name.split(":");
  if (parts.length > 2 || parts.some((p) => !PART.test(p) || p.startsWith("."))) return undefined;
  return posix.join(workdir, PROJECT_COMMANDS_DIR, ...parts.slice(0, -1), `${parts.at(-1)}.md`);
}

/** The menu's row for a command file. */
export function projectCommand(name: string, text: string): HarnessCommand {
  const { data, body } = parseFrontmatter(text);
  const described = typeof data.description === "string" ? data.description.trim() : "";
  const firstLine = body
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#"));
  const description = (described || firstLine || "").slice(0, 200);
  const hint = typeof data["argument-hint"] === "string" ? data["argument-hint"].trim() : "";
  return {
    name,
    source: "project",
    ...(description ? { description } : {}),
    ...(hint ? { argumentHint: hint.slice(0, 200) } : {}),
  };
}

/**
 * The prompt a command file gives with its arguments, as Claude Code fills it: `$ARGUMENTS` is all of them and
 * `$1`…`$9` each one; arguments a file doesn't place are added after it.
 */
export function expandProjectCommand(text: string, args: string): string {
  const body = parseFrontmatter(text).body.trim();
  const positional = args.split(/\s+/).filter(Boolean);
  let placed = false;
  const out = body
    .replace(/\$ARGUMENTS\b/g, () => {
      placed = true;
      return args;
    })
    .replace(/\$([1-9])\b/g, (_m, n: string) => {
      placed = true;
      return positional[Number(n) - 1] ?? "";
    });
  return !placed && args ? `${out}\n\nARGUMENTS: ${args}` : out;
}

export interface CommandFolderReader {
  list(path: string): Promise<{ name: string; kind: string; path: string }[]>;
  read(path: string): Promise<string>;
}

/** The working folder's project commands, one folder deep (`frontend/component.md` is `frontend:component`). */
export async function listProjectCommands(
  workdir: string,
  fs: CommandFolderReader,
): Promise<HarnessCommand[]> {
  const root = posix.join(workdir, PROJECT_COMMANDS_DIR);
  const files: { name: string; path: string }[] = [];
  const entries = await fs.list(root).catch(() => []);
  for (const e of entries) {
    if (files.length >= MAX_LISTED) break;
    if (e.kind === "file" && e.name.endsWith(".md")) files.push({ name: e.name.slice(0, -3), path: e.path });
    else if (e.kind === "dir" && PART.test(e.name) && !e.name.startsWith(".")) {
      for (const inner of await fs.list(e.path).catch(() => [])) {
        if (files.length >= MAX_LISTED) break;
        if (inner.kind === "file" && inner.name.endsWith(".md"))
          files.push({ name: `${e.name}:${inner.name.slice(0, -3)}`, path: inner.path });
      }
    }
  }
  const named = files.filter((f) => f.name.split(":").every((p) => PART.test(p)));
  const read = await Promise.all(
    named.map(async (f) => {
      const text = await fs.read(f.path).catch(() => undefined);
      return text === undefined ? undefined : projectCommand(f.name, text.slice(0, MAX_BYTES));
    }),
  );
  return read
    .filter((c): c is HarnessCommand => c !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
}
