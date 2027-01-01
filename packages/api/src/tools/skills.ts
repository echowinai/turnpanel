import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/** The skill folder format is Agent Skills: SKILL.md with name and description (memory-and-skills.md §1). */
export const SKILL_FORMAT_VERSION = 1;
export const skillName = z
  .string()
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    "Use lowercase letters and digits separated by single hyphens, like release-notes.",
  )
  .max(64);

export const reviewPolicy = z.enum(["apply", "propose"]);
export type ReviewPolicy = z.infer<typeof reviewPolicy>;

const nativeId = z.string().regex(/^[a-f0-9]{32}$/);
export const skillSource = z.object({
  harness: z.string(),
  path: z.string(),
  scope: z.enum(["space", "user", "org"]),
  readOnly: z.boolean(),
  synced: z.boolean(),
  sharedName: z.string().optional(),
});
export type SkillSource = z.infer<typeof skillSource>;

export const skillSummary = z.object({
  nativeId: nativeId.optional(),
  sources: z.array(skillSource).optional(),
  modifiedAt: z.string().optional(),
  readOnly: z.boolean().optional(),
  entryFile: z.string().optional(),
  name: z.string(),
  description: z.string(),
  /** Path under /space, for reading with files.read. */
  path: z.string(),
  /** Installed from outside and not yet reviewed by a person in the space. */
  thirdParty: z.boolean(),
  /** Came in through skills.install rather than being written in the space. */
  imported: z.boolean(),
  /** Phrases from the SKILL.md frontmatter `triggers` list: when to load the skill without being asked. */
  triggers: z.array(z.string()),
  /** The files in the skill's folder, SKILL.md included. */
  fileCount: z.number().int(),
  /** Programs under scripts/. */
  scripts: z.array(z.string()),
  /** Set when a script needs something not every platform has (a shell script on Windows, say). */
  scriptWarning: z.string().nullable(),
  /** Agents' changes apply at once (true) or wait for a person to review them (false). */
  selfEvolving: z.boolean(),
  /** Why selfEvolving cannot be changed, or null when it can. */
  selfEvolvingLocked: z.string().nullable(),
});

export type SkillSummary = z.infer<typeof skillSummary>;

export const revisionSummary = z.object({
  id: z.string(),
  skill: z.string(),
  revision: z.number().int(),
  status: z.enum(["applied", "proposed", "rejected"]),
  author: z.string(),
  createdAt: z.string(),
  files: z.array(z.string()),
  preview: z.object({ before: z.string().nullable(), after: z.string().nullable() }).optional(),
});
export type RevisionSummary = z.infer<typeof revisionSummary>;

export const skillsFind = defineTool({
  name: "skills.find",
  description:
    "Find the space's skills by words in their name or description. An empty query lists them all. Then use skills.use to read one. By default this lists /space/skills shared by every harness. Use includeNative to also discover the caller’s own harness sources, and pass the returned nativeId to skills.use.",
  input: z.object({
    query: z.string().default(""),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
    includeNative: z.boolean().default(false),
  }),
  output: z.object({ items: z.array(skillSummary) }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const skillsUse = defineTool({
  name: "skills.use",
  description:
    "Read a skill's instructions and file list. For a native skill, pass nativeId and optionally file to read a particular bundled file. Shared scripts and references can also be read through files.read.",
  input: z.object({ skill: skillName, nativeId: nativeId.optional(), file: z.string().optional() }),
  output: skillSummary.partial().extend({
    name: z.string(),
    description: z.string(),
    raw: z.string().optional(),
    revision: z.number().int().optional(),
    encoding: z.enum(["utf8", "base64"]).optional(),
    folders: z.array(z.string()).optional(),
    instructions: z.string(),
    path: z.string(),
    files: z.array(z.string()),
    thirdParty: z.boolean(),
    imported: z.boolean(),
    triggers: z.array(z.string()),
    scripts: z.array(z.string()),
    scriptWarning: z.string().nullable(),
    selfEvolving: z.boolean(),
    selfEvolvingLocked: z.string().nullable(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  auditInput: ["skill"],
});

export const skillsEdit = defineTool({
  name: "skills.edit",
  description:
    "Change a skill: replace exact text (`old` and `new`), write a whole file (`content`, also for a new skill or file), apply a unified diff (`patch`) or delete a file (`delete`). One call is one revision. Under a propose policy the change waits for a person to review it. Content that looks like a secret is refused. Make and change every skill here (or in /space/skills/<name>/), never in a harness's own skill folder such as ~/.claude/skills, .claude/skills, ~/.codex/skills or .agents/skills, even when a harness's skill-creator suggests one.",
  input: z.object({
    skill: skillName,
    path: z.string().default("SKILL.md"),
    old: z.string().optional(),
    new: z.string().optional(),
    all: z.boolean().optional(),
    content: z.string().optional(),
    expectedContent: z.string().nullable().optional(),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    expectedEncoding: z.enum(["utf8", "base64"]).default("utf8"),
    mkdir: z.boolean().optional(),
    deleteFolder: z.boolean().optional(),
    moveTo: z.string().optional(),
    nativeId: nativeId.optional(),
    patch: z.string().optional(),
    delete: z.boolean().optional(),
  }),
  output: z.object({ revision: revisionSummary.optional() }),
  access: "manage",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  director: (input) => (input.nativeId || input.deleteFolder ? "confirm" : "allow"),
  auditInput: ["skill", "path"],
});

export const skillsReview = defineTool({
  name: "skills.review",
  description:
    "List proposed skill changes (decision list), or apply or reject one by revision id. Decision trust marks a third-party skill as reviewed.",
  input: z.object({
    revisionId: z.string().optional(),
    skill: skillName.optional(),
    decision: z.enum(["list", "apply", "reject", "trust"]).default("list"),
  }),
  output: z.object({ items: z.array(revisionSummary) }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["revisionId", "skill", "decision"],
});

export const skillsInstall = defineTool({
  name: "skills.install",
  description:
    "Install skills from a ZIP archive or a folder on the server (a skill folder, a folder of skill folders, or an extension package with a skills folder). They are marked third-party until reviewed. The marketplace comes later.",
  input: z.object({
    from: z.string().min(1).optional(),
    archive: z
      .string()
      .max(12 * 1024 * 1024)
      .optional(),
    name: skillName.optional(),
  }),
  output: z.object({ installed: z.array(z.string()) }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
});

export const skillsRemove = defineTool({
  name: "skills.remove",
  description: "Delete a skill and all its files. Its revision history is kept.",
  input: z.object({ skill: skillName, nativeId: nativeId.optional() }),
  output: z.object({ ok: z.literal(true) }),
  access: "manage",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["skill"],
});

export const skillsConfigure = defineTool({
  name: "skills.configure",
  description:
    "Choose whether agents' changes to a skill apply at once (selfEvolving) or wait for a person to review them. A skill nobody has reviewed yet always waits.",
  input: z.object({ skill: skillName, selfEvolving: z.boolean() }),
  output: z.object({ skill: z.string(), selfEvolving: z.boolean() }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["skill", "selfEvolving"],
});

export const skillsHistory = defineTool({
  name: "skills.history",
  description: "A skill's revisions, newest first: who changed it, when and which files, applied or not.",
  input: z.object({ skill: skillName }),
  output: z.object({ items: z.array(revisionSummary), current: z.number().int() }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "space",
});

export const skillsRollback = defineTool({
  name: "skills.rollback",
  description: "Restore a skill's files to how they were at an applied revision, as a new revision.",
  input: z.object({ skill: skillName, revision: z.number().int().min(1) }),
  output: z.object({ revision: revisionSummary }),
  access: "manage",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["skill", "revision"],
});

export const skillsCopy = defineTool({
  name: "skills.copy",
  description:
    "Copy a skill, with SKILL.md and every bundled file, into another space you can add skills to. The copy is independent: later edits in one space don't change the other. When the other space already has a skill with that name nothing is written and the answer is a conflict with a free name; call again with onConflict replace to overwrite it, or keep_both to copy under the free name.",
  input: z.object({
    skill: skillName,
    toSpace: z.string().min(1),
    nativeId: nativeId.optional(),
    onConflict: z.enum(["ask", "replace", "keep_both"]).default("ask"),
  }),
  output: z.object({
    status: z.enum(["copied", "replaced", "conflict"]),
    /** The skill's name in the other space (for a conflict, the existing one). */
    name: z.string(),
    spaceId: z.string(),
    /** For a conflict: the name keep_both would copy it under. */
    suggestedName: z.string().nullable(),
  }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["skill", "toSpace", "onConflict"],
});

export const skillsExport = defineTool({
  name: "skills.export",
  description: "Download a skill folder as a ZIP archive.",
  input: z.object({ skill: skillName, nativeId: nativeId.optional() }),
  output: z.object({ filename: z.string(), archive: z.string() }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["skill"],
});
