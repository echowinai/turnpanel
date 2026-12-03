import type { automationTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import {
  changesOf,
  definitionOf,
  describeTiming,
  draftOf,
  emptyDraft,
  problemWith,
  readCron,
  splitArgs,
} from "./draft";

type Def = automationTools.AutomationDefinition;

const base = (over: Partial<Def> = {}): Def => ({
  version: 1,
  name: "Weekly report",
  enabled: true,
  trigger: { schedule: "0 8 * * MON,WED", timezone: "Europe/Dublin" },
  action: {
    type: "job",
    harness: "pi",
    permission_mode: "default",
    workdir: "/work/reports",
    instruction: "Build it.",
  },
  run: {
    as: "sam",
    overlap: "skip",
    missed: "run_once",
    timeout_minutes: 60,
    on_approval: "wait",
    retries: 0,
  },
  notify: { on: ["failure"], to: ["admins"] },
  ...over,
});

describe("automation drafts", () => {
  it("reads a simple cron back as a clock time and weekdays, and anything else as cron", () => {
    expect(readCron("30 7 * * *")).toEqual({ timing: "daily", time: "07:30", days: [] });
    expect(readCron("0 8 * * MON,WED")).toEqual({ timing: "weekly", time: "08:00", days: [1, 3] });
    expect(readCron("*/5 * * * *")).toBeNull();
    const d = draftOf(base({ trigger: { schedule: "*/5 * * * *" } }));
    expect(d.timing).toBe("cron");
  });

  it("round-trips a schedule and keeps what the form does not show", () => {
    const def = base();
    const d = draftOf(def);
    expect(d).toMatchObject({
      trigger: "schedule",
      timing: "weekly",
      time: "08:00",
      days: [1, 3],
      timezone: "Europe/Dublin",
    });
    expect(describeTiming(d)).toBe("Every Monday and Wednesday at 8:00, Europe/Dublin");
    d.time = "09:15";
    const changes = changesOf(d, def);
    expect(changes.trigger).toEqual({ schedule: "15 9 * * MON,WED", timezone: "Europe/Dublin" });
    expect(changes.action).toMatchObject({
      permission_mode: "default",
      workdir: "/work/reports",
      harness: "pi",
    });
    expect(changes.run).toEqual({ overlap: "skip", missed: "run_once", timeout_minutes: 60 });
  });

  it("writes an interval, a webhook, an event and a manual trigger", () => {
    const d = emptyDraft();
    d.name = "x";
    d.instruction = "go";
    d.trigger = "schedule";
    d.timing = "every";
    d.everyAmount = 15;
    d.everyUnit = "m";
    expect(definitionOf(d).trigger).toEqual({ every: "15m" });
    d.trigger = "webhook";
    expect(definitionOf(d).trigger).toEqual({ webhook: true });
    d.trigger = "event";
    d.events = ["file.created"];
    d.appEvent = "invoice.paid";
    d.eventPath = "inbox";
    expect(definitionOf(d).trigger).toEqual({
      on: ["file.created", "app.event:invoice.paid"],
      path: "inbox",
    });
    d.trigger = "manual";
    expect(definitionOf(d).trigger).toBeUndefined();
    expect(changesOf(d, base()).trigger).toBeNull();
  });

  it("continues one job when asked, and says what is missing", () => {
    const d = emptyDraft();
    d.name = "x";
    d.instruction = "go";
    d.target = "existing";
    expect(problemWith(d)).toBe("Choose the job every run should continue.");
    d.jobId = "job_1";
    expect(problemWith(d)).toBeNull();
    expect(definitionOf(d).action).toEqual({ type: "job", job_id: "job_1", instruction: "go" });
    expect(draftOf(definitionOf(d))).toMatchObject({ target: "existing", jobId: "job_1" });
  });

  it("writes a temporary new job each run, and reads it back", () => {
    const d = emptyDraft();
    d.name = "x";
    d.instruction = "go";
    d.target = "temporary";
    expect(problemWith(d)).toBeNull();
    expect(definitionOf(d).action).toEqual({ type: "job", temporary: true, instruction: "go" });
    expect(draftOf(definitionOf(d))).toMatchObject({ target: "temporary" });
  });

  it("keeps a webhook's sender check and grouping through an edit, and says what is wrong with them", () => {
    const def = base({
      trigger: {
        webhook: true,
        group_by: "conversation.id, id",
        verify: { kind: "hmac", header: "X-Desk-Signature", algorithm: "sha1", encoding: "base64" },
      },
      action: { type: "job", instruction: "Draft a reply." },
    });
    const d = draftOf(def);
    expect(d).toMatchObject({
      trigger: "webhook",
      groupBy: "conversation.id, id",
      verify: true,
      verifyHeader: "X-Desk-Signature",
      verifyAlgorithm: "sha1",
      verifyEncoding: "base64",
    });
    expect(changesOf({ ...d, name: "Desk" }, def).trigger).toEqual(def.trigger);
    expect(definitionOf({ ...d, verify: false, groupBy: "" }).trigger).toEqual({ webhook: true });
    expect(definitionOf({ ...d, verifyKind: "token", verifyPrefix: "Bearer " }).trigger?.verify).toEqual({
      kind: "token",
      header: "X-Desk-Signature",
      prefix: "Bearer ",
    });

    expect(problemWith({ ...d, verifyHeader: "" })).toMatch(/header/);
    expect(problemWith({ ...d, groupBy: "conversation id" })).toMatch(/paths/);
    expect(problemWith({ ...d, dedupeHeader: "X Delivery" })).toMatch(/delivery's id/);
    expect(problemWith(d)).toBeNull();
  });

  it("drops grouping, without blocking the save, for an action that doesn't start a new job, and keeps it for switching back", () => {
    const def = base({
      trigger: { webhook: true, group_by: "id" },
      action: { type: "job", instruction: "Draft a reply." },
    });
    const d = draftOf(def);
    for (const changed of [
      { ...d, target: "temporary" as const },
      { ...d, target: "existing" as const, jobId: "job_1" },
      { ...d, action: "program" as const, program: "sync" },
    ]) {
      expect(problemWith(changed)).toBeNull();
      expect(definitionOf(changed).trigger).toEqual({ webhook: true });
    }
    const back = { ...d, target: "temporary" as const };
    expect(definitionOf({ ...back, target: "new" }).trigger).toEqual({ webhook: true, group_by: "id" });
  });

  it("reads and writes a webhook's repeat rules", () => {
    const def = base({
      trigger: { webhook: true, dedupe_header: "X-Delivery", dedupe_body: true },
      action: { type: "job", instruction: "Hi." },
    });
    const d = draftOf(def);
    expect(d).toMatchObject({ dedupeHeader: "X-Delivery", dedupeBody: true });
    expect(changesOf({ ...d, name: "Renamed" }, def).trigger).toEqual(def.trigger);
    expect(definitionOf({ ...d, dedupeHeader: " ", dedupeBody: false }).trigger).toEqual({ webhook: true });
  });

  it("splits program arguments with quotes", () => {
    expect(splitArgs('--since 7d "two words"')).toEqual(["--since", "7d", "two words"]);
  });

  it("keeps a harness model and its options in the job action, and drops them for a new harness", () => {
    const d = draftOf(base({ action: { type: "job", harness: "claude-code", instruction: "Go." } }));
    d.model = "opus";
    d.modelOptions = { effort: "high" };
    expect(definitionOf(d).action).toMatchObject({ model: "opus", model_options: { effort: "high" } });
    expect(draftOf(definitionOf(d))).toMatchObject({ model: "opus", modelOptions: { effort: "high" } });
    d.model = "default";
    d.modelOptions = {};
    expect(definitionOf(d).action).not.toHaveProperty("model");
    expect(definitionOf(d).action).not.toHaveProperty("model_options");
  });
});

it("leaves failure notifications off in a new draft", () => {
  expect(emptyDraft().notifyOn).toEqual([]);
});
