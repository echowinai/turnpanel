import { z } from "zod";

/**
 * What TurnPanel understands of the Model Context Protocol's messages to a person (job-events.md section 2, "People
 * in the loop" and "Tools"): elicitation forms and the content of a tool's result. The harness owns the MCP
 * connection; adapters hand these on as the server sent them, and the server and the job view read them here, so the
 * two never disagree about what a form asks or what a result holds. Checked against MCP 2026-07-28.
 */

// Elicitation (MCP "elicitation", form mode)

/** A value a person can give in an elicitation form: MCP allows only primitives and lists of strings. */
export const elicitationValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
export type ElicitationValue = z.infer<typeof elicitationValue>;
export const elicitationContent = z.record(z.string(), elicitationValue);
export type ElicitationContent = z.infer<typeof elicitationContent>;

export const ELICITATION_ACTIONS = ["accept", "decline", "cancel"] as const;
export const elicitationAction = z.enum(ELICITATION_ACTIONS);
export type ElicitationAction = z.infer<typeof elicitationAction>;

export interface ElicitationOption {
  value: string;
  label: string;
}

/** One field of an elicitation form, read from the server's `requestedSchema`. */
export type ElicitationField = {
  name: string;
  label: string;
  description?: string;
  required: boolean;
} & (
  | {
      type: "string";
      format?: "email" | "uri" | "date" | "date-time";
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      default?: string;
    }
  | { type: "number" | "integer"; minimum?: number; maximum?: number; default?: number }
  | { type: "boolean"; default?: boolean }
  | { type: "enum"; options: ElicitationOption[]; default?: string }
  | {
      type: "multi_enum";
      options: ElicitationOption[];
      minItems?: number;
      maxItems?: number;
      default?: string[];
    }
  /** A property MCP doesn't define for forms (a nested object, say): typed as JSON, so nothing is dropped. */
  | { type: "json"; schema: unknown; default?: unknown }
);

const STRING_FORMATS = new Set(["email", "uri", "date", "date-time"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function enumOptions(p: Obj): ElicitationOption[] | undefined {
  // Titled: `oneOf` (or `anyOf`) of `{ const, title }`.
  const titled = Array.isArray(p.oneOf) ? p.oneOf : Array.isArray(p.anyOf) ? p.anyOf : undefined;
  if (titled) {
    const options = titled
      .filter(isObj)
      .filter((o) => typeof o.const === "string")
      .map((o) => ({ value: o.const as string, label: text(o.title) ?? (o.const as string) }));
    return options.length ? options : undefined;
  }
  if (Array.isArray(p.enum)) {
    const values = p.enum.filter((v): v is string => typeof v === "string");
    // The legacy form names its values in a parallel `enumNames`.
    const names = Array.isArray(p.enumNames) ? p.enumNames : [];
    return values.map((value, i) => ({ value, label: text(names[i]) ?? value }));
  }
  return undefined;
}

/**
 * The fields of a form-mode `requestedSchema`, in the order the server listed them. A property MCP doesn't allow in
 * a form becomes a `json` field instead of being dropped, so a person can still answer it.
 */
export function elicitationFields(schema: unknown): ElicitationField[] {
  if (!isObj(schema) || !isObj(schema.properties)) return [];
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === "string") : [],
  );
  const out: ElicitationField[] = [];
  for (const [name, raw] of Object.entries(schema.properties)) {
    const p = isObj(raw) ? raw : {};
    const base = {
      name,
      label: text(p.title) ?? name,
      ...(text(p.description) ? { description: p.description as string } : {}),
      required: required.has(name),
    };
    const type = p.type;
    if (type === "array" && isObj(p.items)) {
      const options = enumOptions(p.items);
      if (options) {
        const def = Array.isArray(p.default) ? p.default.filter((d) => typeof d === "string") : undefined;
        out.push({
          ...base,
          type: "multi_enum",
          options,
          ...(count(p.minItems) !== undefined ? { minItems: p.minItems as number } : {}),
          ...(count(p.maxItems) !== undefined ? { maxItems: p.maxItems as number } : {}),
          ...(def ? { default: def } : {}),
        });
        continue;
      }
    }
    if (type === "string" || (type === undefined && (Array.isArray(p.enum) || Array.isArray(p.oneOf)))) {
      const options = enumOptions(p);
      const def = typeof p.default === "string" ? p.default : undefined;
      if (options) {
        out.push({ ...base, type: "enum", options, ...(def !== undefined ? { default: def } : {}) });
        continue;
      }
      if (type === "string") {
        const format = typeof p.format === "string" && STRING_FORMATS.has(p.format) ? p.format : undefined;
        out.push({
          ...base,
          type: "string",
          ...(format ? { format: format as "email" | "uri" | "date" | "date-time" } : {}),
          ...(count(p.minLength) !== undefined ? { minLength: p.minLength as number } : {}),
          ...(count(p.maxLength) !== undefined ? { maxLength: p.maxLength as number } : {}),
          ...(text(p.pattern) ? { pattern: p.pattern as string } : {}),
          ...(def !== undefined ? { default: def } : {}),
        });
        continue;
      }
    }
    if (type === "number" || type === "integer") {
      out.push({
        ...base,
        type,
        ...(count(p.minimum) !== undefined ? { minimum: p.minimum as number } : {}),
        ...(count(p.maximum) !== undefined ? { maximum: p.maximum as number } : {}),
        ...(count(p.default) !== undefined ? { default: p.default as number } : {}),
      });
      continue;
    }
    if (type === "boolean") {
      out.push({ ...base, type, ...(typeof p.default === "boolean" ? { default: p.default } : {}) });
      continue;
    }
    out.push({ ...base, type: "json", schema: raw, ...("default" in p ? { default: p.default } : {}) });
  }
  return out;
}

/** A form's starting values: each field's default, where the server gave one. */
export function elicitationDefaults(fields: readonly ElicitationField[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) if (f.default !== undefined) out[f.name] = f.default;
  return out;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function validUri(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks a person's answers against the form, the way the server will: required fields, types, lengths, ranges,
 * formats and choices. Empty optional fields are left out of the content. `errors` is by field name, in words.
 */
export function validateElicitation(
  fields: readonly ElicitationField[],
  values: Record<string, unknown>,
): { ok: true; content: Record<string, unknown> } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const content: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.name];
    const empty =
      v === undefined ||
      v === null ||
      v === "" ||
      (Array.isArray(v) && v.length === 0 && f.type !== "multi_enum");
    if (empty) {
      if (f.required) errors[f.name] = `${f.label} is required.`;
      continue;
    }
    switch (f.type) {
      case "string": {
        if (typeof v !== "string") {
          errors[f.name] = `${f.label} must be text.`;
          break;
        }
        if (f.minLength !== undefined && v.length < f.minLength)
          errors[f.name] = `${f.label} needs at least ${f.minLength} characters.`;
        else if (f.maxLength !== undefined && v.length > f.maxLength)
          errors[f.name] = `${f.label} can have at most ${f.maxLength} characters.`;
        else if (f.format === "email" && !EMAIL.test(v))
          errors[f.name] = `${f.label} must be an email address.`;
        else if (f.format === "uri" && !validUri(v))
          errors[f.name] = `${f.label} must be a full web address.`;
        else if (f.format === "date" && (!DATE.test(v) || Number.isNaN(Date.parse(v))))
          errors[f.name] = `${f.label} must be a date.`;
        else if (f.format === "date-time" && Number.isNaN(Date.parse(v)))
          errors[f.name] = `${f.label} must be a date and time.`;
        else if (f.pattern && !safeTest(f.pattern, v))
          errors[f.name] = `${f.label} isn't in the expected form.`;
        else content[f.name] = v;
        break;
      }
      case "number":
      case "integer": {
        const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
        if (!Number.isFinite(n)) errors[f.name] = `${f.label} must be a number.`;
        else if (f.type === "integer" && !Number.isInteger(n))
          errors[f.name] = `${f.label} must be a whole number.`;
        else if (f.minimum !== undefined && n < f.minimum)
          errors[f.name] = `${f.label} must be at least ${f.minimum}.`;
        else if (f.maximum !== undefined && n > f.maximum)
          errors[f.name] = `${f.label} must be at most ${f.maximum}.`;
        else content[f.name] = n;
        break;
      }
      case "boolean":
        if (typeof v !== "boolean") errors[f.name] = `${f.label} must be yes or no.`;
        else content[f.name] = v;
        break;
      case "enum":
        if (typeof v !== "string" || !f.options.some((o) => o.value === v))
          errors[f.name] = `Choose one of the options for ${f.label}.`;
        else content[f.name] = v;
        break;
      case "multi_enum": {
        const picked = Array.isArray(v) ? v : [];
        if (!picked.every((p) => typeof p === "string" && f.options.some((o) => o.value === p)))
          errors[f.name] = `Choose from the options for ${f.label}.`;
        else if (picked.length === 0 && f.required) errors[f.name] = `${f.label} is required.`;
        else if (picked.length === 0) break;
        else if (f.minItems !== undefined && picked.length < f.minItems)
          errors[f.name] = `Choose at least ${f.minItems} for ${f.label}.`;
        else if (f.maxItems !== undefined && picked.length > f.maxItems)
          errors[f.name] = `Choose at most ${f.maxItems} for ${f.label}.`;
        else content[f.name] = picked;
        break;
      }
      case "json": {
        if (typeof v !== "string") {
          content[f.name] = v;
          break;
        }
        try {
          content[f.name] = JSON.parse(v);
        } catch {
          errors[f.name] = `${f.label} must be valid JSON.`;
        }
        break;
      }
    }
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, content };
}

function safeTest(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern, "u").test(value);
  } catch {
    return true; // a pattern this engine can't read is the server's to check
  }
}

/**
 * Whether a URL-mode elicitation's address may be opened from TurnPanel: only http and https, and never with
 * credentials in it, as MCP asks of clients. The person still sees the full address before anything opens.
 */
export function openableElicitationUrl(url: string): URL | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    if (u.username || u.password) return undefined;
    return u;
  } catch {
    return undefined;
  }
}

// Tool results (MCP "tools", CallToolResult)

export const mcpAnnotations = z
  .object({
    audience: z.array(z.string()).optional(),
    priority: z.number().optional(),
    lastModified: z.string().optional(),
  })
  .passthrough();
export type McpAnnotations = z.infer<typeof mcpAnnotations>;

/**
 * A tool's result as its server returned it: the content blocks are kept as sent (a type TurnPanel doesn't know yet
 * survives to be shown raw), with large binary data cut by `capMcpResult`.
 */
export const mcpToolResult = z.object({
  content: z.array(z.record(z.string(), z.unknown())),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
  /** The server name, when the harness says which server the tool is on. */
  server: z.string().optional(),
  /** The tool's declared `outputSchema`, when the harness passes it on. */
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  /** An MCP Apps view (`_meta.ui.resourceUri`), when the tool declares one. */
  uiResourceUri: z.string().optional(),
});
export type McpToolResult = z.infer<typeof mcpToolResult>;

export type McpResourceContents =
  | { uri: string; mimeType?: string; text: string }
  | { uri: string; mimeType?: string; blob?: string; omittedBytes?: number };

/** One content block, read: a known MCP type, or `unknown` with the block as it came. */
export type McpContent =
  | { type: "text"; text: string; annotations?: McpAnnotations }
  | {
      type: "image" | "audio";
      mimeType: string;
      data?: string;
      omittedBytes?: number;
      annotations?: McpAnnotations;
    }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      title?: string;
      description?: string;
      mimeType?: string;
      size?: number;
      annotations?: McpAnnotations;
    }
  | { type: "resource"; resource: McpResourceContents; annotations?: McpAnnotations }
  | { type: "unknown"; raw: Record<string, unknown> };

function annotationsOf(block: Obj): { annotations?: McpAnnotations } {
  const parsed = mcpAnnotations.safeParse(block.annotations);
  return parsed.success && block.annotations !== undefined ? { annotations: parsed.data } : {};
}

/** Reads one content block; anything that isn't a well-formed MCP block is `unknown`, never dropped. */
export function readMcpContent(block: Record<string, unknown>): McpContent {
  const t = block.type;
  if (t === "text" && typeof block.text === "string")
    return { type: "text", text: block.text, ...annotationsOf(block) };
  if ((t === "image" || t === "audio") && typeof block.mimeType === "string") {
    return {
      type: t,
      mimeType: block.mimeType,
      ...(typeof block.data === "string" ? { data: block.data } : {}),
      ...(typeof block.omittedBytes === "number" ? { omittedBytes: block.omittedBytes } : {}),
      ...annotationsOf(block),
    };
  }
  if (t === "resource_link" && typeof block.uri === "string") {
    return {
      type: "resource_link",
      uri: block.uri,
      name: typeof block.name === "string" ? block.name : block.uri,
      ...(text(block.title) ? { title: block.title as string } : {}),
      ...(text(block.description) ? { description: block.description as string } : {}),
      ...(text(block.mimeType) ? { mimeType: block.mimeType as string } : {}),
      ...(count(block.size) !== undefined ? { size: block.size as number } : {}),
      ...annotationsOf(block),
    };
  }
  if (t === "resource" && isObj(block.resource) && typeof block.resource.uri === "string") {
    const r = block.resource;
    const mime = text(r.mimeType) ? { mimeType: r.mimeType as string } : {};
    const resource: McpResourceContents =
      typeof r.text === "string"
        ? { uri: r.uri as string, ...mime, text: r.text }
        : {
            uri: r.uri as string,
            ...mime,
            ...(typeof r.blob === "string" ? { blob: r.blob } : {}),
            ...(typeof r.omittedBytes === "number" ? { omittedBytes: r.omittedBytes } : {}),
          };
    return { type: "resource", resource, ...annotationsOf(block) };
  }
  return { type: "unknown", raw: block };
}

/**
 * Whether a block is meant for the person: MCP's `audience` says who a block is for, and one only for the assistant
 * is folded away in the job view rather than shown first.
 */
export function forPerson(content: McpContent): boolean {
  if (content.type === "unknown") return true;
  const audience = content.annotations?.audience;
  return !audience || audience.length === 0 || audience.includes("user");
}

/** The blocks in reading order: higher `priority` first, otherwise as the server sent them. */
export function orderMcpContent(blocks: readonly McpContent[]): McpContent[] {
  const priority = (c: McpContent) => (c.type === "unknown" ? 0.5 : (c.annotations?.priority ?? 0.5));
  return blocks
    .map((c, i) => ({ c, i }))
    .sort((a, b) => priority(b.c) - priority(a.c) || a.i - b.i)
    .map(({ c }) => c);
}

/**
 * Whether a result says more than its text: a block that isn't plain text, annotations, or structured content. Only
 * then is it kept on `tool.ended`; plain text is the call's output already.
 */
export function richMcpResult(result: Pick<McpToolResult, "content" | "structuredContent">): boolean {
  if (result.structuredContent !== undefined && result.structuredContent !== null) return true;
  return result.content.some(
    (b) => b.type !== "text" || b.annotations !== undefined || b._meta !== undefined,
  );
}

/** The most a tool result keeps in an event; binary data past it is replaced by its size. */
export const MAX_MCP_RESULT_BYTES = 512 * 1024;

/**
 * A result small enough for an event: text and structured content are kept, base64 data (images, audio, blobs) is
 * kept while the whole stays under `max`, and past it each piece is replaced by `omittedBytes`.
 */
export function capMcpResult(result: McpToolResult, max = MAX_MCP_RESULT_BYTES): McpToolResult {
  let budget = max - JSON.stringify({ ...result, content: [] }).length;
  const content = result.content.map((block) => {
    const size = JSON.stringify(block).length;
    if (size <= budget) {
      budget -= size;
      return block;
    }
    const omit = (data: unknown) => (typeof data === "string" ? Math.floor((data.length * 3) / 4) : 0);
    if ((block.type === "image" || block.type === "audio") && typeof block.data === "string") {
      const { data, ...rest } = block;
      return { ...rest, omittedBytes: omit(data) };
    }
    if (block.type === "resource" && isObj(block.resource)) {
      const { blob, text: body, ...rest } = block.resource;
      const bytes = typeof body === "string" ? body.length : omit(blob);
      return { ...block, resource: { ...rest, omittedBytes: bytes } };
    }
    if (block.type === "text" && typeof block.text === "string") {
      const keep = Math.max(0, budget);
      budget -= keep;
      return {
        ...block,
        text: `${block.text.slice(0, keep)}\n[cut: ${block.text.length - keep} more characters]`,
      };
    }
    return { type: "unknown_omitted", originalType: String(block.type ?? "unknown"), omittedBytes: size };
  });
  return { ...result, content };
}
