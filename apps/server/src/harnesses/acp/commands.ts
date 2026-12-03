import { type CommandSource, type HarnessCommand, offeredCommands } from "@turnpanel/api";

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An ACP agent's slash commands from its `available_commands_update` (harnesses.md section 10): each has a name, a
 * description and, when it takes arguments, an `input.hint`. ACP runs one when a prompt's text starts with
 * "/<name>", so nothing else is needed to run them. ACP doesn't say where a command comes from: a namespaced
 * name (`plugin:command`) is taken to be a plugin's, `mcp__server__prompt` an MCP server's, one whose description
 * ends "(user)" or "(project)" the person's or the project's (as Claude Code says), the rest the harness's own.
 */
export function acpCommands(harness: string, update: Json): HarnessCommand[] {
  const listed = Array.isArray(update.availableCommands) ? update.availableCommands.filter(isObject) : [];
  const rows: HarnessCommand[] = [];
  for (const c of listed) {
    const name = typeof c.name === "string" ? c.name.replace(/^\//, "").trim() : "";
    if (!name || /\s/.test(name)) continue;
    let description = typeof c.description === "string" ? c.description.trim() : "";
    const hint = isObject(c.input) && typeof c.input.hint === "string" ? c.input.hint.trim() : "";
    // Claude Code ends the description of the person's own commands with "(user)", a project's with "(project)".
    let source: CommandSource = name.startsWith("mcp__") ? "mcp" : name.includes(":") ? "plugin" : "harness";
    const own = /\s*\((user|project)(?::[^)]*)?\)$/.exec(description);
    if (own) {
      source = own[1] === "project" ? "project" : "user";
      description = description.slice(0, own.index).trim();
    }
    rows.push({
      name,
      source,
      ...(description ? { description: description.slice(0, 1000) } : {}),
      ...(hint ? { argumentHint: hint.slice(0, 200) } : {}),
    });
  }
  return offeredCommands(harness, rows);
}
