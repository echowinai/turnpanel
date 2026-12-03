import { z } from "zod";
import { machineSpecs } from "../machine.js";
import { defineTool, exposedTo } from "../tool.js";

export const contextGet = defineTool({
  name: "context.get",
  description:
    "Orientation for a harness: the space, the person you work for, what this credential may do, instruction files and pinned memories. Call it at the start of a session.",
  input: z.object({}),
  output: z.object({
    space: z.object({ id: z.string(), name: z.string() }),
    machine: z
      .object({
        specs: machineSpecs.optional(),
        preset: z.string().optional(),
        cpuPercent: z.number().optional(),
        memoryUsedBytes: z.number().optional(),
        diskUsedBytes: z.number().optional(),
        workDisk: z.object({ used: z.number(), total: z.number() }).optional(),
        cpuCores: z.number(),
        memoryBytes: z.number(),
        diskBytes: z.number(),
        type: z.string(),
        imageVersion: z.string().nullable(),
      })
      .optional(),
    person: z.object({ id: z.string(), name: z.string() }).nullable(),
    job: z.object({ id: z.string(), harness: z.string() }).nullable(),
    instructions: z.array(z.object({ file: z.string(), text: z.string() })),
    pinnedMemories: z.array(z.object({ path: z.string(), name: z.string(), text: z.string() })),
    tools: z.array(z.string()),
    /** Short rules for working in TurnPanel, one per line, for the harness's system prompt. */
    guidance: z.array(z.string()),
  }),
  access: "read",
  exposure: exposedTo("key", "job"),
  scope: "space",
});

const toolSummary = z.object({ name: z.string(), description: z.string() });

export const toolsSearch = defineTool({
  name: "tools.search",
  description:
    "Search the space's current TurnPanel tools by name or description, including tools added since this session began. Use tools_describe for the schema and tools_call to run one. Both take the dotted name returned by this search.",
  input: z.object({ query: z.string().default(""), limit: z.number().int().min(1).max(50).default(10) }),
  output: z.object({ items: z.array(toolSummary) }),
  access: "read",
  exposure: exposedTo("job", "key"),
  scope: "space",
});

export const toolsDescribe = defineTool({
  name: "tools.describe",
  description: "Get a TurnPanel tool's description and its input schema as JSON Schema.",
  input: z.object({ name: z.string() }),
  output: z.object({ name: z.string(), description: z.string(), inputSchema: z.unknown() }),
  access: "read",
  exposure: exposedTo("job", "key"),
  scope: "space",
});

export const toolsCall = defineTool({
  name: "tools.call",
  description:
    "Call a current TurnPanel tool by its dotted registry name with its input. Access is checked as for the tool itself.",
  input: z.object({ name: z.string(), input: z.unknown().default({}) }),
  output: z.unknown(),
  annotations: { readOnlyHint: false },
  access: "read",
  exposure: exposedTo("job", "key"),
  scope: "space",
  auditInput: ["name"],
});
