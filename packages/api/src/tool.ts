import { z } from "zod";
import { CALLER_KINDS, type CallerKind } from "./principal.js";

/**
 * Access classes (api.md §5). `self` acts only on the caller's own person
 * (their keys, notifications, personal secrets); `auditor` is the audit log's
 * read access, held by workspace admins and the auditor role.
 */
export const ACCESS_CLASSES = [
  "read",
  "act",
  "manage",
  "space_admin",
  "workspace_admin",
  "self",
  "auditor",
] as const;
export type AccessClass = (typeof ACCESS_CLASSES)[number];

/** MCP annotations name tools and describe effects, never grant access. Missing effect hints use conservative defaults. */
export const toolAnnotationsSchema = z.strictObject({
  title: z.string().min(1).max(80).optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});
export type ToolAnnotations = z.infer<typeof toolAnnotationsSchema>;

export type Exposure = Record<CallerKind, boolean>;

/**
 * What a person's Director may do with a tool it can reach (director.md §4): call it (`allow`), ask its person to
 * allow the exact call first (`confirm`), or hand it to the person (`never`).
 */
export const DIRECTOR_RULES = ["allow", "confirm", "never"] as const;
export type DirectorRule = (typeof DIRECTOR_RULES)[number];

export interface ToolDefinition<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
  N extends string = string,
> {
  /** `<namespace>.<verb>`, e.g. "jobs.start". */
  name: N;
  /** Human identity for dynamic app and connected-server tools. */
  display?: import("./tool-presentation.js").ToolDisplay;
  /** Shown to harnesses and in generated docs; the how-to lives here. */
  description: string;
  input: I;
  output: O;
  access: AccessClass;
  annotations?: ToolAnnotations;
  /**
   * For tools whose access depends on the input (a personal secret is `self`,
   * a space secret is `space_admin`). The broker calls it with validated input.
   */
  accessFor?: (input: z.infer<I>) => AccessClass;
  /** Sends data out of the space or acts in the world. */
  sink?: boolean;
  exposure: Exposure;
  /** Space tools act on one space, given by the call or implied by the credential. */
  scope: "space" | "workspace";
  /**
   * For a workspace tool that may target one space (health.checks with `space`): the space its input names.
   * The broker then also checks that the credential covers it and that the caller's role there allows
   * the access class, so handlers don't re-check roles.
   */
  spaceFrom?: (input: z.infer<I>) => string | undefined;
  /** Only callable while the workspace can reach outside (config-and-air-gap.md §6). */
  needsOutside?: boolean;
  /** Input fields that may be recorded in the audit log (audit.md §6). Everything else is left out. */
  auditInput?: readonly (keyof z.infer<I> & string)[];
  /** Suppress successful calls for private personalization signals. Denials and errors are still audited. */
  auditSuccess?: false;
  /** The Director rule (director.md §4): absent is `allow`. A function decides from the call's input. */
  director?: DirectorRule | ((input: z.infer<I>) => DirectorRule);
  /** Hidden from listings to harnesses (still callable through tools.call where exposed). */
  internal?: boolean;
}

export type AnyTool = ToolDefinition<z.ZodType, z.ZodType, string>;

export function defineTool<I extends z.ZodType, O extends z.ZodType, const N extends string>(
  def: ToolDefinition<I, O, N>,
): ToolDefinition<I, O, N> {
  if (!/^[a-z][a-zA-Z]*(\.[a-z][a-zA-Z]*)+$/.test(def.name)) {
    throw new Error(`Tool name "${def.name}" must be <namespace>.<verb> in camelCase parts`);
  }
  for (const kind of CALLER_KINDS) {
    if (typeof def.exposure[kind] !== "boolean") {
      throw new Error(`Tool "${def.name}" has no exposure entry for caller kind "${kind}"`);
    }
  }
  return def;
}

/** Shorthand for exposure tables like the one in api.md §7: pass the caller kinds that are exposed. */
/** Whether a Director can reach a tool at all: it is exposed to sessions or jobs (director.md §4). */
export function reachableByDirector(tool: Pick<AnyTool, "exposure" | "internal">): boolean {
  return !tool.internal && (tool.exposure.session || tool.exposure.job);
}

/** The Director rule for one call of a tool (director.md §4). */
export function directorRuleFor(tool: Pick<AnyTool, "director">, input: unknown): DirectorRule {
  const rule = tool.director;
  if (rule === undefined) return "allow";
  return typeof rule === "function" ? (rule as (i: unknown) => DirectorRule)(input) : rule;
}

export function exposedTo(...kinds: CallerKind[]): Exposure {
  return Object.fromEntries(CALLER_KINDS.map((k) => [k, kinds.includes(k)])) as Exposure;
}

/** One projection for static, app and integration tools on every MCP listing. */
export function toolAnnotations(
  tool: AnyTool,
): Required<Omit<ToolAnnotations, "title">> & Pick<ToolAnnotations, "title"> {
  const readOnly = tool.annotations?.readOnlyHint ?? tool.access === "read";
  return {
    ...(tool.annotations?.title ? { title: tool.annotations.title } : {}),
    readOnlyHint: readOnly,
    destructiveHint: readOnly ? false : (tool.annotations?.destructiveHint ?? true),
    idempotentHint: readOnly || (tool.annotations?.idempotentHint ?? false),
    // Absence of a sink marker cannot promise a closed world (for example a browser read).
    openWorldHint: tool.annotations?.openWorldHint ?? true,
  };
}
