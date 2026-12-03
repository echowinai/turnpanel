import type { JobEvent, JobEventDraft } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { createRedactor } from "../secrets/redact.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { type DraftRedactor, JobEventStore, transcript } from "./event-store.js";

let db: Database;
afterEach(() => db?.close());

function setup() {
  db = Database.openMemory("space");
  db.run(
    "insert into jobs (id, title, harness, owner_id, created_by, status, created_at, updated_at) values ('job_a', 'Draft', 'pi', 'usr_sam', '{}', 'idle', 'now', 'now')",
  );
  const hub = new Hub();
  return { hub, store: new JobEventStore(db, "spc_alpha", hub) };
}

const delta = (text: string): JobEventDraft => ({
  kind: "message.delta",
  turnId: "t1",
  data: { messageId: "m1", text },
});

describe("the job event store", () => {
  it("assigns seq without gaps and resumes after a seq", () => {
    const { store } = setup();
    store.append("job_a", [delta("Hel"), delta("lo")]);
    store.append("job_a", [
      { kind: "message.assistant", turnId: "t1", data: { messageId: "m1", text: "Hello" } },
    ]);
    expect(store.read("job_a", 0, 10).events.map((e) => e.seq)).toEqual([1, 2, 3]);
    const page = store.read("job_a", 1, 1);
    expect(page.events.map((e) => e.seq)).toEqual([2]);
    expect(page.more).toBe(true);
  });

  it("publishes stored events on the job's topic", () => {
    const { store, hub } = setup();
    const got: unknown[] = [];
    hub.subscribe("job:job_a", (e) => got.push(e));
    store.append("job_a", [delta("hi")]);
    expect(got).toHaveLength(1);
    expect((got[0] as JobEvent).seq).toBe(1);
  });

  it("refuses events that don't match their kind's shape", () => {
    const { store } = setup();
    expect(() =>
      store.append("job_a", [{ kind: "message.delta", data: { text: "x" } } as unknown as JobEventDraft]),
    ).toThrow();
    expect(store.lastSeq("job_a")).toBe(0);
  });

  it("redacts before storing and records that it did", () => {
    const { store } = setup();
    const redactor = createRedactor([{ name: "OPENAI_API_KEY", value: "sk-test-7f3a9c2e1b" }]);
    const draftRedactor: DraftRedactor = {
      redact(draft) {
        const { value, redacted } = redactor.redact(draft);
        return { draft: value, redacted };
      },
    };
    store.append("job_a", [delta("the key is sk-test-7f3a9c2e1b")], draftRedactor);
    const { events } = store.read("job_a", 0, 10);
    expect(JSON.stringify(events)).not.toContain("sk-test-7f3a9c2e1b");
    expect(events.map((e) => e.kind)).toEqual(["message.delta", "notice"]);
    expect(JSON.stringify(db.all("select data from job_events"))).not.toContain("sk-test");
  });

  it("shows superseding messages in place of their deltas in the transcript", () => {
    const { store } = setup();
    store.append("job_a", [
      delta("Hel"),
      delta("lo"),
      { kind: "message.assistant", turnId: "t1", data: { messageId: "m1", text: "Hello" } },
    ]);
    store.append("job_a", [
      { kind: "message.delta", turnId: "t2", data: { messageId: "m2", text: "Still" } },
    ]);
    expect(transcript(store.read("job_a", 0, 10).events).map((e) => e.kind)).toEqual([
      "message.assistant",
      "message.delta",
    ]);
  });
});

it("strips ANSI from every harness's structured errors before storing and publishing", () => {
  const { store, hub } = setup();
  const published: JobEvent[] = [];
  hub.subscribe("job:job_a", (event) => published.push(event as JobEvent));
  const error = { code: "harness_error", message: "\u001b[31mBlocked\u001b[0m", retryable: true };
  store.append("job_a", [
    { kind: "error", data: error },
    { kind: "tool.ended", data: { callId: "call_test", status: "error", summary: error.message } },
    { kind: "turn.ended", turnId: "trn_test", data: { outcome: "failed", error } },
  ]);
  expect(JSON.stringify(store.read("job_a", 0, 10).events)).not.toContain("\\u001b");
  expect(JSON.stringify(published)).not.toContain("\\u001b");
  expect(published[0]).toMatchObject({ data: { message: "Blocked" } });
});

it("records text-only system injections once without person search matches or unread activity", async () => {
  const { injectSystemNote } = await import("@turnpanel/api");
  const { store } = setup();
  const note = {
    noteId: "n1",
    kind: "github.changed",
    summary: "GitHub connection updated",
    agentText: "Check github_status",
  };
  store.append("job_a", [{ kind: "system.note", data: note }]);
  store.append("job_a", [
    { kind: "message.user", data: { messageId: "echo", text: injectSystemNote(note), attachments: [] } },
  ]);
  expect(store.read("job_a", 0, 20).events).toMatchObject([{ kind: "system.note", data: note }]);
  expect(db.get<{ updated_at: string }>("select updated_at from jobs where id = 'job_a'")?.updated_at).toBe(
    "now",
  );
  expect(db.all("select * from job_search where kind = 'user'")).toEqual([]);
});

it("reads immutable legacy injections as notes and excludes them from search even after rewind", () => {
  const { store } = setup();
  const old = {
    messageId: "old",
    text: "[System: GitHub connection changed. Check github_status.]",
    attachments: [],
  };
  db.run(
    "insert into job_events (job_id, seq, id, at, kind, data) values ('job_a', 1, 'evt_old', 'now', 'message.user', ?)",
    [JSON.stringify(old)],
  );
  db.run("update jobs set last_seq = 1 where id = 'job_a'");
  expect(store.read("job_a", 0, 10).events[0]).toMatchObject({
    kind: "system.note",
    data: { noteId: "old", kind: "github.changed" },
  });
  expect(db.all("select * from job_search where kind = 'user'")).toEqual([]);
  store.append("job_a", [
    {
      kind: "history.rewound",
      data: { fromMessageId: "unknown", reason: "retry", by: { type: "person", id: "usr_sam" } },
    },
  ]);
  expect(db.all("select * from job_search where kind = 'user'")).toEqual([]);
});

it("keeps mixed and unknown bracketed person text searchable", () => {
  const { store } = setup();
  const texts = [
    "[System: hello]\nWhat is [this]",
    "[System: GitHub connection changed.] Explain [this]",
    "[System: unknown person text]",
  ];
  for (const [index, text] of texts.entries())
    store.append("job_a", [
      { kind: "message.user", data: { messageId: `person_${index}`, text, attachments: [] } },
    ]);
  expect(store.read("job_a", 0, 10).events.map((e) => e.kind)).toEqual([
    "message.user",
    "message.user",
    "message.user",
  ]);
  expect(db.all("select * from job_search where kind = 'user'")).toHaveLength(3);
});

it("does not associate an automation failure with a usage resume after an intervening GitHub turn", async () => {
  const { readRunTurn } = await import("../automations/runner.js");
  const { CONTINUE_AFTER_LIMIT } = await import("./job-service.js");
  const { store } = setup();
  const by = { type: "person" as const, id: "usr_sam" };
  store.append("job_a", [
    { kind: "turn.started", turnId: "t1", data: { by, messageId: "request" } },
    {
      kind: "message.user",
      turnId: "t1",
      data: { messageId: "request", text: "Build run_173", attachments: [] },
    },
    { kind: "turn.ended", turnId: "t1", data: { outcome: "failed" } },
    {
      kind: "system.note",
      data: {
        noteId: "github",
        kind: "github.changed",
        summary: "GitHub updated",
        agentText: "Check access",
      },
    },
    { kind: "turn.started", turnId: "t2", data: { by, messageId: "github_input" } },
    {
      kind: "system.note",
      turnId: "t2",
      data: {
        noteId: "github",
        input: "turn",
        messageId: "github_input",
        kind: "github.changed",
        summary: "GitHub updated",
        agentText: "Check access",
      },
    },
    { kind: "turn.ended", turnId: "t2", data: { outcome: "done" } },
    { kind: "turn.started", turnId: "t3", data: { by, messageId: "resume_input" } },
    {
      kind: "system.note",
      turnId: "t3",
      data: {
        noteId: "resume",
        input: "turn",
        messageId: "resume_input",
        kind: "usage.resumed",
        summary: "Resumed",
        agentText: CONTINUE_AFTER_LIMIT,
      },
    },
    { kind: "turn.ended", turnId: "t3", data: { outcome: "done" } },
  ]);
  expect(readRunTurn(db)("job_a", "run_173", 0)).toMatchObject({ turnId: "t1", outcome: "failed" });
});
