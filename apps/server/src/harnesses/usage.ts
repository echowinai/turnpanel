import type { harnessTools } from "@turnpanel/api";
import type { HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { probeAcpRequest } from "./acp/models.js";
import { CODEX_APP_SERVER_ARGS, CODEX_CLIENT_INFO, CodexRpc } from "./codex/rpc.js";
import { endProcess, isObject, type Json, JsonlReader, obj, str, withTimeout } from "./streams.js";
import type { ProcessLauncher } from "./types.js";

type Window = harnessTools.HarnessUsageWindow;
const percent = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
const reset = (value: unknown): string | null => {
  const time = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : null;
};

/** A window's length in words: "Weekly", "Daily", "5 hours", "30 days", never "43200 min". */
export function windowName(minutes: number): string {
  if (minutes === 10_080) return "Weekly";
  if (minutes === 1_440) return "Daily";
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes % 10_080 === 0) return plural(minutes / 10_080, "week");
  if (minutes % 1_440 === 0) return plural(minutes / 1_440, "day");
  if (minutes % 60 === 0) return plural(minutes / 60, "hour");
  return `${minutes} min`;
}

/** Codex can report several independent buckets; retain their names instead of combining percentages. */
export function codexUsage(raw: Json): Window[] {
  const buckets = obj(raw, "rateLimitsByLimitId");
  const named = buckets ? Object.entries(buckets).filter(([, value]) => isObject(value)) : [];
  const entries = named.length ? named : [["codex", obj(raw, "rateLimits")]];
  const out: Window[] = [];
  for (const [id, value] of entries) {
    if (!isObject(value)) continue;
    const name = str(value, "limitName") ?? (id === "codex" ? "" : String(id));
    for (const key of ["primary", "secondary"] as const) {
      const window = obj(value, key);
      if (!window) continue;
      const minutes = window.windowDurationMins;
      const duration =
        typeof minutes === "number" && minutes > 0
          ? windowName(minutes)
          : key === "primary"
            ? "Session"
            : "Weekly";
      out.push({
        id: `${id}:${key}`,
        label: [name, duration].filter(Boolean).join(" · "),
        usedPercent: percent(window.usedPercent),
        resetsAt: reset(window.resetsAt),
      });
    }
  }
  return out;
}

const CLAUDE_WINDOWS: Record<string, string> = {
  five_hour: "5 hours",
  seven_day: "Weekly",
  seven_day_sonnet: "Sonnet weekly",
  seven_day_opus: "Opus weekly",
  seven_day_oauth_apps: "OAuth apps weekly",
  seven_day_fable: "Fable weekly",
};

/**
 * Claude Code's `seven_day_overage_included` window (the `anthropic-ratelimit-unified-7d_oi-*` headers) is the
 * weekly allowance kept for the models a plan includes beyond its usual limits, which Claude Code names "Fable limit".
 * It gets the id `/api/oauth/usage` gives Fable's `weekly_scoped` row, so both sources show the same window.
 */
const RATE_LIMIT_IDS: Record<string, string> = { seven_day_overage_included: "seven_day_fable" };

export function claudeUsage(raw: Json): Window[] {
  if (raw.rate_limits_available === false) return [];
  const limits = obj(raw, "rate_limits");
  if (!limits) return [];
  const out: Window[] = [];
  for (const [id, value] of Object.entries(limits)) {
    if (!isObject(value)) continue;
    if (!("utilization" in value) && !("resets_at" in value)) continue;
    out.push({
      id,
      label: CLAUDE_WINDOWS[id] ?? id.replaceAll("_", " "),
      usedPercent: percent(value.utilization),
      resetsAt: reset(value.resets_at),
    });
  }
  if (Array.isArray(limits.model_scoped))
    for (const [index, value] of limits.model_scoped.entries()) {
      if (!isObject(value)) continue;
      const name = str(value, "display_name");
      if (name)
        out.push({
          id: `model:${index}`,
          label: `${name} weekly`,
          usedPercent: percent(value.utilization),
          resetsAt: reset(value.resets_at),
        });
    }
  return out;
}

const OAUTH_LABELS: Record<string, string> = {
  five_hour: "5 hours",
  seven_day: "Weekly",
  seven_day_sonnet: "Sonnet weekly",
  seven_day_opus: "Opus weekly",
  seven_day_cowork: "Cowork weekly",
  seven_day_oauth_apps: "OAuth apps weekly",
  extra_usage: "Extra usage",
};
const firstNumber = (...values: unknown[]): number | null => {
  for (const v of values) if (typeof v === "number" && Number.isFinite(v)) return v;
  return null;
};

/**
 * Claude's `/api/oauth/usage` answer (undocumented, so read defensively). Limits come as top-level objects keyed by
 * id (`five_hour`, `seven_day`, `seven_day_sonnet`, `extra_usage`, ...), and newer answers also list them in a `limits`
 * array (`kind`, `percent`, `scope.model.display_name`), often repeating the same reading. Null placeholders, disabled
 * limits and unknown ids with nothing to show are left out; a reading given twice is shown once. Promotional
 * allowances in `promo_credits` are shown under the label the server gives them.
 */
export function claudeOAuthUsage(raw: unknown): Window[] {
  if (!isObject(raw)) return [];
  const candidates: [string, Json][] = [];
  for (const [key, value] of Object.entries(raw))
    if (isObject(value) && ("utilization" in value || "percent" in value || "usage" in value))
      candidates.push([key, value]);
  for (const wrapKey of ["limits", "quotas", "rate_limits"]) {
    const wrap = raw[wrapKey];
    if (Array.isArray(wrap)) {
      for (const item of wrap) {
        if (!isObject(item)) continue;
        const key = str(item, "kind") || str(item, "id") || str(item, "name");
        if (key) candidates.push([key, item]);
      }
    } else if (isObject(wrap)) {
      for (const [key, value] of Object.entries(wrap)) if (isObject(value)) candidates.push([key, value]);
    }
  }
  const out: Window[] = [];
  const ids = new Set<string>();
  const fingerprints = new Set<string>();
  for (const [key, value] of candidates) {
    const model = str(obj(obj(value, "scope"), "model"), "display_name") ?? "";
    let id = key === "spend" ? "extra_usage" : key;
    if (key === "weekly_scoped" && model) {
      const slug = model
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "");
      if (slug) id = `seven_day_${slug}`;
    }
    const used = firstNumber(value.utilization, value.percent, value.percentage, value.usage);
    if (used === null || value.is_enabled === false || value.enabled === false) continue;
    const resetsAt = reset(value.resets_at ?? value.resetsAt ?? value.reset_at);
    const dollars = firstNumber(value.limit_dollars, value.limitDollars);
    const known = id in OAUTH_LABELS || Boolean(model);
    // Codenamed placeholders for features this account doesn't have: 0% with no reset and no allowance.
    if (!known && !resetsAt && dollars === null) continue;
    if (ids.has(id)) continue;
    const fingerprint = `${resetsAt ?? ""}|${Math.round(used)}|${model}`;
    if (fingerprints.has(fingerprint)) continue;
    ids.add(id);
    fingerprints.add(fingerprint);
    const label = model
      ? `${model} weekly`
      : (OAUTH_LABELS[id] ??
        (dollars !== null ? "Credits" : id.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase())));
    out.push({ id, label, usedPercent: percent(used), resetsAt });
  }
  // Promotional allowances (`promo_credits`, e.g. Fable's `model_promo_fable` on Max plans), named by the server.
  if (Array.isArray(raw.promo_credits))
    for (const item of raw.promo_credits) {
      if (!isObject(item)) continue;
      const program = str(item, "program_id");
      const label = str(item, "label")?.trim();
      const used = firstNumber(item.utilization);
      if (!program || !label || used === null) continue;
      const id = `promo_${program}`;
      if (ids.has(id)) continue;
      ids.add(id);
      out.push({ id, label, usedPercent: percent(used), resetsAt: reset(item.resets_at) });
    }
  return out;
}

/**
 * The windows in a job's `rate_limit_event`: Claude Code sends one with each reply, read from the inference
 * response, so it reports allowances even for a setup-token, whose `get_usage` answers every window with null.
 * Its utilization is a fraction and its reset epoch seconds, unlike `get_usage`.
 */
export function claudeRateLimitUsage(info: Json): Window[] {
  const fraction = (value: unknown) =>
    typeof value === "number" && value >= 0 && value <= 1 ? percent(value * 100) : null;
  const windows = obj(info, "unifiedWindows");
  const entries: [string, unknown][] = windows
    ? Object.entries(windows)
    : [[str(info, "rateLimitType") ?? "", info]];
  const out: Window[] = [];
  for (const [key, value] of entries) {
    if (!key || key === "overage" || !isObject(value)) continue;
    const id = RATE_LIMIT_IDS[key] ?? key;
    const usedPercent = fraction(value.utilization);
    const resetsAt = reset(value.resetsAt);
    if (usedPercent === null && resetsAt === null) continue;
    out.push({ id, label: CLAUDE_WINDOWS[id] ?? id.replaceAll("_", " "), usedPercent, resetsAt });
  }
  return out;
}

/** The allowances each person's harness jobs last reported, kept in memory like `HarnessModelReports`. */
export class HarnessUsageReports {
  private readonly reports = new Map<string, { windows: Window[]; at: number }>();

  constructor(private readonly clock: () => number = Date.now) {}

  /** Keyed by Linux user, harness and launch-time sign-in generation, so old processes cannot relabel reports. */
  report(user: string, harness: string, windows: Window[], generation: string): void {
    if (windows.length === 0) return;
    const key = JSON.stringify([user, harness, generation]);
    const now = this.clock();
    // A window only some replies carry (Claude's Fable allowance comes only with Fable's replies) is kept from the
    // last report that had it until it resets, so a reply from another model doesn't hide it.
    const ids = new Set(windows.map((w) => w.id));
    const kept = (this.reports.get(key)?.windows ?? []).filter(
      (w) => !ids.has(w.id) && w.resetsAt !== null && Date.parse(w.resetsAt) > now,
    );
    this.reports.delete(key);
    this.reports.set(key, { windows: [...windows, ...kept], at: now });
    if (this.reports.size > 1000) {
      const oldest = this.reports.keys().next().value;
      if (oldest) this.reports.delete(oldest);
    }
  }

  get(user: string, harness: string, generation: string): { windows: Window[]; at: number } | undefined {
    return this.reports.get(JSON.stringify([user, harness, generation]));
  }
}

export function grokUsage(raw: Json): Window[] {
  const config = obj(raw, "config");
  if (!config) return [];
  const period = obj(config, "currentPeriod");
  const cap = obj(config, "onDemandCap")?.val;
  const used = obj(config, "onDemandUsed")?.val;
  const usedPercent =
    percent(config.creditUsagePercent) ??
    (typeof cap === "number" && cap > 0 && typeof used === "number" ? percent((100 * used) / cap) : null);
  const resetsAt = reset(period?.end ?? config.billingPeriodEnd);
  if (usedPercent === null && resetsAt === null) return [];
  const type = str(period, "type");
  return [
    {
      id: "credits",
      label:
        type === "USAGE_PERIOD_TYPE_WEEKLY"
          ? "Weekly credits"
          : type === "USAGE_PERIOD_TYPE_MONTHLY"
            ? "Monthly credits"
            : "Credits",
      usedPercent,
      resetsAt,
    },
  ];
}

export interface UsageProbe {
  entry: HarnessCatalogueEntry;
  launcher: ProcessLauncher;
  command: string;
  user: string;
  home: string;
  timeoutMs: number;
}

/** Read-only control requests: never starts a model turn and credentials stay with the existing broker. */
export async function probeHarnessUsage(opts: UsageProbe): Promise<Window[]> {
  if (opts.entry.id === "grok") return grokUsage(await probeAcpRequest(opts, "_x.ai/billing", {}));
  const codex = opts.entry.id === "codex";
  if (!codex && opts.entry.id !== "claude-code") return [];
  const proc = await opts.launcher.start({
    user: opts.user,
    argv: [
      opts.command,
      ...(codex
        ? CODEX_APP_SERVER_ARGS
        : [
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--tools",
            "",
            "--settings",
            JSON.stringify({ disableAllHooks: true, disableClaudeAiConnectors: true }),
          ]),
    ],
    cwd: opts.home,
    env: {
      HOME: opts.home,
      NO_COLOR: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      // Claude treats env tokens as inference-only without this hint and skips its profile/usage query.
      // The service still enforces the token's actual grants; this does not add permissions.
      ...(!codex ? { CLAUDE_CODE_OAUTH_SCOPES: "user:inference user:profile" } : {}),
    },
    label: `${opts.entry.id} usage`,
  });
  // Drain diagnostics without returning them: a CLI may print account information there.
  void (async () => {
    for await (const _chunk of proc.stderr) {
      /* drain */
    }
  })().catch(() => {});
  try {
    if (codex) {
      const rpc = new CodexRpc(proc, {
        notification: () => {},
        serverRequest: (id) => {
          void rpc.respondError(id, "This process only reads usage.").catch(() => {});
        },
        unreadable: () => {},
        ended: () => {},
      });
      return await withTimeout(
        (async () => {
          await rpc.request("initialize", {
            clientInfo: CODEX_CLIENT_INFO,
            capabilities: { experimentalApi: false },
          });
          await rpc.notify("initialized");
          return codexUsage(await rpc.request("account/rateLimits/read", {}));
        })(),
        opts.timeoutMs,
        "Usage request timed out.",
      );
    }
    const read = async (): Promise<Window[]> => {
      const reader = new JsonlReader();
      await proc.write(
        `${JSON.stringify({ type: "control_request", request_id: "usage-init", request: { subtype: "initialize" } })}\n`,
      );
      for await (const chunk of proc.stdout)
        for (const line of reader.push(chunk)) {
          let record: unknown;
          try {
            record = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isObject(record)) continue;
          if (record.type === "control_request") {
            await proc.write(
              `${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: record.request_id, error: "This process only reads usage." } })}\n`,
            );
            continue;
          }
          const response = record.type === "control_response" ? obj(record, "response") : undefined;
          if (!response) continue;
          if (response.subtype === "error") {
            const reason = str(response, "error");
            throw new Error(`The harness refused its usage request${reason ? `: ${reason}` : ""}.`);
          }
          if (response.request_id === "usage-init") {
            await proc.write(
              `${JSON.stringify({ type: "control_request", request_id: "usage-read", request: { subtype: "get_usage", skip_behaviors: true } })}\n`,
            );
          } else if (response.request_id === "usage-read")
            return claudeUsage(obj(response, "response") ?? {});
        }
      throw new Error("The harness ended before reporting usage.");
    };
    return await withTimeout(read(), opts.timeoutMs, "Usage request timed out.");
  } finally {
    await endProcess(proc, 2000).catch(() => {});
  }
}
