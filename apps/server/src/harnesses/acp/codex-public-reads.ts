import { z } from "zod";
import { permissionTarget } from "../../director/public-reads.js";

const announcement = z.strictObject({
  sessionUpdate: z.literal("tool_call"),
  toolCallId: z.string().min(1),
  kind: z.literal("execute"),
  status: z.literal("in_progress"),
  title: z.string(),
  _meta: z.strictObject({ is_mcp_tool_call: z.literal(true) }),
  rawInput: z.strictObject({
    server: z.literal("turnpanel"),
    tool: z.enum(["web_fetch", "tools_call"]),
    arguments: z.unknown(),
  }),
});
const permission = z.strictObject({
  sessionId: z.string().min(1),
  _meta: z.strictObject({ is_mcp_tool_approval: z.literal(true) }),
  toolCall: z.strictObject({
    toolCallId: z.string().min(1),
    kind: z.literal("execute"),
    status: z.literal("pending"),
  }),
  options: z.array(z.strictObject({ optionId: z.string(), kind: z.string(), name: z.string() })),
});

// codex-acp 2.12.1 emits an MCP announcement followed by a permission
// containing only the call ID. Keep no arguments in the transcript lookup.
// Invalidate on any update or permission, including mismatched requests.
export class CodexPublicReads {
  private readonly seen = new Set<string>();
  private readonly pending = new Map<string, { generation: number; url: string }>();

  observe(update: Record<string, unknown>, generation: number | undefined) {
    const id = update.toolCallId;
    if (typeof id !== "string" || !id) return;
    this.pending.delete(id);
    if (this.seen.has(id)) return;
    this.seen.add(id);
    if (generation === undefined) return;
    const parsed = announcement.safeParse(update);
    if (!parsed.success) return;
    // A conflicting display label can veto a packet. It never supplies the tool or arguments.
    if (parsed.data.title !== `mcp.turnpanel.${parsed.data.rawInput.tool}`) return;
    const url = permissionTarget(undefined, parsed.data.rawInput);
    if (url) this.pending.set(id, { generation, url });
  }

  consume(id: string, params: unknown, generation: number | undefined) {
    const live = this.pending.get(id);
    this.pending.delete(id);
    this.seen.add(id);
    if (!live || generation !== live.generation) return;
    const packet = permission.safeParse(params);
    if (!packet.success || packet.data.toolCall.toolCallId !== id) return;
    const { options } = packet.data;
    const ids = options.map((o) => o.optionId);
    if (new Set(ids).size !== ids.length || !ids.includes("allow_once") || !ids.includes("cancel")) return;
    for (const option of options) {
      const expected =
        option.optionId === "allow_once"
          ? "allow_once"
          : option.optionId === "cancel"
            ? "reject_once"
            : ["allow_session", "allow_always"].includes(option.optionId)
              ? "allow_always"
              : undefined;
      if (option.kind !== expected) return;
    }
    return live.url;
  }

  endPrompt() {
    this.pending.clear();
  }
}
