import type { automationTools } from "@turnpanel/api";
import type { V1Schedule } from "./v1-read.js";

type Definition = automationTools.AutomationDefinition;

/**
 * A v1 schedule as a v2 automation definition (docs/specs/automations.md section 2). Where v2 has
 * no equivalent trigger, the automation is written switched off with no trigger, so nothing runs
 * by surprise, and the reason is returned for the report.
 */

export interface MappedSchedule {
  definition: Definition;
  /** What changed in meaning, in a sentence, or null when it carried over exactly. */
  note: string | null;
  /** True when the automation was written disabled because its trigger can't be expressed. */
  needsReview: boolean;
}

export function slugFor(name: string, fallback: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return /^[a-z0-9]/.test(s) ? s : fallback;
}

function intervalText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** The `bin` program name a script id becomes: file names in `bin` are plain. */
export function programNameFor(scriptId: string): string {
  const s = scriptId.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9_]+/, "");
  return (s || "script").slice(0, 100);
}

export function mapSchedule(s: V1Schedule, o: { runAs: string; model: string | undefined }): MappedSchedule {
  const action: Definition["action"] =
    s.kind === "script" && s.scriptId
      ? { type: "program", program: programNameFor(s.scriptId), args: s.scriptArgs }
      : {
          type: "job",
          harness: "pi",
          ...(o.model ? { model: o.model } : {}),
          instruction: s.message.trim() || s.name,
        };
  const base = {
    version: 1 as const,
    name: s.name.slice(0, 120),
    enabled: s.status === "active",
    action,
    run: {
      as: o.runAs,
      overlap: "skip" as const,
      missed: "run_once" as const,
      timeout_minutes: 60,
      on_approval: "wait" as const,
      retries: 0,
    },
    notify: { on: ["failure" as const], to: ["admins"] },
  };
  const manual = (note: string): MappedSchedule => ({
    definition: { ...base, enabled: false } as Definition,
    note,
    needsReview: true,
  });

  if (s.triggerKind === "webhook") {
    return {
      definition: { ...base, trigger: { webhook: true } } as Definition,
      note: "Its webhook address and secret are new; update whatever calls it.",
      needsReview: false,
    };
  }
  if (s.triggerKind !== "time") {
    return manual(
      `It started on "${s.triggerKind}", which v2 automations don't offer; it is switched off with no trigger. Add a schedule, a webhook or a space event if you still want it.`,
    );
  }
  if (s.recurrence && s.recurrence.repeat !== "none") {
    const [h, m] = s.recurrence.time.split(":");
    const days =
      s.recurrence.repeat === "weekly" && s.recurrence.daysOfWeek.length
        ? s.recurrence.daysOfWeek.join(",")
        : "*";
    return {
      definition: {
        ...base,
        trigger: { schedule: `${Number(m)} ${Number(h)} * * ${days}`, timezone: s.recurrence.timezone },
      } as Definition,
      note: null,
      needsReview: false,
    };
  }
  if (s.intervalMs && s.intervalMs >= 60_000) {
    return {
      definition: { ...base, trigger: { every: intervalText(s.intervalMs) } } as Definition,
      note: null,
      needsReview: false,
    };
  }
  return manual(
    "It was a single run at one time, which v2 automations don't have; it is switched off with no trigger. Run it by hand or give it a schedule.",
  );
}
