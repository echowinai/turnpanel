import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/** The memory file format (memory-and-skills.md §1). Version 1; additive changes only. */
export const MEMORY_FORMAT_VERSION = 1;
export const MEMORY_KINDS = ["about-you", "preference", "project", "reference"] as const;
export const memoryKind = z.enum(MEMORY_KINDS);
export type MemoryKind = z.infer<typeof memoryKind>;

/** A memory's name is its file name without `.md`. */
export const memoryName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,79}$/,
    "Use lowercase letters, digits, . _ and -, starting with a letter or digit (at most 80 characters).",
  );

export const memoryFrontmatter = z.object({
  name: memoryName,
  description: z.string().max(300),
  kind: memoryKind,
  pinned: z.boolean(),
});
export type MemoryFrontmatter = z.infer<typeof memoryFrontmatter>;

export const memorySummary = z.object({
  name: z.string(),
  description: z.string(),
  kind: memoryKind,
  pinned: z.boolean(),
  /** Path under /space, for reading with files.read. */
  path: z.string(),
  /** Where the memory came from when it was brought in from a harness's own memory (`source` in its frontmatter). */
  source: z.string().optional(),
});
export type MemorySummary = z.infer<typeof memorySummary>;

export const memorySearch = defineTool({
  name: "memory.search",
  description:
    "Search the space's memory by meaning and keywords. Returns names, descriptions and the paths to read; pinned memories come first. An empty query lists the memory index.",
  input: z.object({
    query: z.string().default(""),
    limit: z.number().int().min(1).max(50).default(8),
  }),
  output: z.object({ items: z.array(memorySummary) }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
});

export const memorySave = defineTool({
  name: "memory.save",
  description:
    "Create or update a memory by name. Give `body` (with description and kind) to write the whole memory, or `old` and `new` for one exact-text replacement, or `patch` (a unified diff) for a long memory. Never save secrets or task state; content that looks like a secret is refused.",
  input: z.object({
    name: memoryName,
    description: z.string().max(300).optional(),
    kind: memoryKind.optional(),
    pinned: z.boolean().optional(),
    body: z.string().optional(),
    old: z.string().optional(),
    new: z.string().optional(),
    all: z.boolean().optional(),
    patch: z.string().optional(),
  }),
  output: z.object({ memory: memorySummary, created: z.boolean() }),
  access: "manage",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["name"],
});

export const memoryForget = defineTool({
  name: "memory.forget",
  description: "Delete a memory by name. Give archived to delete one from the archive.",
  input: z.object({ name: memoryName, archived: z.boolean().optional() }),
  output: z.object({ ok: z.literal(true) }),
  access: "manage",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["name"],
});

/** A memory with its text, for the Memory screen. */
export const memoryEntry = memorySummary.extend({ body: z.string(), archived: z.boolean() });
export type MemoryEntry = z.infer<typeof memoryEntry>;

export const memoryList = defineTool({
  name: "memory.list",
  description:
    "List the space's memories with their text: the ones jobs see (pinned first), or the archive with archived. Also says how many are archived.",
  input: z.object({ archived: z.boolean().default(false) }),
  output: z.object({
    items: z.array(memoryEntry),
    archivedCount: z.number().int(),
    /** Where the files are, as a job sees them. */
    folder: z.string(),
  }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "space",
});

export const memoryArchive = defineTool({
  name: "memory.archive",
  description:
    "Move a memory to the archive: kept, but out of the index and search, so jobs stop seeing it. memory.restore brings it back.",
  input: z.object({ name: memoryName }),
  output: z.object({ ok: z.literal(true) }),
  access: "manage",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["name"],
});

export const memoryRestore = defineTool({
  name: "memory.restore",
  description: "Bring an archived memory back into the index. Refused when a memory has that name now.",
  input: z.object({ name: memoryName }),
  output: z.object({ memory: memorySummary }),
  access: "manage",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["name"],
});

export const DEFAULT_MAINTENANCE_BUDGET = 20_000;

export const memorySettingsView = z.object({
  /** Index and pinned memories go to jobs at the start (context.get). Off: jobs get none; the files stay. */
  inject: z.boolean(),
  /** Agents may search earlier jobs in this space (jobs.find). People's own search is unaffected. */
  pastJobSearch: z.boolean(),
  /** After a job ends, a model reads it and saves memories worth keeping. */
  curator: z.boolean(),
  dailyBudget: z.number().int().min(10_000).max(500_000).optional(),
});
export type MemorySettingsView = z.infer<typeof memorySettingsView>;

export const memorySettingsGet = defineTool({
  name: "memory.settings.get",
  description: "Read the space's memory settings: injection into jobs, past-job search and the curator.",
  input: z.object({}),
  output: memorySettingsView,
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
});

export const memorySettingsSet = defineTool({
  name: "memory.settings.set",
  description: "Change the space's memory settings. Give only what changes.",
  input: memorySettingsView.partial(),
  output: memorySettingsView,
  access: "space_admin",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["inject", "pastJobSearch", "curator", "dailyBudget"],
});

export const memoryHistory = defineTool({
  name: "memory.history",
  description: "Read previously saved versions of a shared memory.",
  input: z.object({ name: memoryName, limit: z.number().int().min(1).max(20).default(10) }),
  output: z.object({ items: z.array(z.object({ savedAt: z.string(), content: z.string() })) }),
  access: "manage",
  exposure: exposedTo("session"),
  scope: "space",
});

export const memoryMaintenanceHistory = defineTool({
  name: "memory.maintenance.history",
  description: "Browse background memory and skill maintenance runs and their recent chat logs.",
  input: z.object({
    limit: z.number().int().min(1).max(20).default(10),
    offset: z.number().int().min(0).default(0),
  }),
  output: z.object({
    items: z.array(
      z.object({
        jobId: z.string().nullable(),
        seq: z.number().int(),
        createdAt: z.number().int(),
        status: z.enum(["pending", "done", "failed"]),
        attempts: z.number().int(),
        prompt: z.string().nullable(),
        reply: z.string().nullable(),
        reason: z.string().nullable().optional(),
        estimatedTokens: z.number().int().nullable().optional(),
        inputTokens: z.number().int().nullable().optional(),
        outputTokens: z.number().int().nullable().optional(),
        changes: z.string().nullable().optional(),
      }),
    ),
  }),
  access: "space_admin",
  exposure: exposedTo("session"),
  scope: "space",
});
