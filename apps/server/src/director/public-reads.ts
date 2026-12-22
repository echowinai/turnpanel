import { isDeepStrictEqual } from "node:util";
import { type DirectorAnswer, directorTools, type Job, webTools } from "@turnpanel/api";
import { z } from "zod";

// Only the adapter sees the actual permission packet. Never reconstruct it from a
// title, a rendered command, a saved tool event or an integration's description.
export const readTarget = Symbol("Director public read");
const envelope = z.union([
  z.strictObject({ server: z.literal("turnpanel"), tool: z.string(), arguments: z.unknown() }),
  z.strictObject({ providerIdentifier: z.literal("turnpanel"), toolName: z.string(), args: z.unknown() }),
]);
const proxy = z.strictObject({ name: z.literal("web.fetch"), input: z.unknown() });

export function permissionTarget(name: unknown, raw: unknown): string | undefined {
  let tool = name;
  let input = raw;
  if (name === undefined || name === "mcp_tool_call") {
    const parsed = envelope.safeParse(raw);
    if (!parsed.success) return;
    const packet = parsed.data;
    tool = `mcp__turnpanel__${"tool" in packet ? packet.tool : packet.toolName}`;
    input = "tool" in packet ? packet.arguments : packet.args;
  }
  if (tool === "mcp__turnpanel__tools_call") {
    const nested = proxy.safeParse(input);
    if (!nested.success) return;
    input = nested.data.input;
  } else if (tool !== "mcp__turnpanel__web_fetch") return;
  const parsed = webTools.webFetch.input.safeParse(input);
  return parsed.success && parsed.data.delegated ? parsed.data.url : undefined;
}

// Cursor announces structured input on the same live call ID before asking.
// The displayed argument fence can veto a mismatch, never grant permission.
export function cursorTarget(raw: unknown, content: unknown): string | undefined {
  const packet = envelope.safeParse(raw);
  if (!packet.success || !("args" in packet.data)) return;
  if (content !== undefined) {
    const blocks = z
      .tuple([
        z.object({
          type: z.literal("content"),
          content: z.object({ type: z.literal("text"), text: z.string() }),
        }),
      ])
      .safeParse(content);
    if (!blocks.success) return;
    const fence = /^\x60{3}json\s+([\s\S]+?)\s*\x60{3}$/.exec(blocks.data[0].content.text.trim());
    if (!fence?.[1]) return;
    try {
      if (!isDeepStrictEqual(JSON.parse(fence[1]), packet.data.args)) return;
    } catch {
      return;
    }
  }
  return permissionTarget(undefined, raw);
}

export function readGrant(
  active: { jobId: string | null; publicReads: directorTools.PublicReads } | undefined,
  personId: string,
  spaceId: string,
  jobId: string,
  url: string,
  find: (space: string, id: string) => Job | undefined,
): DirectorAnswer | undefined {
  if (!active?.jobId || !URL.canParse(url)) return;
  const target = new URL(url);
  if (
    !directorTools.publicReadOrigin.safeParse(target.origin).success ||
    (url !== target.origin + target.pathname && url !== target.origin) ||
    !/^\/[a-zA-Z0-9._~/-]*$/.test(target.pathname) ||
    target.pathname
      .split("/")
      .some(
        (segment) =>
          /(?:^|[-_.])(?:log[-_]?(?:in|out)|oauth2?|auth|authorize|authorization|token|password|reset|consent|confirm|approve|grant|callback|invite|verify|checkout|billing|purchase|transfer|pay|payments?|unsubscribe|delete|destroy|sign[-_]?(?:in|out|up))(?:[-_.]|$)/i.test(
            segment,
          ) ||
          /^remove(?:$|\.|[-_](?:user|account|access|member|key|permission|grant|project|space)s?(?:[-_.]|$))/i.test(
            segment,
          ),
      ) ||
    !active.publicReads.some((r) => r.spaceId === spaceId && r.origin === target.origin)
  )
    return;
  const seen = new Set<string>();
  let id: string | undefined = jobId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const job = find(spaceId, id);
    if (!job || job.id !== id || job.spaceId !== spaceId || job.ownerId !== personId || job.archivedAt)
      return;
    if (job.origin && job.origin.kind !== "harness_subagent") {
      if (job.origin.kind !== "director" || job.origin.directorJobId !== active.jobId) return;
      return {
        jobId: active.jobId,
        reason: `Public read allowed by your rule for ${target.origin} in ${spaceId}.`,
      };
    }
    id = job.parentJobId ?? undefined;
  }
  return;
}
