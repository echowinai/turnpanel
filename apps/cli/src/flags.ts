import { UsageError } from "./errors.js";

/** Flag names the CLI itself owns; a tool field with one of these names is reachable only through --json. */
export const RESERVED_FLAGS = ["json", "jsonl", "input", "space", "help", "version"] as const;

type JsonSchema = Record<string, unknown>;

export type FlagKind = "string" | "number" | "integer" | "boolean" | "enum";

export interface FlagSpec {
  /** The tool input field, camelCase. */
  field: string;
  /** The flag without dashes, kebab-case. */
  flag: string;
  kind: FlagKind;
  values?: string[];
  required: boolean;
  description?: string;
  minimum?: number;
  maximum?: number;
}

export interface FlagPlan {
  flags: FlagSpec[];
  /** Fields that need structure (objects, arrays, unions) or clash with a CLI flag: --json only. */
  jsonOnly: { field: string; required: boolean }[];
}

export function kebab(field: string): string {
  return field.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/** `space.members.set` -> ["space", "members", "set"]; `people.setRole` -> ["people", "set-role"]. */
export function commandWords(toolName: string): string[] {
  return toolName.split(".").map(kebab);
}

const isRecord = (v: unknown): v is JsonSchema => typeof v === "object" && v !== null && !Array.isArray(v);

/** Looks through "or null" so a nullable string is still a string flag. */
function unwrapNullable(schema: JsonSchema): JsonSchema {
  const options = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(options)) {
    const rest = options.filter((o) => !(isRecord(o) && o.type === "null"));
    if (rest.length === 1 && isRecord(rest[0]))
      return { ...schema, ...rest[0], anyOf: undefined, oneOf: undefined };
    return schema;
  }
  if (Array.isArray(schema.type)) {
    const rest = schema.type.filter((t) => t !== "null");
    if (rest.length === 1) return { ...schema, type: rest[0] };
  }
  return schema;
}

function specFor(field: string, raw: unknown, required: boolean): FlagSpec | undefined {
  if (!isRecord(raw)) return undefined;
  const schema = unwrapNullable(raw);
  const base = {
    field,
    flag: kebab(field),
    required,
    ...(typeof schema.description === "string" ? { description: schema.description } : {}),
  };
  if (Array.isArray(schema.enum) && schema.enum.every((v) => typeof v === "string")) {
    return { ...base, kind: "enum", values: schema.enum as string[] };
  }
  if (typeof schema.const === "string") return { ...base, kind: "enum", values: [schema.const] };
  switch (schema.type) {
    case "string":
      return { ...base, kind: "string" };
    case "boolean":
      return { ...base, kind: "boolean" };
    case "number":
    case "integer":
      return {
        ...base,
        kind: schema.type,
        ...(typeof schema.minimum === "number" ? { minimum: schema.minimum } : {}),
        ...(typeof schema.maximum === "number" ? { maximum: schema.maximum } : {}),
      };
    default:
      return undefined;
  }
}

/** Builds the flag list from a tool's input JSON Schema (the same schema `GET /api/v1/tools` sends). */
export function planFlags(inputSchema: unknown): FlagPlan {
  const plan: FlagPlan = { flags: [], jsonOnly: [] };
  if (!isRecord(inputSchema) || !isRecord(inputSchema.properties)) return plan;
  const required = new Set(Array.isArray(inputSchema.required) ? (inputSchema.required as string[]) : []);
  for (const [field, raw] of Object.entries(inputSchema.properties)) {
    const spec = specFor(field, raw, required.has(field));
    const clashes = spec && (RESERVED_FLAGS as readonly string[]).includes(spec.flag);
    if (spec && !clashes) plan.flags.push(spec);
    else plan.jsonOnly.push({ field, required: required.has(field) });
  }
  return plan;
}

/** The options object for `util.parseArgs` that matches a plan. */
export function parseArgsOptions(plan: FlagPlan): Record<string, { type: "string" | "boolean" }> {
  return Object.fromEntries(
    plan.flags.map((f) => [
      f.flag,
      { type: f.kind === "boolean" ? ("boolean" as const) : ("string" as const) },
    ]),
  );
}

function parseValue(spec: FlagSpec, raw: string): unknown {
  switch (spec.kind) {
    case "string":
      return raw;
    case "enum":
      if (!spec.values?.includes(raw)) {
        throw new UsageError(`--${spec.flag} must be one of: ${spec.values?.join(", ")} (got "${raw}").`);
      }
      return raw;
    case "number":
    case "integer": {
      const n = raw.trim() === "" ? Number.NaN : Number(raw);
      if (!Number.isFinite(n)) throw new UsageError(`--${spec.flag} must be a number (got "${raw}").`);
      if (spec.kind === "integer" && !Number.isInteger(n)) {
        throw new UsageError(`--${spec.flag} must be a whole number (got "${raw}").`);
      }
      if (spec.minimum !== undefined && n < spec.minimum) {
        throw new UsageError(`--${spec.flag} must be at least ${spec.minimum} (got ${raw}).`);
      }
      if (spec.maximum !== undefined && n > spec.maximum) {
        throw new UsageError(`--${spec.flag} must be at most ${spec.maximum} (got ${raw}).`);
      }
      return n;
    }
    case "boolean":
      return raw === "true";
  }
}

/**
 * Turns parsed flag values into tool input, on top of `base` (the --json input).
 * Flags win over --json. Required fields still missing are reported as one usage error.
 */
export function buildInput(
  plan: FlagPlan,
  values: Record<string, unknown>,
  base: Record<string, unknown> = {},
): Record<string, unknown> {
  const input: Record<string, unknown> = { ...base };
  for (const spec of plan.flags) {
    const given = values[spec.flag];
    if (given === undefined) continue;
    input[spec.field] = typeof given === "boolean" ? given : parseValue(spec, String(given));
  }
  const missing = [
    ...plan.flags.filter((f) => f.required && input[f.field] === undefined).map((f) => `--${f.flag}`),
    ...plan.jsonOnly
      .filter((f) => f.required && input[f.field] === undefined)
      .map((f) => `"${f.field}" (in --json)`),
  ];
  if (missing.length > 0) {
    throw new UsageError(
      `Missing required ${missing.length === 1 ? "input" : "inputs"}: ${missing.join(", ")}.`,
    );
  }
  return input;
}

/** One line of `--help` per flag. */
export function describeFlag(spec: FlagSpec): string {
  const type =
    spec.kind === "boolean"
      ? `--${spec.flag} | --no-${spec.flag}`
      : spec.kind === "enum"
        ? `--${spec.flag} <${spec.values?.join("|")}>`
        : spec.kind === "string"
          ? `--${spec.flag} <text>`
          : `--${spec.flag} <${spec.kind === "integer" ? "whole number" : "number"}>`;
  return `${type}${spec.required ? " (required)" : ""}${spec.description ? `  ${spec.description}` : ""}`;
}
