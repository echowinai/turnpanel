import { parseArgs } from "node:util";
import { type AnyTool, ApiError, TOOLS } from "@turnpanel/api";
import { z } from "zod";
import type { ToolListing } from "./client.js";
import type { Ctx } from "./context.js";
import { UsageError } from "./errors.js";
import {
  buildInput,
  commandWords,
  describeFlag,
  type FlagPlan,
  parseArgsOptions,
  planFlags,
} from "./flags.js";
import { type OutputMode, renderOutput } from "./output.js";
import { resolveClient } from "./session.js";

/** What the CLI knows about a tool: from the local registry, or only from the server's listing. */
export interface ToolInfo {
  name: string;
  description: string;
  scope: "space" | "workspace";
  access: string;
  inputSchema: unknown;
  outputSchema?: unknown;
}

const jsonSchema = (schema: z.ZodType, io: "input" | "output") =>
  z.toJSONSchema(schema, { io, unrepresentable: "any" });

export function infoFromRegistry(tool: AnyTool): ToolInfo {
  return {
    name: tool.name,
    description: tool.description,
    scope: tool.scope,
    access: tool.access,
    inputSchema: jsonSchema(tool.input, "input"),
    outputSchema: jsonSchema(tool.output, "output"),
  };
}

/** Local registry first (works offline, gives output schemas); the server's listing covers newer tools. */
export function localTools(): ToolInfo[] {
  return TOOLS.map(infoFromRegistry);
}

export function mergeTools(local: ToolInfo[], remote: ToolListing[]): ToolInfo[] {
  const known = new Set(local.map((t) => t.name));
  return [...local, ...remote.filter((t) => !known.has(t.name))];
}

/** The words that name a tool on the command line: `space.members.set` is `space members set`. */
export function toolCommandWords(tool: Pick<ToolInfo, "name">): string[] {
  return commandWords(tool.name);
}

export interface Positional {
  field: string;
  /** Takes every remaining word, joined with spaces (`turnpanel ask what changed today`). */
  rest?: boolean;
  /** Parsed as JSON when it is valid JSON, kept as text otherwise (`state set count 3`). */
  jsonValue?: boolean;
  required?: boolean;
}

export interface RunOptions {
  positionals?: Positional[];
  /** How the command is spelled, for help and errors. */
  usage: string;
  /** Input a shortcut fills in unless the flags, JSON input or words give it (`notify`'s kind). */
  defaults?: Record<string, unknown>;
}

function globalOptions() {
  return {
    json: { type: "boolean" },
    jsonl: { type: "boolean" },
    input: { type: "string" },
    space: { type: "string" },
    help: { type: "boolean", short: "h" },
  } as const;
}

/**
 * `--json '{...}'` gives input, bare `--json` asks for JSON output. A value that starts with `{` or is `-`
 * means input; anything else after `--json` is the next argument.
 */
export function splitJsonInput(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const next = args[i + 1];
    if (arg === "--json" && next !== undefined && (next === "-" || next.trimStart().startsWith("{"))) {
      out.push("--input", next);
      i++;
    } else if (arg.startsWith("--json=") && arg.slice(7).trimStart().startsWith("{")) {
      out.push(`--input=${arg.slice(7)}`);
    } else {
      out.push(arg);
    }
  }
  return out;
}

export function outputMode(values: { json?: boolean | undefined; jsonl?: boolean | undefined }): OutputMode {
  return values.jsonl ? "jsonl" : values.json ? "json" : "human";
}

export function printResult(ctx: Ctx, value: unknown, mode: OutputMode): void {
  ctx.deps.stdout(`${renderOutput(value, mode, { color: ctx.color, pretty: ctx.deps.isTTY })}\n`);
}

function parseOrUsage<T extends Parameters<typeof parseArgs>[0]>(config: T) {
  try {
    return parseArgs(config);
  } catch (err) {
    throw new UsageError(
      `${err instanceof Error ? err.message : String(err)} Run the command with --help to see its flags.`,
    );
  }
}

export function toolHelp(tool: ToolInfo, plan: FlagPlan, usage: string): string {
  const lines = [`${usage}`, "", tool.description, ""];
  if (plan.flags.length > 0 || plan.jsonOnly.length > 0) {
    lines.push("Input flags:");
    for (const f of plan.flags) lines.push(`  ${describeFlag(f)}`);
    for (const f of plan.jsonOnly) {
      lines.push(
        `  "${f.field}" takes structure: give it in --json '{"${f.field}": ...}'${f.required ? " (required)" : ""}`,
      );
    }
    lines.push("");
  }
  lines.push("Other flags:");
  if (tool.scope === "space")
    lines.push("  --space <id|name>   Which space to act in (not needed inside a space).");
  lines.push(
    "  --json '{...}'      Give all the input as JSON (or --input, or - to read it from standard input). Flags win.",
    "  --json              Print the tool's output as JSON, exactly as the server sent it.",
    "  --jsonl             Print one JSON line per item.",
    "  -h, --help          Show this help.",
  );
  return lines.join("\n");
}

async function readJsonInput(ctx: Ctx, source: string | undefined): Promise<Record<string, unknown>> {
  if (source === undefined) return {};
  const text = source === "-" ? await ctx.deps.readStdin() : source;
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError("The JSON input isn't valid JSON. Check the quotes and braces.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UsageError('The JSON input must be an object, like {"query": "release"}.');
  }
  return parsed as Record<string, unknown>;
}

/** Runs one tool from command-line arguments: flags and JSON become input, the server decides the rest. */
export async function runTool(ctx: Ctx, tool: ToolInfo, args: string[], opts: RunOptions): Promise<number> {
  const plan = planFlags(tool.inputSchema);
  const positionals = opts.positionals ?? [];
  const { values, positionals: words } = parseOrUsage({
    args: splitJsonInput(args),
    options: { ...parseArgsOptions(plan), ...globalOptions() },
    allowPositionals: positionals.length > 0,
    allowNegative: true,
    strict: true,
  });
  const mode = outputMode(values);
  if (values.help) {
    ctx.deps.stdout(`${toolHelp(tool, plan, opts.usage)}\n`);
    return 0;
  }

  const base = await readJsonInput(ctx, values.input as string | undefined);
  const fromWords: Record<string, unknown> = {};
  let at = 0;
  for (const p of positionals) {
    const raw = p.rest ? words.slice(at).join(" ") : words[at];
    at += p.rest ? words.length : 1;
    if (raw === undefined || raw === "") {
      if (p.required !== false) throw new UsageError(`Missing ${p.field}. Usage: ${opts.usage}`);
      continue;
    }
    fromWords[p.field] = p.jsonValue ? tryJson(raw) : raw;
  }
  if (at < words.length && !positionals.some((p) => p.rest)) {
    throw new UsageError(`Unexpected extra input "${words[at]}". Usage: ${opts.usage}`);
  }
  const input = buildInput(plan, values, { ...opts.defaults, ...base, ...fromWords });

  const client = await resolveClient(ctx, { needsSignIn: true });
  const space =
    tool.scope === "space" && typeof values.space === "string"
      ? await client.resolveSpace(values.space)
      : undefined;
  const out = await client.callTool(tool.name, input, tool.scope, space);
  printResult(ctx, out, mode);
  return 0;
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** For a tool the registry doesn't have yet. Exit code 4, like any unavailable feature. */
export function notAvailableOnServer(command: string): ApiError {
  return new ApiError("unavailable", `\`turnpanel ${command}\` is not available on this server yet.`);
}
