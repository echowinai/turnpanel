import { ApiError, agentTools } from "@turnpanel/api";
import { z } from "zod";
import type { CallRequest, DynamicTool, ToolRegistry } from "../registry/registry.js";
import { agentGuidance } from "./guidance.js";

export interface AgentToolsDeps {
  route?(req: CallRequest): Promise<unknown>;
  machine?(spaceId: string): Promise<z.infer<typeof agentTools.contextGet.output>["machine"]>;
  spaceName(spaceId: string): string;
  personName(personId: string): string;
  jobHarness(spaceId: string, jobId: string): string | undefined;
  /** Instruction files from /space (AGENTS.md and the others), in order. */
  instructions(spaceId: string, includeMemoryIndex?: boolean): { file: string; text: string }[];
  pinnedMemories(spaceId: string): { path: string; name: string; text: string }[];
}

/** The proxy tools never proxy to themselves. */
export const TOOL_PROXIES: ReadonlySet<string> = new Set([
  agentTools.toolsSearch.name,
  agentTools.toolsDescribe.name,
  agentTools.toolsCall.name,
]);

export function registerAgentTools(registry: ToolRegistry, deps: AgentToolsDeps): void {
  registry.implement(agentTools.contextGet, async (_input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const p = ctx.principal;
    // The private launch brief already includes selected notes. Keep explicit project lookups intact.
    const hasBrief = p.caller === "director" && p.directorSpaceId === spaceId;
    const tools = registry.visibleTo(p, spaceId).map((t) => t.name);
    return {
      space: { id: spaceId, name: deps.spaceName(spaceId) },
      machine: await deps.machine?.(spaceId).catch(() => undefined),
      person: p.personId ? { id: p.personId, name: deps.personName(p.personId) } : null,
      job: p.jobId ? { id: p.jobId, harness: deps.jobHarness(spaceId, p.jobId) ?? "unknown" } : null,
      instructions: deps.instructions(spaceId, !hasBrief),
      pinnedMemories: hasBrief ? [] : deps.pinnedMemories(spaceId),
      tools: tools.filter((n) => !TOOL_PROXIES.has(n)),
      guidance: agentGuidance(tools, p.caller === "director"),
    };
  });

  registry.implement(agentTools.toolsSearch, (input, ctx) => {
    const words = input.query.toLowerCase().split(/\s+/).filter(Boolean);
    const scored = registry
      .visibleTo(ctx.principal, ctx.spaceId)
      .filter((t) => !TOOL_PROXIES.has(t.name))
      .map((t) => {
        const hay = `${t.name} ${t.description}`.toLowerCase();
        const score = words.length
          ? words.filter((w) => hay.includes(w)).length + (words.some((w) => t.name.includes(w)) ? 1 : 0)
          : 1;
        return { t, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name));
    return {
      items: scored.slice(0, input.limit).map(({ t }) => ({ name: t.name, description: t.description })),
    };
  });

  registry.implement(agentTools.toolsDescribe, (input, ctx) => {
    const tool = registry
      .visibleTo(ctx.principal, ctx.spaceId)
      .find(
        (t) =>
          !TOOL_PROXIES.has(t.name) &&
          (t.name === input.name || Boolean((t as DynamicTool).aliases?.includes(input.name))),
      );
    if (!tool)
      throw new ApiError(
        "not_found",
        `There is no tool called ${input.name} that you may call. Use tools.search.`,
      );
    return {
      name: tool.name,
      description: tool.description,
      inputSchema:
        (tool as DynamicTool).inputJsonSchema ??
        z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }),
    };
  });

  registry.implement(agentTools.toolsCall, async (input, ctx) => {
    if (TOOL_PROXIES.has(input.name))
      throw new ApiError("invalid_input", "Call the tool you want directly, not another proxy tool.");
    // Through the registry again, so the target tool is brokered and audited as itself.
    if (ctx.principal.caller === "director" && deps.route)
      return deps.route({
        principal: ctx.principal,
        space: ctx.spaceId as string,
        requestId: ctx.requestId,
        tool: input.name,
        input: input.input ?? {},
      });
    return ctx.call(input.name, input.input ?? {});
  });
}
