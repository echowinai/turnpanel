import { createHash } from "node:crypto";
import { automationTools } from "@turnpanel/api";
import { parse, stringify } from "smol-toml";
import { describeSchedule, isTimeZone, parseCron, parseInterval, type Schedule } from "./schedule.js";

type AutomationDefinition = automationTools.AutomationDefinition;
const automationDefinition = automationTools.automationDefinition;

export type { AutomationDefinition };

export type TriggerKind = "schedule" | "every" | "webhook" | "event" | "manual";

export interface ParsedDefinition {
  definition: AutomationDefinition;
  /** Hash of the file's text: changes whenever the file does. */
  hash: string;
  /**
   * Hash of what a member consents to: when it runs, what it does, and as whom. Names, descriptions,
   * notification choices, timeouts and the enabled flag aren't part of it, so editing them doesn't
   * cost anyone their consent (automations.md §4).
   */
  consentHash: string;
  schedule: Schedule | undefined;
  triggerKind: TriggerKind;
  triggerSummary: string;
}

export type ParseResult = { ok: true; value: ParsedDefinition } | { ok: false; error: string; hash: string };

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Stable JSON: object keys sorted, so the same meaning always hashes the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function consentHashOf(def: AutomationDefinition, defaultZone: string): string {
  return hashText(
    canonical({ trigger: meaningOf(def.trigger, defaultZone), action: def.action, as: def.run.as }),
  );
}

/**
 * A trigger as what it means, not how it is written, so an edit that only spells it differently (a default written
 * out, a header name in other case, the editor rewriting the file) doesn't cost anyone their consent.
 */
function meaningOf(t: AutomationDefinition["trigger"], defaultZone: string): Record<string, unknown> {
  const trigger: Record<string, unknown> = t ? { ...t } : {};
  // A schedule without a zone runs in the workspace's, so changing that default changes the meaning.
  if (t?.schedule && !t.timezone) trigger.timezone = defaultZone;
  if (t?.verify) {
    const v = t.verify;
    trigger.verify = {
      kind: v.kind,
      header: v.header.toLowerCase(),
      prefix: (v.prefix ?? "").trim().toLowerCase(),
      ...(v.kind === "hmac" ? { algorithm: v.algorithm ?? "sha256", encoding: v.encoding ?? "hex" } : {}),
    };
  }
  if (t?.group_by !== undefined) trigger.group_by = groupPaths(t.group_by).join(",");
  if (t?.dedupe_header !== undefined) trigger.dedupe_header = t.dedupe_header.toLowerCase();
  if (!t?.dedupe_body) delete trigger.dedupe_body;
  return trigger;
}

function zodMessage(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  const issue = error.issues[0];
  if (!issue) return "The definition isn't valid.";
  const where = issue.path.length ? `${issue.path.map(String).join(".")}: ` : "";
  return `${where}${issue.message}`;
}

/** Reads one definition file. Never throws: an invalid file is shown with its error and doesn't run. */
export function parseDefinition(text: string, defaultZone: string): ParseResult {
  const hash = hashText(text);
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    return {
      ok: false,
      hash,
      error: `The file isn't valid TOML: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const parsed = automationDefinition.safeParse(raw);
  if (!parsed.success) return { ok: false, hash, error: zodMessage(parsed.error) };
  return checked(parsed.data, hash, defaultZone);
}

/** The checks that need more than a schema: cron syntax, time zones, the one-trigger rule. */
export function checked(def: AutomationDefinition, hash: string, defaultZone: string): ParseResult {
  const t = def.trigger;
  const kinds = t
    ? [
        t.schedule ? "schedule" : null,
        t.every ? "every" : null,
        t.webhook ? "webhook" : null,
        t.on ? "event" : null,
      ].filter((k): k is TriggerKind => k !== null)
    : [];
  if (kinds.length > 1) {
    return {
      ok: false,
      hash,
      error: `trigger: an automation has one trigger kind, but this has ${kinds.join(" and ")}. Write several automations instead.`,
    };
  }
  const triggerKind: TriggerKind = kinds[0] ?? "manual";
  if (t?.timezone && !t.schedule) {
    return { ok: false, hash, error: "trigger.timezone only goes with a cron schedule." };
  }
  if (t && (t.path !== undefined || t.app !== undefined) && triggerKind !== "event") {
    return { ok: false, hash, error: "trigger.path and trigger.app only go with trigger.on." };
  }
  if (
    t &&
    (t.verify !== undefined ||
      t.group_by !== undefined ||
      t.dedupe_header !== undefined ||
      t.dedupe_body !== undefined) &&
    triggerKind !== "webhook"
  ) {
    return {
      ok: false,
      hash,
      error: "trigger.verify, group_by, dedupe_header and dedupe_body only go with trigger.webhook.",
    };
  }
  if (t?.group_by !== undefined) {
    if (def.action.type !== "job") {
      return {
        ok: false,
        hash,
        error: "trigger.group_by sends calls to one job, so it needs a job action, not a program.",
      };
    }
    if (def.action.job_id || def.action.temporary) {
      return {
        ok: false,
        hash,
        error:
          "trigger.group_by picks the job for each call itself, so it can't be combined with action.job_id or action.temporary.",
      };
    }
  }
  let schedule: Schedule | undefined;
  try {
    if (t?.schedule) {
      const zone = t.timezone ?? defaultZone;
      if (!isTimeZone(zone))
        throw new Error(`trigger.timezone: "${zone}" isn't an IANA time zone, like Europe/Dublin.`);
      schedule = { kind: "cron", spec: parseCron(t.schedule), zone };
    } else if (t?.every) {
      schedule = { kind: "every", ms: parseInterval(t.every) };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, hash, error: message.startsWith("trigger.") ? message : `trigger: ${message}` };
  }
  if (def.run.on_approval === "reject_after" && def.run.reject_after_minutes === undefined) {
    return {
      ok: false,
      hash,
      error: 'run.reject_after_minutes: say how long to wait when on_approval is "reject_after".',
    };
  }
  if (def.run.retries > 0 && def.action.type !== "program") {
    return { ok: false, hash, error: "run.retries only applies to program runs; job runs aren't retried." };
  }
  if (def.run.as !== "space" && !/^[A-Za-z0-9_-]{1,60}$/.test(def.run.as)) {
    return { ok: false, hash, error: 'run.as: use "space" or a member\'s short id.' };
  }
  return {
    ok: true,
    value: {
      definition: def,
      hash,
      consentHash: consentHashOf(def, defaultZone),
      schedule,
      triggerKind,
      triggerSummary: summarizeTrigger(def, schedule, triggerKind),
    },
  };
}

function summarizeTrigger(
  def: AutomationDefinition,
  schedule: Schedule | undefined,
  kind: TriggerKind,
): string {
  if (schedule) return describeSchedule(schedule);
  if (kind === "webhook") {
    const group = groupPaths(def.trigger?.group_by)[0];
    return group ? `When its webhook is called, one job per ${group}` : "When its webhook is called";
  }
  if (kind === "event") return `When ${(def.trigger?.on ?? []).join(" or ")} happens`;
  return "Manual only";
}

/** The TOML a file holds for a definition. Comments in an earlier version of the file are not kept. */
export function serializeDefinition(def: AutomationDefinition): string {
  // smol-toml rejects undefined values, and a file reads better without the defaults filled in noisily.
  const clean = JSON.parse(JSON.stringify(def)) as Record<string, unknown>;
  return `${stringify(clean)}\n`;
}

/** Sets the top-level `enabled` line without disturbing the rest of the file, comments included. */
export function setEnabledInText(text: string, enabled: boolean): string {
  const lines = text.split("\n");
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const head = firstTable === -1 ? lines.length : firstTable;
  const at = lines.slice(0, head).findIndex((l) => /^\s*enabled\s*=/.test(l));
  if (at >= 0) {
    lines[at] = `enabled = ${enabled}`;
    return lines.join("\n");
  }
  const version = lines.slice(0, head).findIndex((l) => /^\s*version\s*=/.test(l));
  lines.splice(version >= 0 ? version + 1 : 0, 0, `enabled = ${enabled}`);
  return lines.join("\n");
}

/** `trigger.group_by` as its paths, in order, without repeats. */
export function groupPaths(groupBy: string | undefined): string[] {
  if (!groupBy) return [];
  return [
    ...new Set(
      groupBy
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean),
    ),
  ];
}

/** Longest group key kept as it is; a longer one is kept as its hash, so different long values never meet. */
const GROUP_KEY_MAX = 200;

/**
 * The value a webhook call is grouped by: the first path in `group_by` that holds a non-empty string or a number in
 * the body, read as JSON (whatever its Content-Type says) or as form fields. The paths name the same thing in
 * different calls (a reply's `conversation.id`, a new conversation's `id`), so the value alone is the key, and a
 * number counts the same as its digits in a string. Undefined when none holds one, or the body is neither: the call
 * then starts a job of its own.
 */
export function groupKeyOf(
  body: Uint8Array,
  contentType: string,
  groupBy: string | undefined,
): string | undefined {
  const paths = groupPaths(groupBy);
  if (paths.length === 0) return undefined;
  const parsed = parseBody(new TextDecoder().decode(body), contentType);
  if (parsed === undefined) return undefined;
  for (const path of paths) {
    let value: unknown = parsed;
    for (const step of path.split(".")) {
      value =
        value !== null && typeof value === "object" && Object.hasOwn(value, step)
          ? (value as Record<string, unknown>)[step]
          : undefined;
    }
    const key = typeof value === "string" ? value.trim() : "";
    if (key) return key.length <= GROUP_KEY_MAX ? key : `sha256:${hashText(key)}`;
  }
  return undefined;
}

/**
 * A body as data for `group_by`: form fields for a form, else JSON with every number kept as written (so ids past
 * 2^53 aren't rounded into each other), or undefined.
 */
function parseBody(text: string, contentType: string): unknown {
  if (/^application\/x-www-form-urlencoded$/i.test(contentType)) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try {
    return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
      typeof value === "number"
        ? context?.source !== undefined && /^-?\d+$/.test(context.source)
          ? context.source
          : String(value)
        : value,
    );
  } catch {
    return undefined;
  }
}
