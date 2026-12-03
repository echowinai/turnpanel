import { automationTools, type ModelOptions } from "@turnpanel/api";

type Definition = automationTools.AutomationDefinition;
const { WEBHOOK_GROUP_BY_PATTERN } = automationTools;

/**
 * The editor's working copy of an automation (automations.md §2, §3). The file's own shape is nested and
 * strict; the form wants flat fields, so these functions turn one into the other and back. A definition is
 * read into a draft and written back over the original, so fields the form doesn't show (permission mode,
 * who it runs as, retries) survive an edit untouched.
 */

export type TriggerKind = "manual" | "schedule" | "webhook" | "event";
export type Timing = "daily" | "weekly" | "every" | "cron";
export type EveryUnit = "m" | "h" | "d";
export type ActionKind = "job" | "program";

export const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] as const;
export const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export interface Draft {
  name: string;
  description: string;
  trigger: TriggerKind;
  timing: Timing;
  /** 24-hour "HH:MM", for daily and weekly. */
  time: string;
  timezone: string;
  /** 0 is Sunday. */
  days: number[];
  everyAmount: number;
  everyUnit: EveryUnit;
  cron: string;
  /** Space events, by the names the file uses (`job.finished`, `file.created`). */
  events: string[];
  /** The name after `app.event:`, or "" when the trigger doesn't listen for an app's event. */
  appEvent: string;
  eventPath: string;
  eventApp: string;
  /** Webhook: body paths whose value sends calls to one job (`group_by`), or "" for a job per call. */
  groupBy: string;
  /** Webhook: check calls the sender's own way (`[trigger.verify]`) instead of TurnPanel's. */
  verify: boolean;
  verifyKind: "hmac" | "token";
  verifyHeader: string;
  verifyPrefix: string;
  verifyAlgorithm: "sha1" | "sha256" | "sha512";
  verifyEncoding: "hex" | "base64";
  /** Webhook: a header naming each delivery (`dedupe_header`), or "". */
  dedupeHeader: string;
  /** Webhook: a call repeating a recent body doesn't run again (`dedupe_body`). */
  dedupeBody: boolean;
  action: ActionKind;
  harness: string;
  model: string | null;
  /** What the harness's own model offers (effort and the like); empty for pi. */
  modelOptions: ModelOptions;
  /** "new" starts a job each run, "temporary" one that archives itself when it settles; "existing" continues `jobId`. */
  target: "new" | "temporary" | "existing";
  jobId: string;
  instruction: string;
  program: string;
  args: string;
  missed: "run_once" | "skip";
  overlap: "skip" | "queue" | "parallel";
  timeoutMinutes: number;
  notifyOn: string[];
}

export const localZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

export function emptyDraft(): Draft {
  return {
    name: "",
    description: "",
    trigger: "schedule",
    timing: "daily",
    time: "09:00",
    timezone: localZone(),
    days: [1],
    everyAmount: 1,
    everyUnit: "h",
    cron: "0 9 * * *",
    events: ["job.finished"],
    appEvent: "",
    eventPath: "",
    eventApp: "",
    groupBy: "",
    verify: false,
    verifyKind: "hmac",
    verifyHeader: "",
    verifyPrefix: "",
    verifyAlgorithm: "sha256",
    verifyEncoding: "hex",
    dedupeHeader: "",
    dedupeBody: false,
    action: "job",
    harness: "",
    model: null,
    modelOptions: {},
    target: "new",
    jobId: "",
    instruction: "",
    program: "",
    args: "",
    missed: "run_once",
    overlap: "skip",
    timeoutMinutes: 60,
    notifyOn: [],
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `0 8 * * MON,WED` as a clock time and the days; null when the cron is something the simple form can't show. */
export function readCron(cron: string): { timing: "daily" | "weekly"; time: string; days: number[] } | null {
  const m = /^\s*(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\S+)\s*$/.exec(cron);
  if (!m) return null;
  const minute = Number(m[1]);
  const hour = Number(m[2]);
  if (minute > 59 || hour > 23) return null;
  const time = `${pad(hour)}:${pad(minute)}`;
  if (m[3] === "*") return { timing: "daily", time, days: [] };
  const days: number[] = [];
  for (const part of (m[3] ?? "").split(",")) {
    const named = DAYS.indexOf(part.toUpperCase() as (typeof DAYS)[number]);
    const n = named >= 0 ? named : /^[0-7]$/.test(part) ? Number(part) % 7 : -1;
    if (n < 0) return null;
    if (!days.includes(n)) days.push(n);
  }
  return days.length ? { timing: "weekly", time, days: days.sort() } : null;
}

export function cronFor(d: Pick<Draft, "timing" | "time" | "days" | "cron">): string {
  if (d.timing === "cron") return d.cron.trim();
  const [h = "9", mi = "0"] = d.time.split(":");
  const base = `${Number(mi)} ${Number(h)} * * `;
  if (d.timing === "daily") return `${base}*`;
  const names = [...new Set(d.days)].sort().map((n) => DAYS[n]);
  return `${base}${names.join(",")}`;
}

export function everyFor(d: Pick<Draft, "everyAmount" | "everyUnit">): string {
  return `${Math.max(1, Math.floor(d.everyAmount))}${d.everyUnit}`;
}

const joinArgs = (args: string[]) =>
  args.map((a) => (/[\s"']/.test(a) ? `"${a.replaceAll('"', "'")}"` : a)).join(" ");

export function draftOf(def: Definition | automationTools.AutomationDraft): Draft {
  const d = emptyDraft();
  d.name = def.name;
  d.description = def.description ?? "";
  d.missed = def.run.missed;
  d.overlap = def.run.overlap;
  d.timeoutMinutes = def.run.timeout_minutes;
  d.notifyOn = [...def.notify.on];
  const t = def.trigger;
  if (t?.schedule) {
    d.trigger = "schedule";
    d.timezone = t.timezone ?? d.timezone;
    d.cron = t.schedule;
    const simple = readCron(t.schedule);
    if (simple) {
      d.timing = simple.timing;
      d.time = simple.time;
      if (simple.timing === "weekly") d.days = simple.days;
    } else d.timing = "cron";
  } else if (t?.every) {
    d.trigger = "schedule";
    d.timing = "every";
    const m = /^(\d+)([mhd])$/.exec(t.every);
    if (m) {
      d.everyAmount = Number(m[1]);
      d.everyUnit = m[2] as EveryUnit;
    }
  } else if (t?.webhook) {
    d.trigger = "webhook";
    d.groupBy = t.group_by ?? "";
    d.dedupeHeader = t.dedupe_header ?? "";
    d.dedupeBody = t.dedupe_body ?? false;
    if (t.verify) {
      d.verify = true;
      d.verifyKind = t.verify.kind;
      d.verifyHeader = t.verify.header;
      d.verifyPrefix = t.verify.prefix ?? "";
      d.verifyAlgorithm = t.verify.algorithm ?? "sha256";
      d.verifyEncoding = t.verify.encoding ?? "hex";
    }
  } else if (t?.on) {
    d.trigger = "event";
    d.events = t.on.filter((e) => !e.startsWith("app.event:"));
    d.appEvent = t.on.find((e) => e.startsWith("app.event:"))?.slice("app.event:".length) ?? "";
    d.eventPath = t.path ?? "";
    d.eventApp = t.app ?? "";
  } else d.trigger = "manual";
  const a = def.action;
  d.action = a.type;
  if (a.type === "job") {
    d.harness = a.harness ?? "";
    d.model = a.model ?? null;
    d.modelOptions = a.model_options ?? {};
    d.instruction = a.instruction;
    d.jobId = a.job_id ?? "";
    d.target = a.job_id ? "existing" : a.temporary ? "temporary" : "new";
  } else {
    d.program = a.program;
    d.args = joinArgs(a.args);
  }
  return d;
}

/** The problem with a draft in words, or null when it can be saved. */
export function problemWith(d: Draft): string | null {
  if (!d.name.trim()) return "Give it a name.";
  if (d.trigger === "schedule") {
    if (d.timing === "weekly" && d.days.length === 0) return "Choose at least one weekday.";
    if (d.timing === "cron" && d.cron.trim().split(/\s+/).length !== 5)
      return "A cron schedule has five fields, like 0 8 * * MON.";
    if (d.timing !== "every" && !d.timezone.trim()) return "Name a time zone, like Europe/Dublin.";
    if (d.timing === "every" && !(d.everyAmount >= 1)) return "Say how often, at least every minute.";
  }
  if (d.trigger === "webhook") {
    if (d.verify && !HEADER.test(d.verifyHeader.trim()))
      return "Name the header the sender checks with, like X-Signature.";
    if (d.dedupeHeader.trim() && !HEADER.test(d.dedupeHeader.trim()))
      return "Name the header that holds each delivery's id, like X-Delivery-Id.";
    if (groupsCalls(d) && !WEBHOOK_GROUP_BY_PATTERN.test(d.groupBy))
      return "Group calls by paths into the body, comma separated, like conversation.id, id.";
  }
  if (d.trigger === "event" && d.events.length === 0 && !d.appEvent.trim())
    return "Choose at least one event to listen for.";
  if (d.action === "job") {
    if (!d.instruction.trim()) return "Say what the job should do.";
    if (d.target === "existing" && !d.jobId) return "Choose the job every run should continue.";
  } else if (!d.program.trim()) return "Name the program in /space/bin to run.";
  return null;
}

const HEADER = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Whether the draft groups webhook calls into one job. Only a job action that starts a new job can, and only then
 * does the form show the field: switching away keeps the text for switching back, but doesn't write it.
 */
function groupsCalls(d: Draft): boolean {
  return d.trigger === "webhook" && d.action === "job" && d.target === "new" && d.groupBy.trim() !== "";
}

/** `--since 7d "two words"` as the program's argument list. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

type Trigger = NonNullable<Definition["trigger"]>;

export function triggerOf(d: Draft): Trigger | undefined {
  if (d.trigger === "schedule") {
    return d.timing === "every"
      ? { every: everyFor(d) }
      : { schedule: cronFor(d), timezone: d.timezone.trim() };
  }
  if (d.trigger === "webhook") {
    const prefix = d.verifyPrefix;
    return {
      webhook: true,
      ...(d.verify
        ? {
            verify:
              d.verifyKind === "token"
                ? { kind: "token" as const, header: d.verifyHeader.trim(), ...(prefix ? { prefix } : {}) }
                : {
                    kind: "hmac" as const,
                    header: d.verifyHeader.trim(),
                    algorithm: d.verifyAlgorithm,
                    encoding: d.verifyEncoding,
                    ...(prefix ? { prefix } : {}),
                  },
          }
        : {}),
      ...(groupsCalls(d) ? { group_by: d.groupBy.trim() } : {}),
      ...(d.dedupeHeader.trim() ? { dedupe_header: d.dedupeHeader.trim() } : {}),
      ...(d.dedupeBody ? { dedupe_body: true } : {}),
    };
  }
  if (d.trigger === "event") {
    const on = [...d.events, ...(d.appEvent.trim() ? [`app.event:${d.appEvent.trim()}`] : [])];
    return {
      on,
      ...(d.eventPath.trim() && d.events.includes("file.created") ? { path: d.eventPath.trim() } : {}),
      ...(d.eventApp.trim() && d.appEvent.trim() ? { app: d.eventApp.trim() } : {}),
    };
  }
  return undefined;
}

/** The action as the file holds it, keeping what the form doesn't show from `base`. */
export function actionOf(d: Draft, base?: Definition["action"]): Definition["action"] {
  if (d.action === "program") {
    return { type: "program", program: d.program.trim(), args: splitArgs(d.args) };
  }
  const kept = base?.type === "job" ? base : undefined;
  const fresh = d.target !== "existing";
  return {
    type: "job",
    ...(fresh && d.harness ? { harness: d.harness } : {}),
    // "default" is a harness's own word for "choose for me", the same as no model.
    ...(fresh && d.model && d.model !== "default" ? { model: d.model } : {}),
    ...(fresh && Object.keys(d.modelOptions).length > 0 ? { model_options: d.modelOptions } : {}),
    ...(kept?.permission_mode && fresh ? { permission_mode: kept.permission_mode } : {}),
    ...(kept?.workdir && fresh ? { workdir: kept.workdir } : {}),
    ...(d.target === "existing" && d.jobId ? { job_id: d.jobId } : {}),
    ...(d.target === "temporary" ? { temporary: true } : {}),
    instruction: d.instruction.trim(),
  };
}

/**
 * A whole new definition for `automations.create`. It leaves out who it runs as, so the server runs it as the
 * person creating it (automations.md section 4).
 */
export function definitionOf(d: Draft): automationTools.AutomationDraft {
  const trigger = triggerOf(d);
  return {
    version: 1,
    name: d.name.trim(),
    ...(d.description.trim() ? { description: d.description.trim() } : {}),
    enabled: true,
    ...(trigger ? { trigger } : {}),
    action: actionOf(d),
    run: {
      overlap: d.overlap,
      missed: d.missed,
      timeout_minutes: d.timeoutMinutes,
      on_approval: "wait",
      retries: 0,
    },
    notify: { on: d.notifyOn as Definition["notify"]["on"], to: ["admins"] },
  };
}

/** The `changes` for `automations.update`: trigger and action replace, run and notify merge key by key. */
export function changesOf(d: Draft, base: Definition): Record<string, unknown> {
  const trigger = triggerOf(d);
  return {
    name: d.name.trim(),
    description: d.description.trim() || null,
    trigger: trigger ?? null,
    action: actionOf(d, base.action),
    run: { overlap: d.overlap, missed: d.missed, timeout_minutes: d.timeoutMinutes },
    notify: { on: d.notifyOn },
  };
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "Every Monday and Wednesday at 8:00" for a draft's schedule, as the form shows it under the fields. */
export function describeTiming(d: Draft): string {
  if (d.trigger !== "schedule") return "";
  if (d.timing === "every") {
    const unit = { m: "minute", h: "hour", d: "day" }[d.everyUnit];
    return d.everyAmount === 1 ? `Every ${unit}` : `Every ${d.everyAmount} ${unit}s`;
  }
  if (d.timing === "cron") return `Cron ${d.cron.trim()}, ${d.timezone}`;
  const [h = "0", m = "0"] = d.time.split(":");
  const at = `${Number(h)}:${pad(Number(m))}`;
  if (d.timing === "daily") return `Every day at ${at}, ${d.timezone}`;
  const names = [...d.days].sort().map((n) => WEEKDAYS[n] ?? "");
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
  return `Every ${list} at ${at}, ${d.timezone}`;
}
