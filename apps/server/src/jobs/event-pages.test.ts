import {
  DIFF_LIMIT,
  type JobEvent,
  type JobEventDraft,
  lightenJobEvent as lighten,
  TRIM_LIMIT,
} from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { joinDeltas } from "./event-pages.js";
import { JobEventStore } from "./event-store.js";

let db: Database;
afterEach(() => db?.close());

function setup() {
  db = Database.openMemory("space");
  db.run(
    "insert into jobs (id, title, harness, owner_id, created_by, status, created_at, updated_at) values ('job_a', 'Draft', 'pi', 'usr_sam', '{}', 'idle', 'now', 'now')",
  );
  let now = Date.parse("2026-11-01T09:00:00.000Z");
  // Each append is a second after the last, so a turn's time is easy to count.
  const clock = () => {
    now += 1000;
    return new Date(now);
  };
  const store = new JobEventStore(db, "spc_alpha", new Hub(), clock);
  return { store, pages: store.pages };
}

/** One whole turn: the person's message, two streamed deltas and the final reply, a call, usage, the end. */
function turn(store: JobEventStore, n: number) {
  const t = `t${n}`;
  const m = `m${n}`;
  const drafts: JobEventDraft[][] = [
    [
      {
        kind: "turn.started",
        turnId: t,
        data: { by: { type: "person", id: "usr_sam" }, messageId: `u${n}` },
      },
    ],
    [
      {
        kind: "message.user",
        turnId: t,
        data: { messageId: `u${n}`, text: `Question ${n}`, attachments: [] },
      },
    ],
    [
      { kind: "message.delta", turnId: t, data: { messageId: m, text: "Ans" } },
      { kind: "message.delta", turnId: t, data: { messageId: m, text: "wer" } },
    ],
    [{ kind: "message.assistant", turnId: t, data: { messageId: m, text: `Answer ${n}` } }],
    [
      {
        kind: "usage",
        turnId: t,
        data: { inputTokens: 10, outputTokens: 5, costUsd: 0.5, source: "harness" },
      },
    ],
    [{ kind: "turn.ended", turnId: t, data: { outcome: "done" } }],
  ];
  for (const d of drafts) store.append("job_a", d);
}

const kinds = (events: readonly JobEvent[]) => events.map((e) => e.kind);

describe("reading a thread a page at a time", () => {
  it("answers the latest page with a cursor to the page before it, and pages back to the start", () => {
    const { store, pages } = setup();
    for (let n = 1; n <= 5; n++) turn(store, n);
    // 7 events a turn, 5 of them not deltas.
    const latest = pages.before("job_a", undefined, 10);
    expect(latest.to).toBe(35);
    expect(latest.older).toBe(true);
    expect(latest.events.every((e) => e.kind !== "message.delta")).toBe(true);
    expect(latest.events).toHaveLength(10);
    expect(latest.events[0]?.seq).toBe(latest.from);

    const seen = [...latest.events];
    let cursor = latest.from;
    let older = latest.older;
    while (older) {
      const page = pages.before("job_a", cursor, 10);
      expect(page.to).toBe(cursor - 1);
      seen.unshift(...page.events);
      cursor = page.from;
      older = page.older;
    }
    expect(cursor).toBe(1);
    // Every event but the superseded deltas, in order, each once.
    const all = store.read("job_a", 0, 1000).events.filter((e) => e.kind !== "message.delta");
    expect(seen.map((e) => e.seq).sort((a, b) => a - b)).toEqual(all.map((e) => e.seq));
  });

  it("keeps the deltas of a message still streaming, joined into one event", () => {
    const { store, pages } = setup();
    turn(store, 1);
    store.append("job_a", [
      {
        kind: "turn.started",
        turnId: "t2",
        data: { by: { type: "person", id: "usr_sam" }, messageId: "u2" },
      },
    ]);
    store.append("job_a", [
      { kind: "message.delta", turnId: "t2", data: { messageId: "m2", text: "Still " } },
      { kind: "message.delta", turnId: "t2", data: { messageId: "m2", text: "going" } },
    ]);
    const page = pages.before("job_a", undefined, 100);
    const live = page.events.filter((e) => e.kind === "message.delta");
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ seq: 10, data: { messageId: "m2", text: "Still going" } });
    // Read forward from before the deltas, the same.
    const ahead = pages.after("job_a", 8, 100);
    expect(ahead.events.map((e) => [e.kind, e.seq])).toEqual([["message.delta", 10]]);
    expect(ahead.to).toBe(10);
  });

  it("leaves out deltas whose final message comes after the page", () => {
    const { store, pages } = setup();
    turn(store, 1);
    // A page that ends between the deltas (seq 3, 4) and their final message (seq 5).
    const page = pages.before("job_a", 5, 100);
    expect(kinds(page.events)).toEqual(["turn.started", "message.user"]);
    expect(page.to).toBe(4);
  });

  it("pins a request still open from before the page, and the turn still running at its start", () => {
    const { store, pages } = setup();
    turn(store, 1);
    store.append("job_a", [
      {
        kind: "turn.started",
        turnId: "t2",
        data: { by: { type: "person", id: "usr_sam" }, messageId: "u2" },
      },
    ]);
    store.append("job_a", [
      {
        kind: "approval.requested",
        turnId: "t2",
        data: {
          approvalId: "apr_open",
          title: "Run a command",
          detail: "",
          options: [{ id: "ok", label: "Allow", kind: "allow_once" }],
        },
      },
      {
        kind: "approval.requested",
        turnId: "t2",
        data: {
          approvalId: "apr_done",
          title: "Run a command",
          detail: "",
          options: [{ id: "ok", label: "Allow", kind: "allow_once" }],
        },
      },
    ]);
    store.append("job_a", [
      {
        kind: "approval.resolved",
        turnId: "t2",
        data: { approvalId: "apr_done", optionId: "ok", by: { type: "person", id: "usr_sam" } },
      },
    ]);
    for (let i = 0; i < 4; i++) {
      store.append("job_a", [
        { kind: "notice", turnId: "t2", data: { level: "info", code: "x", text: `${i}` } },
      ]);
    }
    const page = pages.before("job_a", undefined, 3);
    expect(kinds(page.events)).toEqual(["notice", "notice", "notice"]);
    expect(page.pinned.map((e) => [e.kind, (e.data as { approvalId?: string }).approvalId])).toEqual([
      ["turn.started", undefined],
      ["approval.requested", "apr_open"],
    ]);
    // The turn still running is the view's to count; the one that ended before is in the totals.
    expect(page.earlier).toMatchObject({
      turns: 1,
      workedMs: 5000,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.5,
    });
  });

  it("counts the turns and usage before a page, from the same totals each time", () => {
    const { store, pages } = setup();
    for (let n = 1; n <= 3; n++) turn(store, n);
    const page = pages.before("job_a", undefined, 5);
    // The last turn's five events are the page; the two before it are counted.
    expect(page.from).toBe(15);
    expect(page.earlier).toEqual({
      turns: 2,
      workedMs: 10_000,
      inputTokens: 20,
      outputTokens: 10,
      cachedInputTokens: 0,
      costUsd: 1,
    });
    expect(pages.earlier("job_a", 15)).toBe(page.earlier);
    expect(pages.before("job_a", undefined, 100).earlier.turns).toBe(0);
  });
});

describe("the light form of an event", () => {
  const base = { id: "evt_1", jobId: "job_a", spaceId: "spc_alpha", seq: 1, at: "now", turnId: "t1" };

  it("cuts long tool output and input, keeping the start and the end", () => {
    const text = `${"a".repeat(TRIM_LIMIT)}THE END`;
    const out = lighten({ ...base, kind: "tool.output", data: { callId: "c1", text } } as JobEvent);
    expect(out.trimmed).toBe(true);
    expect(out.kind === "tool.output" && out.data.text.length).toBeLessThan(TRIM_LIMIT);
    expect(out.kind === "tool.output" && out.data.text.endsWith("THE END")).toBe(true);
    const started = lighten({
      ...base,
      kind: "tool.started",
      data: {
        callId: "c1",
        name: "Write",
        title: "Write",
        category: "edit",
        input: { path: "a.txt", content: text },
      },
    } as JobEvent);
    expect(started.trimmed).toBe(true);
    expect(started.kind === "tool.started" && (started.data.input as { path: string }).path).toBe("a.txt");
  });

  it("leaves a small event as it was", () => {
    const e = { ...base, kind: "tool.output", data: { callId: "c1", text: "ok" } } as JobEvent;
    expect(lighten(e)).toBe(e);
  });

  it("leaves out the sides of a diff too long to show, never cutting them", () => {
    const big = "line\n".repeat(DIFF_LIMIT / 4);
    const out = lighten({
      ...base,
      kind: "tool.ended",
      data: {
        callId: "c1",
        status: "ok",
        diff: [
          { path: "a.txt", before: big, after: `${big}more` },
          { path: "b.txt", after: "x" },
        ],
      },
    } as JobEvent);
    expect(out.trimmed).toBe(true);
    expect(out.kind === "tool.ended" && out.data.diff).toEqual([
      { path: "a.txt" },
      { path: "b.txt", after: "x" },
    ]);
  });

  it("joins only neighbouring deltas of the same message", () => {
    const d = (seq: number, messageId: string, text: string) =>
      ({ ...base, id: `evt_${seq}`, seq, kind: "message.delta", data: { messageId, text } }) as JobEvent;
    const joined = joinDeltas([d(1, "m1", "a"), d(2, "m1", "b"), d(3, "m2", "c"), d(4, "m1", "d")]);
    expect(joined.map((e) => [e.seq, e.kind === "message.delta" && e.data.text])).toEqual([
      [2, "ab"],
      [3, "c"],
      [4, "d"],
    ]);
  });
});

it("captures registry identity for new calls and decorates historical pages without rewriting stored IDs or arguments", () => {
  const { store } = setup();
  const data = {
    callId: "call_garden",
    name: `apps_app_${"a".repeat(26)}_list_tickets`,
    title: "raw label",
    category: "turnpanel" as const,
    input: { status: "in progress", limit: 5 },
  };
  store.append("job_a", [{ kind: "tool.started", data }]);
  const original = store.read("job_a", 0, 10).events[0];
  const display = { name: "Garden", title: "Listed tickets", iconUrl: "/garden.svg" };
  const enriched = new JobEventStore(db, "spc_alpha", new Hub(), undefined, () => display);
  const historical = enriched.pages.before("job_a", undefined, 10).events[0];
  expect(historical?.kind === "tool.started" && historical.data).toMatchObject({
    ...(original?.kind === "tool.started" ? original.data : {}),
    display,
  });
  expect(enriched.read("job_a", 0, 10).events[0]).toMatchObject({ data: { display } });
  const recorded = enriched.append("job_a", [
    { kind: "tool.started", data: { ...data, callId: "call_next" } },
  ])[0];
  expect(recorded).toMatchObject({
    data: { name: data.name, input: data.input, display, title: data.title },
  });
  expect(store.read("job_a", 0, 10).events[0]).toEqual(original);
});

it("resolves wrapper identities once per page, including misses, and tolerates lookup errors", () => {
  const { store } = setup();
  const appId = `app_${"a".repeat(26)}`;
  store.append(
    "job_a",
    [1, 2].map((n) => ({
      kind: "tool.started" as const,
      data: {
        callId: `wrapped_${n}`,
        name: "other",
        title: "turnpanel: apps_list",
        category: "turnpanel" as const,
        input: {
          providerIdentifier: "turnpanel",
          toolName: `apps_${appId}_list_tickets`,
          args: { status: "in progress" },
        },
      },
    })),
  );
  const seen: string[] = [];
  const enriched = new JobEventStore(db, "spc_alpha", new Hub(), undefined, (_job, name) => {
    seen.push(name);
    throw new Error("job not found");
  });
  expect(enriched.pages.before("job_a", undefined, 10).events).toHaveLength(2);
  expect(seen).toEqual([`apps.${appId}.list_tickets`]);
  enriched.pages.after("job_a", 0, 10);
  expect(seen).toHaveLength(2);
  expect(
    enriched.append("job_a", [
      {
        kind: "tool.started",
        data: {
          callId: "pi_app",
          name: "tools_call",
          title: "TurnPanel call",
          category: "turnpanel",
          input: { name: `apps.${appId}.list_tickets`, input: {} },
        },
      },
    ]),
  ).toHaveLength(1);
  expect(seen.at(-1)).toBe(`apps.${appId}.list_tickets`);
});

it("looks up app identity from OpenCode's ACP tool title", () => {
  setup();
  const appId = `app_${"a".repeat(26)}`;
  const lookedUp: string[] = [];
  const display = { name: "Garden", title: "Create ticket", iconUrl: "/garden.svg" };
  const store = new JobEventStore(db, "spc_alpha", new Hub(), undefined, (_job, name) => {
    lookedUp.push(name);
    return display;
  });
  const raw = `turnpanel_apps_${appId}_create_ticket`;
  const events = store.append("job_a", [
    {
      kind: "tool.started",
      data: {
        callId: "opencode_app",
        name: "other",
        title: raw,
        category: "other",
        input: { title: "Planting plan" },
      },
    },
  ]);
  expect(lookedUp).toEqual([`apps.${appId}.create_ticket`]);
  expect(events[0]).toMatchObject({
    data: { name: "other", title: raw, display, input: { title: "Planting plan" } },
  });
});

it("resolves app operation arguments separately for each app on ingest and historical reads", () => {
  setup();
  const seen: unknown[] = [];
  const store = new JobEventStore(db, "spc_alpha", new Hub(), undefined, (_job, name, input) => {
    expect(name).toBe("apps.test");
    seen.push(input);
    const appId = (input as { appId: string }).appId;
    return { objectName: appId === "app_garden" ? "Garden" : "Leads tracker" };
  });
  for (const appId of ["app_garden", "app_leads"]) {
    store.append("job_a", [
      {
        kind: "tool.started",
        data: {
          callId: appId,
          name: "mcp.turnpanel.apps_test",
          title: "Test app",
          category: "turnpanel",
          input: { appId },
        },
      },
    ]);
  }
  const events = store.pages.after("job_a", 0, 10).events;
  expect(
    events.map((event) => (event.kind === "tool.started" ? event.data.display?.objectName : undefined)),
  ).toEqual(["Garden", "Leads tracker"]);
  expect(seen).toContainEqual({ appId: "app_leads" });
});
