import { ApiError, serviceTools } from "@turnpanel/api";

type ServiceDefinition = serviceTools.ServiceDefinition;

/** Parses a definition, answering `invalid_input` with zod's words for what is wrong. */
export function parseDefinition(input: unknown): ServiceDefinition {
  const parsed = serviceTools.serviceDefinition.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new ApiError("invalid_input", `The service isn't valid. ${where}${issue?.message ?? "Check it."}`, {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  return parsed.data;
}

/** The parts merged key by key by `services.update`; every other key replaces the old value as a whole. */
const MERGED = ["restart", "healthCheck", "limits", "logs", "stop"] as const;

/**
 * A definition with `changes` applied (services.update): `null` removes an optional key, the objects in MERGED
 * merge key by key, and everything else replaces what was there.
 */
export function applyChanges(
  current: ServiceDefinition,
  changes: Record<string, unknown>,
): ServiceDefinition {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) {
      delete next[key];
      continue;
    }
    const old = next[key];
    next[key] =
      (MERGED as readonly string[]).includes(key) &&
      old &&
      typeof old === "object" &&
      typeof value === "object" &&
      !Array.isArray(value)
        ? withoutNulls({ ...(old as object), ...(value as object) })
        : value;
  }
  // A health check whose type changed drops the old type's target, so a tcp check doesn't keep an http url.
  const check = next.healthCheck as Record<string, unknown> | undefined;
  const changedCheck = changes.healthCheck as Record<string, unknown> | undefined;
  if (check && changedCheck?.type && changedCheck.type !== current.healthCheck?.type) {
    for (const field of ["url", "port", "command"]) if (!(field in changedCheck)) delete check[field];
  }
  if (next.port === undefined) delete next.forward;
  return parseDefinition(next);
}

/** A merged object with the keys set to null taken out: `limits: { memoryMiB: null }` removes that limit. */
function withoutNulls(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null));
}

/** The settings a running process was started with: changing one of them needs a restart to take effect. */
export function needsRestart(before: ServiceDefinition, after: ServiceDefinition): boolean {
  const pick = (d: ServiceDefinition) =>
    JSON.stringify([d.command, d.cwd ?? null, d.env, d.runAs ?? null, d.limits, d.healthCheck ?? null]);
  return pick(before) !== pick(after);
}

/**
 * Fills `${NAME}` in each value from the space's variables and secrets (`known`); `$${` stays a literal `${`.
 * A name that isn't known is an error, so a service never starts with an empty password by mistake.
 */
export function expandEnv(
  env: Record<string, string>,
  known: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const missing = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    out[key] = value.replace(
      /\$(\$?)\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (whole, escaped: string, name: string) => {
        if (escaped) return whole.slice(1);
        const found = known[name];
        if (found === undefined) {
          missing.add(name);
          return "";
        }
        return found;
      },
    );
  }
  if (missing.size > 0)
    throw new ApiError(
      "invalid_input",
      `The service's environment names ${[...missing].map((n) => `\${${n}}`).join(", ")}, which the space has no variable or secret for. Add it in the space's settings, or change env.`,
    );
  return out;
}

/** The program to start: the command, wrapped in the limits it asks for (`ulimit`, `nice`). */
export function commandArgv(def: ServiceDefinition): string[] {
  const argv = typeof def.command === "string" ? ["/bin/sh", "-c", def.command] : [...def.command];
  const { memoryMiB, nice, openFiles } = def.limits;
  if (memoryMiB === undefined && nice === undefined && openFiles === undefined) return argv;
  const steps: string[] = [];
  // A limit the system refuses is said once in the log and the service starts anyway.
  if (memoryMiB !== undefined)
    steps.push(
      `ulimit -v ${memoryMiB * 1024} 2>/dev/null || echo "TurnPanel: couldn't limit memory here" >&2`,
    );
  if (openFiles !== undefined)
    steps.push(`ulimit -n ${openFiles} 2>/dev/null || echo "TurnPanel: couldn't limit open files here" >&2`);
  const run = nice !== undefined && nice > 0 ? `exec nice -n ${nice} "$@"` : `exec "$@"`;
  return ["/bin/sh", "-c", [...steps, run].join("; "), "service", ...argv];
}

/**
 * A dependency loop among the services once `name` depends on `dependsOn`, as the names around it, or undefined.
 * `others` are every other service's dependencies by name.
 */
export function dependencyLoop(
  name: string,
  dependsOn: readonly string[],
  others: ReadonlyMap<string, readonly string[]>,
): string[] | undefined {
  const graph = new Map(others);
  graph.set(name, dependsOn);
  const path: string[] = [];
  const seen = new Set<string>();
  const visit = (node: string): string[] | undefined => {
    if (path.includes(node)) return [...path.slice(path.indexOf(node)), node];
    if (seen.has(node)) return undefined;
    seen.add(node);
    path.push(node);
    for (const next of graph.get(node) ?? []) {
      const loop = visit(next);
      if (loop) return loop;
    }
    path.pop();
    return undefined;
  };
  return visit(name);
}

/** The pause before restart number `attempt` (1 for the first): doubling from the backoff, up to its maximum. */
export function backoffMs(def: ServiceDefinition, attempt: number): number {
  const { backoffSeconds, maxBackoffSeconds } = def.restart;
  return (
    Math.min(backoffSeconds * 2 ** Math.max(0, attempt - 1), Math.max(backoffSeconds, maxBackoffSeconds)) *
    1000
  );
}
