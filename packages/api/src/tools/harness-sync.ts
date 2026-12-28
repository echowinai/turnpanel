import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Bringing skills and memory a harness keeps in its own folders into the space (memory-and-skills.md section 10).
 * Native files are read, never changed. Shared memory reaches harnesses through starting instructions.
 */

/** The harnesses whose native folders TurnPanel knows. */
export const SYNC_HARNESSES = [
  "claude-code",
  "codex",
  "pi",
  "opencode",
  "cursor",
  "gemini",
  "antigravity",
  "grok",
] as const;
export const syncHarness = z.enum(SYNC_HARNESSES);
export type SyncHarness = z.infer<typeof syncHarness>;

export const harnessSyncSettings = z.object({
  /** Import each harness's native skills into /space/skills. On by default. */
  skills: z.boolean(),
  /** Import each harness's native memory as memories. On by default. */
  memory: z.boolean(),
  /** The harnesses to read from. */
  harnesses: z.array(syncHarness),
  /** Also read project instruction files (CLAUDE.md, AGENTS.md in a working folder) as memory. They are usually repo docs, so off by default. */
  projectInstructions: z.boolean(),
});
export type HarnessSyncSettings = z.infer<typeof harnessSyncSettings>;

export const syncOutcome = z.enum(["imported", "updated", "skipped", "conflict", "secret", "exported"]);
export type SyncOutcome = z.infer<typeof syncOutcome>;

export const syncItem = z.object({
  kind: z.enum(["skill", "memory"]),
  harness: syncHarness,
  /** Where it came from in the harness's own folders, with `~` for the home folder. */
  source: z.string(),
  /** The skill or memory name in the space. */
  name: z.string(),
  outcome: syncOutcome,
  /** Why it was skipped or flagged, in plain words. */
  reason: z.string().optional(),
});
export type SyncItem = z.infer<typeof syncItem>;

export const syncReport = z.object({
  at: z.string(),
  /** `person` for Import now, `auto` for a run at a job's turn. */
  trigger: z.enum(["person", "auto"]),
  imported: z.number().int(),
  exported: z.number().int().default(0),
  skipped: z.number().int(),
  /** Conflicts and secrets: things a person may want to look at. */
  flagged: z.number().int(),
  /** The items, flagged and imported first; at most 200. */
  items: z.array(syncItem),
});
export type SyncReport = z.infer<typeof syncReport>;

export const nativeLocation = z.object({
  harness: syncHarness,
  label: z.string(),
  /** Skill folders read, `~` for the home folder and `./` for a working folder. */
  skills: z.array(z.string()),
  /** Memory sources read. */
  memory: z.array(z.string()),
});
export type NativeLocation = z.infer<typeof nativeLocation>;

export const harnessSyncGet = defineTool({
  name: "harnesses.sync.get",
  description:
    "Read the space's harness sync setting: whether skills and memory from Claude Code, Codex, Pi and others are brought into the space, the native folders read, and the last sync's summary.",
  input: z.object({}),
  output: z.object({
    settings: harnessSyncSettings,
    locations: z.array(nativeLocation),
    lastReport: syncReport.nullable(),
  }),
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
});

export const harnessSyncSet = defineTool({
  name: "harnesses.sync.set",
  description: "Change the space's harness sync setting. Give only what changes.",
  input: harnessSyncSettings.partial(),
  output: harnessSyncSettings,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["skills", "memory", "harnesses", "projectInstructions"],
});

export const harnessSyncRun = defineTool({
  name: "harnesses.sync.run",
  description:
    "Import now: read the caller's harness skill and memory folders once, as the setting allows, and import what is new. Answers what was imported, skipped and flagged.",
  input: z.object({}),
  output: syncReport,
  access: "manage",
  exposure: exposedTo("session"),
  scope: "space",
});
