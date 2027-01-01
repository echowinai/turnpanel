// The part of pi's extension API (@earendil-works/pi-coding-agent 1.5.x) this
// extension uses, declared from docs/spikes/pi.md §4. pi loads the extension
// itself, so the real package is not a dependency; keep this in step with the
// version the server pins.

export interface ToolResult {
  content: (
    | { type: "text"; text: string }
    | { type: "image"; mimeType: "image/jpeg"; data: string; text?: never }
  )[];
  details: unknown;
  isError?: boolean;
}

export interface ExtensionContext {
  cwd: string;
  hasUI: boolean;
  ui: {
    /** Resolves with the chosen option, or undefined when cancelled. */
    select(title: string, options: string[], opts?: { timeout?: number }): Promise<string | undefined>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  /** A TypeBox schema (a JSON Schema object carrying pi's type marker). */
  parameters: unknown;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ): Promise<ToolResult>;
}

export interface ToolCallEvent {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface BeforeAgentStartEvent {
  systemPrompt: string;
  systemPromptOptions: { sections?: Record<string, string> };
}

export interface CommandDefinition {
  description?: string;
  /** `args` is the text after `/name `. A thrown error is reported by pi; the command still counts as handled. */
  handler(args: string, ctx: unknown): Promise<void>;
}

export interface ExtensionAPI {
  registerTool(tool: ToolDefinition): void;
  registerCommand(name: string, command: CommandDefinition): void;
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: ExtensionContext,
    ) => Promise<{ block?: boolean; reason?: string } | undefined>,
  ): void;
  on(
    event: "before_agent_start",
    handler: (event: BeforeAgentStartEvent, ctx: ExtensionContext) => Promise<void>,
  ): void;
}
