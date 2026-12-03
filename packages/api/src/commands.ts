import { z } from "zod";

/**
 * Slash commands (harnesses.md section 10): what a job's harness can run when a message starts with "/<name>",
 * as the harness itself reported it. One shape for every harness; the "/" menu in the composer reads it.
 */

/**
 * Where a harness command comes from, for the chip beside it in the menu: built into the harness, one of its skills,
 * the project's own commands, the person's own commands, a plugin or extension, or an MCP server's prompt.
 */
export const COMMAND_SOURCES = ["harness", "skill", "project", "user", "plugin", "mcp"] as const;
export type CommandSource = (typeof COMMAND_SOURCES)[number];

export const harnessCommand = z.object({
  /** Without the "/": `compact`, `review`, `frontend:component`. */
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  /** The arguments it takes, as the harness writes them: `<name>`, `[instructions]`. */
  argumentHint: z.string().max(200).optional(),
  source: z.enum(COMMAND_SOURCES),
});
export type HarnessCommand = z.infer<typeof harnessCommand>;

/** How TurnPanel handles a harness command it doesn't offer as it is. */
export interface CommandRule {
  /** Why it isn't offered: it needs the harness's own terminal UI, or TurnPanel does that itself. */
  reason: string;
  /** The TurnPanel command that does the same thing, when there is one. */
  use?: string;
}

/** Commands no harness gets from the menu: signing in and leaving are TurnPanel's own. */
const EVERY_HARNESS: Record<string, CommandRule> = {
  login: { reason: "Signing in to a harness is done in TurnPanel, which keeps the account." },
  logout: { reason: "Signing out of a harness is done in TurnPanel, which keeps the account." },
  exit: { reason: "A job's process is TurnPanel's to end.", use: "stop" },
  quit: { reason: "A job's process is TurnPanel's to end.", use: "stop" },
  model: {
    reason: "TurnPanel switches the job's model, so the job's record and controls follow.",
    use: "model",
  },
  permissions: {
    reason: "TurnPanel switches the job's permission mode, so the job's record and controls follow.",
    use: "permissions",
  },
  clear: {
    reason:
      "Clearing the harness's context would leave the transcript showing a conversation it no longer has.",
    use: "new",
  },
};

const terminalOnly = (what: string): CommandRule => ({
  reason: `Opens ${what} in Claude Code's terminal UI.`,
});

/**
 * Per harness, beyond `EVERY_HARNESS`: commands its own discovery may list that only make sense in its terminal UI
 * or that TurnPanel does itself. Everything else it reports is offered.
 */
export const HARNESS_COMMAND_RULES: Record<string, Record<string, CommandRule>> = {
  "claude-code": {
    config: terminalOnly("settings"),
    doctor: terminalOnly("a health check"),
    ide: terminalOnly("an editor connection"),
    "terminal-setup": terminalOnly("terminal key bindings"),
    theme: terminalOnly("a theme picker"),
    vim: terminalOnly("vim key bindings"),
    statusline: terminalOnly("a status line setup"),
    keybindings: terminalOnly("key bindings"),
    agents: terminalOnly("an agent editor"),
    hooks: terminalOnly("a hook editor"),
    mcp: terminalOnly("an MCP server manager"),
    memory: terminalOnly("an editor for memory files"),
    plugin: terminalOnly("a plugin manager"),
    "output-style": terminalOnly("an output style picker"),
    "privacy-settings": terminalOnly("privacy settings"),
    "install-github-app": terminalOnly("a GitHub app setup"),
    upgrade: terminalOnly("an upgrade page"),
    bug: terminalOnly("a feedback form"),
    feedback: terminalOnly("a feedback form"),
    export: terminalOnly("an export dialog"),
    status: terminalOnly("a status panel"),
    resume: { reason: "TurnPanel resumes a job's session itself; each job is one conversation." },
    rewind: { reason: "TurnPanel rewinds from a message's own actions (edit, retry, fork)." },
    "add-dir": { reason: "The folders a job may use are TurnPanel's (the working folder and the space's)." },
    fast: { reason: "Fast mode is one of the model's options in TurnPanel.", use: "model" },
  },
};

/** The rule for a harness's command, or undefined when it is offered as it is. */
export const harnessCommandRule = (harness: string, name: string): CommandRule | undefined => {
  const key = name.toLowerCase();
  return HARNESS_COMMAND_RULES[harness]?.[key] ?? EVERY_HARNESS[key];
};

/**
 * What the menu offers of what a harness reported: the commands without a rule, each name once (the first wins,
 * so an adapter lists its preferred source first).
 */
export function offeredCommands(harness: string, commands: readonly HarnessCommand[]): HarnessCommand[] {
  const seen = new Set<string>();
  const out: HarnessCommand[] = [];
  for (const c of commands) {
    const key = c.name.toLowerCase();
    if (seen.has(key) || harnessCommandRule(harness, c.name)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/** Two lists say the same thing, so an adapter's repeat report records nothing new. */
export const sameCommands = (a: readonly HarnessCommand[], b: readonly HarnessCommand[]): boolean =>
  a.length === b.length &&
  a.every(
    (c, i) =>
      c.name === b[i]?.name &&
      c.description === b[i]?.description &&
      c.argumentHint === b[i]?.argumentHint &&
      c.source === b[i]?.source,
  );

/**
 * The slash command a message starts with: "/" at the very start, then a name with no further "/" (so a path such
 * as `/usr/bin` or a URL is never one), then the arguments. Null when the message isn't a slash command.
 */
export function parseSlashCommand(text: string): { name: string; args: string } | null {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!m?.[1]) return null;
  return { name: m[1], args: (m[2] ?? "").trim() };
}
