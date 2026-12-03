import { isObject, type Json, obj, str } from "../streams.js";
import { MCP_SERVER_NAME } from "./map-updates.js";

/**
 * TurnPanel's MCP server not connecting in a harness's session, and putting that right (harnesses.md section 5c,
 * ticket #199).
 *
 * claude-agent-acp says a server the client gave it didn't start once per session, from Claude Code's `system/init`:
 * as a `notice` update to a client that takes them, else as a line of the transcript marked in `_meta`. Claude Code
 * gives up on a server that fails as it starts after about six seconds of retries, and a session never tries it again
 * by itself, so the adapter reconnects it with the harness's own command (`acp.mcpReconnectCommand`).
 */

const FAILED = new RegExp(`^MCP server "${MCP_SERVER_NAME}" (failed to start|needs authentication)`);

/** What a `session/update` says about TurnPanel's server not connecting, or undefined when it says nothing of it. */
export function mcpServerFailure(update: Json): string | undefined {
  switch (str(update, "sessionUpdate")) {
    case "notice": {
      const title = str(update, "title") ?? "";
      if (!FAILED.test(title)) return undefined;
      const description = str(update, "description");
      return description ? `${title}: ${description}` : title;
    }
    case "agent_message_chunk": {
      const meta = obj(obj(update, "_meta"), "claudeCode");
      if (str(meta, "kind") !== "mcpServerStatus" || str(meta, "server") !== MCP_SERVER_NAME)
        return undefined;
      const content = update.content;
      const text = (isObject(content) && typeof content.text === "string" ? content.text : "")
        .replace(/^[\s>]+/gm, "")
        .replaceAll("**", "")
        .trim();
      return text || `MCP server "${MCP_SERVER_NAME}" is ${str(meta, "status") ?? "not connected"}`;
    }
    default:
      return undefined;
  }
}

export type ReconnectResult = { ok: true } | { ok: false; error: string };

/** Markdown escapes taken out again, so an error reads as the server gave it. */
const unescapeMarkdown = (text: string) => text.replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, "$1");

/**
 * What came of a reconnect, read from claude-agent-acp's answer to `/mcp reconnect <server>`: "- Reconnected
 * `turnpanel`", or "- Couldn't reconnect `turnpanel`: <error>", then the servers as they are now, a failed one with
 * its error ("- `turnpanel`: <error>" under "**Failed**").
 */
export function reconnectResult(markdown: string): ReconnectResult {
  const name = `\`${MCP_SERVER_NAME}\``;
  const lines = markdown.split(/\r?\n/).map((l) => l.trim());
  if (lines.some((l) => l === `- Reconnected ${name}`)) return { ok: true };
  const refused = lines.find((l) => l.startsWith(`- Couldn't reconnect ${name}`));
  const listed = (() => {
    const failedAt = lines.indexOf("**Failed**");
    if (failedAt < 0) return undefined;
    for (const line of lines.slice(failedAt + 1)) {
      if (!line.startsWith("- ")) break;
      if (line.startsWith(`- ${name}: `)) return line.slice(`- ${name}: `.length);
    }
    return undefined;
  })();
  const said = refused?.slice(`- Couldn't reconnect ${name}`.length).replace(/^:\s*/, "");
  const error = said || listed || markdown.trim() || "The harness gave no answer.";
  return { ok: false, error: unescapeMarkdown(error).replace(/;\s*\d+ tools?$/, "") };
}
