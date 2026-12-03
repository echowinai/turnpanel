import type { serviceTools } from "@turnpanel/api";
import type { DotLook } from "../design/status-dot";

type View = serviceTools.ServiceView;
type Definition = serviceTools.ServiceDefinition;

/** A service's state in a word and a dot (design.md: the word carries it, the dot backs it up). */
export const SERVICE_STATUS: Record<View["status"], { word: string; dot: DotLook }> = {
  running: { word: "Running", dot: "ok" },
  starting: { word: "Starting", dot: "running" },
  restarting: { word: "Restarting", dot: "running" },
  stopping: { word: "Stopping", dot: "running" },
  waiting: { word: "Waiting", dot: "running" },
  stopped: { word: "Stopped", dot: "off" },
  failed: { word: "Failed", dot: "failed" },
};

/** The status, with an unhealthy running service shown as such. */
export function serviceStatus(s: Pick<View, "status" | "health">): { word: string; dot: DotLook } {
  if (s.status === "running" && s.health === "unhealthy") return { word: "Unhealthy", dot: "attention" };
  return SERVICE_STATUS[s.status];
}

/** An uptime in a few characters: "42s", "3m", "5h 12m", "2d 4h". */
export function uptimeWords(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** The command as one line. */
export function commandLine(command: Definition["command"]): string {
  if (typeof command === "string") return command;
  return command.map((a) => (/^[\w./:=@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/** What the settings form edits, as text the person types. */
export interface ServiceDraft {
  name: string;
  description: string;
  command: string;
  cwd: string;
  /** One `NAME=value` per line. */
  env: string;
  startOnBoot: boolean;
  policy: serviceTools.RestartPolicy;
  maxRetries: string;
  backoffSeconds: string;
  healthType: "" | "http" | "tcp" | "command";
  healthTarget: string;
  healthInterval: string;
  port: string;
  dependsOn: string;
  memoryMiB: string;
  stopSignal: serviceTools.StopSignal;
  stopTimeout: string;
  logMaxKiB: string;
}

export function draftOfService(d: Definition): ServiceDraft {
  const h = d.healthCheck;
  return {
    name: d.name,
    description: d.description ?? "",
    command: commandLine(d.command),
    cwd: d.cwd ?? "",
    env: Object.entries(d.env)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
    startOnBoot: d.startOnBoot,
    policy: d.restart.policy,
    maxRetries: String(d.restart.maxRetries),
    backoffSeconds: String(d.restart.backoffSeconds),
    healthType: h?.type ?? "",
    healthTarget: h ? String(h.type === "http" ? h.url : h.type === "tcp" ? h.port : h.command) : "",
    healthInterval: String(h?.intervalSeconds ?? 30),
    port: d.port !== undefined ? String(d.port) : "",
    dependsOn: d.dependsOn.join(", "),
    memoryMiB: d.limits.memoryMiB !== undefined ? String(d.limits.memoryMiB) : "",
    stopSignal: d.stop.signal,
    stopTimeout: String(d.stop.timeoutSeconds),
    logMaxKiB: String(d.logs.maxKiB),
  };
}

/** JSON with object keys in order, so the same settings written in another order compare equal. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );
}

const whole = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : Number.NaN);

/** What's wrong with the draft, in words, or null when it can be saved. */
export function serviceProblem(d: ServiceDraft): string | null {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(d.name)) return "A name is lowercase letters, digits and dashes.";
  if (!d.command.trim()) return "Give it a command to run.";
  for (const line of d.env.split("\n")) {
    if (!line.trim()) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(line.trim())) return `"${line.trim()}" isn't NAME=value.`;
  }
  if (Number.isNaN(whole(d.maxRetries))) return "Retries is a whole number.";
  if (Number.isNaN(whole(d.backoffSeconds)) || whole(d.backoffSeconds) < 1)
    return "The first pause is at least a second.";
  if (d.port.trim() && (Number.isNaN(whole(d.port)) || whole(d.port) < 1 || whole(d.port) > 65535))
    return "A port is 1 to 65535.";
  if (d.healthType === "tcp" && Number.isNaN(whole(d.healthTarget))) return "A TCP check needs a port.";
  if (d.healthType === "http" && !/^https?:\/\//.test(d.healthTarget.trim()))
    return "An HTTP check needs an address like http://127.0.0.1:3000/health.";
  if (d.healthType === "command" && !d.healthTarget.trim()) return "A command check needs a command.";
  if (d.memoryMiB.trim() && (Number.isNaN(whole(d.memoryMiB)) || whole(d.memoryMiB) < 16))
    return "A memory limit is at least 16 MiB.";
  return null;
}

/**
 * The `services.update` changes that make `before` what the draft says. Keys the draft doesn't show (limits other
 * than memory, the health check's timings) are kept as they were.
 */
export function serviceChanges(before: Definition, d: ServiceDraft): Record<string, unknown> {
  const env: Record<string, string> = {};
  for (const line of d.env.split("\n")) {
    const at = line.indexOf("=");
    if (!line.trim() || at < 1) continue;
    env[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  const command = d.command.trim() === commandLine(before.command) ? before.command : d.command.trim();
  const health =
    d.healthType === ""
      ? null
      : {
          ...(before.healthCheck?.type === d.healthType ? before.healthCheck : {}),
          type: d.healthType,
          intervalSeconds: whole(d.healthInterval) || 30,
          ...(d.healthType === "http"
            ? { url: d.healthTarget.trim() }
            : d.healthType === "tcp"
              ? { port: whole(d.healthTarget) }
              : { command: d.healthTarget.trim() }),
        };
  const memoryMiB = d.memoryMiB.trim() ? whole(d.memoryMiB) : null;
  const next: Record<string, unknown> = {
    name: d.name,
    description: d.description.trim() || null,
    command,
    cwd: d.cwd.trim() || null,
    env,
    startOnBoot: d.startOnBoot,
    restart: {
      ...before.restart,
      policy: d.policy,
      maxRetries: whole(d.maxRetries),
      backoffSeconds: whole(d.backoffSeconds),
    },
    healthCheck: health,
    port: d.port.trim() ? whole(d.port) : null,
    dependsOn: d.dependsOn
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    limits: { memoryMiB },
    stop: { signal: d.stopSignal, timeoutSeconds: whole(d.stopTimeout) || before.stop.timeoutSeconds },
    logs: { ...before.logs, maxKiB: whole(d.logMaxKiB) || before.logs.maxKiB },
  };
  // Only what changed, so an edit doesn't restart a service for nothing.
  const changes: Record<string, unknown> = {};
  const current = before as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(next)) {
    const was = current[key] ?? null;
    if (key === "limits") {
      if ((before.limits.memoryMiB ?? null) !== memoryMiB) changes.limits = value;
      continue;
    }
    if (canonical(was) !== canonical(value)) changes[key] = value;
  }
  return changes;
}
