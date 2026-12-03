import { type CommandSource, type HarnessCommand, offeredCommands } from "@turnpanel/api";

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Pi's slash commands from `get_commands` (harnesses.md section 10): extension commands, prompt templates and
 * skills. A skill is listed as pi names it less its `skill:` prefix, since the adapter sends `/<skill>` as
 * `/skill:<skill>`. `hidden` are commands TurnPanel itself sends (the permission mode's), never offered.
 */
export function piCommands(listed: unknown, hidden: readonly string[]): HarnessCommand[] {
  const rows: HarnessCommand[] = [];
  const commands = isObject(listed) && Array.isArray(listed.commands) ? listed.commands.filter(isObject) : [];
  for (const c of commands) {
    const raw = typeof c.name === "string" ? c.name.trim() : "";
    if (!raw || hidden.includes(raw) || /\s/.test(raw)) continue;
    const skill = raw.startsWith("skill:");
    const scope = isObject(c.sourceInfo) ? c.sourceInfo.scope : undefined;
    const source: CommandSource = skill
      ? "skill"
      : c.source === "extension"
        ? "plugin"
        : scope === "project"
          ? "project"
          : "user";
    const description = typeof c.description === "string" ? c.description.trim() : "";
    rows.push({
      name: skill ? raw.slice("skill:".length) : raw,
      source,
      ...(description ? { description: description.slice(0, 1000) } : {}),
    });
  }
  return offeredCommands("pi", rows);
}
