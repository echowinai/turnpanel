import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolResult } from "./pi-api.js";

/** The words the adapter looks for in the select options (apps/server/src/harnesses/pi/pi-adapter.ts). */
export const ALLOW_ONCE = "Allow once";
export const REJECT = "Reject";

/** Tools held for approval in "approve" mode (harnesses.md §4). */
const HELD_TOOLS = new Set(["bash", "edit", "write"]);

/**
 * The command the adapter sends (as a `prompt` of `/turnpanel-permission-mode <mode>`) to change the mode while pi
 * runs. pi runs an extension command at once, even mid-turn, and never shows it to the model. The adapter refuses
 * a person's message that starts with it, so only jobs.setPermissionMode reaches it (harnesses.md §4).
 */
export const PERMISSION_MODE_COMMAND = "turnpanel-permission-mode";
const PERMISSION_MODES = new Set(["approve", "auto"]);

// This runs inside pi, started by TurnPanel's pi adapter, which sets these
// variables for it. It is the one place outside packages/config that reads them.
function setting(name: string): string | undefined {
  const value = process.env[name];
  return value ? value : undefined;
}

class TurnPanelClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  /** Calls a registry tool. The job token implies the space. Errors carry the server's message, never the token. */
  async call(tool: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/v1/tools/${tool}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify(input ?? {}),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      throw new Error(`Could not reach TurnPanel: ${err instanceof Error ? err.message : "network error"}`);
    }
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!response.ok) {
      const message =
        body && typeof body === "object" && "message" in body && typeof body.message === "string"
          ? body.message
          : `TurnPanel answered ${response.status}`;
      throw new Error(message);
    }
    return body;
  }
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
}

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: asText(value) }], details: undefined };
}

function failed(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : "The call failed.";
  return { content: [{ type: "text", text: message }], details: undefined, isError: true };
}

/** Models sometimes pass an object as a JSON string. */
function asObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // fall through to an empty input; the target tool reports what is missing
    }
    return {};
  }
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

interface SpaceContext {
  space?: { name?: string };
  person?: { name?: string } | null;
  instructions?: { file: string; text: string }[];
  pinnedMemories?: { name: string; text: string }[];
  guidance?: string[];
}

export function contextSection(context: SpaceContext): string {
  const parts: string[] = [];
  if (context.space?.name) parts.push(`You are working in the TurnPanel space "${context.space.name}".`);
  if (context.person?.name) parts.push(`You work for ${context.person.name}.`);
  for (const file of context.instructions ?? []) parts.push(`Instructions from ${file.file}:\n${file.text}`);
  if (context.pinnedMemories?.length) {
    parts.push(`Pinned memories:\n${context.pinnedMemories.map((m) => `- ${m.name}: ${m.text}`).join("\n")}`);
  }
  for (const line of context.guidance ?? []) parts.push(line);
  parts.push(
    "For TurnPanel tools, use tools_search to find one, tools_describe for its input, and tools_call to run it.",
  );
  return parts.join("\n\n");
}

/** What the person sees when asked (the adapter parses this JSON from the select title). */
export function approvalTitle(event: ToolCallEvent, cwd: string): string {
  const input = event.input;
  const path =
    typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : "";
  const command =
    event.toolName === "bash" ? String(input.command ?? "") : `${event.toolName} ${path}`.trim();
  const title =
    event.toolName === "bash" ? "Run a command" : event.toolName === "write" ? "Write a file" : "Edit a file";
  return JSON.stringify({
    title,
    detail: command,
    command,
    cwd,
    callId: event.toolCallId,
    tool: event.toolName,
  });
}

export default function turnpanelExtension(pi: ExtensionAPI): void {
  const url = setting("TURNPANEL_URL");
  const token = setting("TURNPANEL_TOKEN");
  const client = url && token ? new TurnPanelClient(url.replace(/\/+$/, ""), token) : undefined;

  if (client) {
    pi.registerTool({
      name: "tools_search",
      label: "Search TurnPanel tools",
      description:
        "Find TurnPanel tools you may call, by words in their name or description. Then use tools_describe for the input and tools_call to run one.",
      promptSnippet: "tools_search: find TurnPanel tools by keyword",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ description: "Words to look for" })),
        limit: Type.Optional(Type.Number({ description: "At most this many results (default 10)" })),
      }),
      async execute(_id, params, signal) {
        try {
          return ok(await client.call("tools.search", params, signal));
        } catch (err) {
          return failed(err);
        }
      },
    });
    pi.registerTool({
      name: "tools_describe",
      label: "Describe a TurnPanel tool",
      description: "Get a TurnPanel tool's description and its input schema as JSON Schema.",
      promptSnippet: "tools_describe: get a TurnPanel tool's input schema",
      parameters: Type.Object({
        name: Type.String({ description: "The tool's name, for example jobs.list" }),
      }),
      async execute(_id, params, signal) {
        try {
          return ok(await client.call("tools.describe", { name: params.name }, signal));
        } catch (err) {
          return failed(err);
        }
      },
    });
    pi.registerTool({
      name: "tools_call",
      label: "Call a TurnPanel tool",
      description: "Call a TurnPanel tool by name with its input. Access is checked as for the tool itself.",
      promptSnippet: "tools_call: run a TurnPanel tool",
      parameters: Type.Object({
        name: Type.String({ description: "The tool's name, for example jobs.list" }),
        input: Type.Optional(Type.Unknown({ description: "The tool's input object" })),
      }),
      async execute(_id, params, signal) {
        try {
          const value = await client.call(
            "tools.call",
            { name: params.name, input: asObject(params.input) },
            signal,
          );
          if (params.name === "desktop.step") {
            const { jpeg, ...metadata } = asObject(value);
            const response = ok(metadata);
            if (typeof jpeg === "string")
              response.content.push({ type: "image", mimeType: "image/jpeg", data: jpeg });
            return response;
          }
          return ok(value);
        } catch (err) {
          return failed(err);
        }
      },
    });

    let section: string | undefined;
    pi.on("before_agent_start", async (event) => {
      if (section === undefined) {
        try {
          section = contextSection((await client.call("context.get", {})) as SpaceContext);
        } catch {
          // Try again on the next prompt; a missing context must not stop the job.
          return;
        }
      }
      event.systemPromptOptions.sections = {
        ...event.systemPromptOptions.sections,
        turnpanel_context: section,
      };
    });
  }

  // Read once at start, then changed only by the adapter's command.
  let permissionMode = setting("TURNPANEL_PERMISSION_MODE");
  if (permissionMode !== undefined) {
    pi.registerCommand(PERMISSION_MODE_COMMAND, {
      description: "TurnPanel sets the permission mode with this; it is not for people.",
      handler: async (args) => {
        const next = args.trim();
        if (!PERMISSION_MODES.has(next)) throw new Error(`There is no permission mode "${next}".`);
        permissionMode = next;
      },
    });
    pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext) => {
      if (permissionMode !== "approve" || !HELD_TOOLS.has(event.toolName)) return undefined;
      let choice: string | undefined;
      try {
        // No timeout: an interactive job waits for a person (jobs.md §4).
        choice = await ctx.ui.select(approvalTitle(event, ctx.cwd), [ALLOW_ONCE, REJECT]);
      } catch {
        choice = undefined;
      }
      if (choice === ALLOW_ONCE) return undefined;
      return { block: true, reason: "A person rejected this action in TurnPanel." };
    });
  }
}
