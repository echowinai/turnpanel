import type { JobEvent } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import {
  buildTranscript,
  callsOf,
  foldSteps,
  groupItems,
  type Item,
  type RunPart,
  TranscriptStore,
  waitingOn,
} from "./transcript";

let n = 0;
function ev<K extends JobEvent["kind"]>(
  kind: K,
  data: Extract<JobEvent, { kind: K }>["data"],
  seq?: number,
): JobEvent {
  n += 1;
  return {
    id: `evt_${n}`,
    jobId: "job_1",
    spaceId: "spc_1",
    seq: seq ?? n,
    at: "2026-10-20T09:00:00.000Z",
    kind,
    data,
  } as JobEvent;
}
const start = (callId: string, category: "read" | "edit" | "execute" = "read") =>
  ev("tool.started", { callId, name: "read_file", title: `Read ${callId}`, category, input: {} });

describe("transcript", () => {
  it("holds a message queued behind the turn, whoever sent it, until its turn records it", () => {
    n = 0;
    const store = new TranscriptStore();
    const queuedNotice = (messageId: string, text: string) =>
      ev("notice", {
        level: "info",
        code: "message_queued",
        text: "This harness can't take messages mid-turn, so yours will be sent when this turn ends.",
        queued: { messageId, text },
      });
    store.apply([
      ev("turn.started", { by: { type: "person", id: "usr_1" }, messageId: "u1" }),
      ev("message.user", { messageId: "u1", text: "Review the video", attachments: [] }),
      queuedNotice("u2", "Also compare it with the original"),
      queuedNotice("u3", "And check the audio"),
    ]);
    expect(store.getSnapshot().queued.map((q) => q.text)).toEqual([
      "Also compare it with the original",
      "And check the audio",
    ]);
    store.apply([
      ev("turn.ended", { outcome: "done" }),
      ev("turn.started", { by: { type: "person", id: "usr_1" }, messageId: "u2" }),
      ev("message.user", { messageId: "u2", text: "Also compare it with the original", attachments: [] }),
    ]);
    expect(store.getSnapshot().queued.map((q) => q.messageId)).toEqual(["u3"]);
    // Messages the job says it won't send aren't waiting any more.
    store.apply([ev("notice", { level: "warning", code: "queued_not_sent", text: "Not sent." })]);
    expect(store.getSnapshot().queued).toEqual([]);
  });

  it("lets the final message supersede its deltas", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("message.delta", { messageId: "m1", text: "Hel" }),
      ev("message.delta", { messageId: "m1", text: "lo" }),
    ]);
    expect(store.getText("a:m1")).toBe("Hello");
    store.apply([ev("message.assistant", { messageId: "m1", text: "Hello there" })]);
    // A late delta from a replay doesn't undo the final text.
    store.apply([ev("message.delta", { messageId: "m1", text: "!!" })]);
    expect(store.getText("a:m1")).toBe("Hello there");
    const items = store.getSnapshot().items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "assistant", complete: true });
  });

  it("shows nothing for a reply that is only Director's quiet marker, even while it streams", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([ev("message.delta", { messageId: "q1", text: "[qui" })]);
    expect(store.getText("a:q1")).toBe("");
    store.apply([ev("message.assistant", { messageId: "q1", text: "[quiet]" })]);
    expect(store.getText("a:q1")).toBe("");
    // A reply that says something keeps its words without the marker.
    store.apply([ev("message.assistant", { messageId: "q2", text: "Archived the finished job.\n[quiet]" })]);
    expect(store.getText("a:q2")).toBe("Archived the finished job.");
    store.apply([ev("message.assistant", { messageId: "q3", text: "A list [1] of things" })]);
    expect(store.getText("a:q3")).toBe("A list [1] of things");
  });

  it("changes only the streaming message's text for a delta, not the item list", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([ev("message.delta", { messageId: "m1", text: "a" })]);
    const before = store.getSnapshot();
    const structural = vi.fn();
    const text = vi.fn();
    store.subscribe(structural);
    store.subscribeText("a:m1", text);
    store.apply([ev("message.delta", { messageId: "m1", text: "b" })]);
    expect(text).toHaveBeenCalledTimes(1);
    // lastSeq moves, but the items array (what the list renders from) keeps its identity.
    expect(store.getSnapshot().items).toBe(before.items);
  });

  it("resumes after a seq: replayed events are ignored, new ones apply", () => {
    n = 0;
    const first = [
      ev("message.user", { messageId: "u1", text: "Hi", attachments: [] }),
      ev("message.delta", { messageId: "m1", text: "One" }),
    ];
    const store = new TranscriptStore();
    store.apply(first);
    const replay = [...first, ev("message.delta", { messageId: "m1", text: " two" })];
    store.apply(replay);
    expect(store.getText("a:m1")).toBe("One two");
    expect(store.getSnapshot().lastSeq).toBe(3);
    expect(store.getSnapshot().items.filter((i) => i.type === "user")).toHaveLength(1);
  });

  it("collapses thinking into its own item and keeps hidden thinking hidden", () => {
    n = 0;
    const { snapshot, text } = buildTranscript([
      ev("thinking.delta", { messageId: "m1", text: "Let me" }),
      ev("thinking", { messageId: "m1", text: "Let me check", hidden: false }),
      ev("thinking", { messageId: "m2", text: "", hidden: true }),
    ]);
    expect(snapshot.items.map((i) => i.type)).toEqual(["thinking", "thinking"]);
    expect(text("t:m1")).toBe("Let me check");
    expect(snapshot.items[1]).toMatchObject({ hidden: true });
  });

  it("groups consecutive tool calls of one category, and leaves others alone", () => {
    n = 0;
    const { snapshot } = buildTranscript([
      start("a"),
      start("b"),
      start("c", "edit"),
      start("d", "read"),
      ev("tool.ended", { callId: "a", status: "ok" }),
    ]);
    const blocks = groupItems(snapshot.items);
    expect(blocks.map((b) => b.type)).toEqual(["toolGroup", "tool", "tool"]);
    const group = blocks[0];
    expect(group?.type === "toolGroup" && group.calls.map((c) => c.callId)).toEqual(["a", "b"]);
  });

  it("streams tool output and records the end with a diff", () => {
    n = 0;
    const { snapshot } = buildTranscript([
      start("a", "execute"),
      ev("tool.output", { callId: "a", text: "one\n" }),
      ev("tool.output", { callId: "a", text: "two\n" }),
      ev("tool.ended", {
        callId: "a",
        status: "ok",
        diff: [{ path: "/work/x.txt", unified: "@@" }],
        output: { blobId: "blb_1", bytes: 99999, truncatedPreview: "one" },
      }),
    ]);
    expect(snapshot.items[0]).toMatchObject({
      output: "one\ntwo\n",
      status: "ok",
      outputRef: { blobId: "blb_1" },
    });
  });

  it("tracks approvals and questions until they are resolved", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("approval.requested", {
        approvalId: "ap1",
        title: "Run rm",
        detail: "rm -rf build",
        options: [{ id: "o1", label: "Allow once", kind: "allow_once" }],
      }),
      ev("question.asked", { questionId: "q1", text: "Which folder?", allowFreeText: true }),
    ]);
    expect(waitingOn(store.getSnapshot().items)).toHaveLength(2);
    store.apply([
      ev("approval.resolved", { approvalId: "ap1", optionId: "o1", by: { type: "person", id: "usr_1" } }),
    ]);
    expect(waitingOn(store.getSnapshot().items).map((i) => i.type)).toEqual(["question"]);
    store.apply([
      ev("question.answered", {
        questionId: "q1",
        answer: "",
        by: { type: "person", id: "usr_1" },
        declined: true,
      }),
    ]);
    expect(waitingOn(store.getSnapshot().items)).toHaveLength(0);
    const q = store.getSnapshot().items.find((i) => i.type === "question");
    expect(q?.type === "question" && q.resolved).toEqual({
      answer: "",
      by: { type: "person", id: "usr_1" },
      declined: true,
    });
  });

  it("waits on an MCP elicitation until it is resolved, and keeps what was sent", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("elicitation.requested", {
        elicitationId: "el1",
        server: "bookings",
        message: "How many people?",
        mode: "form",
        requestedSchema: { type: "object", properties: { people: { type: "integer" } } },
        callId: "mcp_7",
      }),
    ]);
    expect(waitingOn(store.getSnapshot().items).map((i) => i.type)).toEqual(["elicitation"]);
    store.apply([
      ev("elicitation.resolved", {
        elicitationId: "el1",
        action: "accept",
        content: { people: 3 },
        by: { type: "person", id: "usr_1" },
      }),
    ]);
    expect(waitingOn(store.getSnapshot().items)).toHaveLength(0);
    const e = store.getSnapshot().items.find((i) => i.type === "elicitation");
    expect(e?.type === "elicitation" && e.resolved).toEqual({
      action: "accept",
      content: { people: 3 },
      by: { type: "person", id: "usr_1" },
    });
  });

  it("puts an MCP call's progress and result on its row", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      start("mcp_7"),
      ev("tool.progress", { callId: "mcp_7", message: "Checking", progress: 1, total: 4 }),
    ]);
    const running = store.getSnapshot().items[0];
    expect(running?.type === "tool" && running.progress).toEqual({
      message: "Checking",
      progress: 1,
      total: 4,
    });
    const result = {
      content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
      structuredContent: { a: 1 },
    };
    store.apply([ev("tool.ended", { callId: "mcp_7", status: "ok", result })]);
    const ended = store.getSnapshot().items[0];
    expect(ended?.type === "tool" && ended.result).toEqual(result);
  });

  it("puts a request at its call and settles it in place when it is resolved", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      start("a"),
      ev("request.pending", {
        requestId: "apr_1",
        request: {
          kind: "app_install",
          appId: "app_x",
          name: "Reading tracker",
          version: "0.1.0",
          updated: false,
          manifestHash: "h1",
          capabilities: [{ capability: "storage", description: "Keep its own data", added: false }],
        },
      }),
    ]);
    expect(store.getSnapshot().items.map((i) => i.type)).toEqual(["tool", "request"]);
    // A request is not something the job waits on: it doesn't count as an approval or a question.
    expect(waitingOn(store.getSnapshot().items)).toHaveLength(0);
    store.apply([
      ev("request.resolved", {
        requestId: "apr_1",
        outcome: "approved",
        by: { type: "person", id: "usr_1" },
      }),
    ]);
    expect(store.getSnapshot().items[1]).toMatchObject({
      type: "request",
      requestId: "apr_1",
      resolved: { outcome: "approved", by: { type: "person", id: "usr_1" } },
    });
  });

  it("adds up usage, keeps the latest plan, and closes tools left running when a turn ends", () => {
    n = 0;
    const { snapshot } = buildTranscript([
      ev("turn.started", { by: { type: "person", id: "usr_1" }, messageId: "u1" }),
      start("a"),
      ev("usage", { inputTokens: 10, outputTokens: 5, source: "harness" }),
      ev("usage", { inputTokens: 1, costUsd: 0.02, source: "harness" }),
      ev("plan.updated", { entries: [{ text: "Step", status: "pending" }] }),
      ev("plan.updated", { entries: [{ text: "Step", status: "done" }] }),
      ev("turn.ended", { outcome: "stopped" }),
    ]);
    expect(snapshot.usage).toMatchObject({ inputTokens: 11, outputTokens: 5, costUsd: 0.02 });
    expect(snapshot.plan?.[0]?.status).toBe("done");
    expect(snapshot.turnActive).toBe(false);
    expect(snapshot.items[0]).toMatchObject({ status: "cancelled" });
    expect(snapshot.items.at(-1)).toMatchObject({ type: "turnEnd", outcome: "stopped" });
  });

  it("keeps a turn going while its harness starts, and ends it when the job settles", () => {
    n = 0;
    const store = new TranscriptStore();
    // A turn is recorded before its harness starts, so the job is `starting` inside it.
    store.apply([
      ev("turn.started", { by: { type: "person", id: "usr_1" }, messageId: "u1" }),
      ev("message.user", { messageId: "u1", text: "Fix it", attachments: [] }),
      ev("job.status", { status: "starting" }),
      ev("job.status", { status: "running" }),
      start("a"),
      ev("message.assistant", { messageId: "m1", text: "Now the tests." }),
      ev("job.status", { status: "waiting" }),
      ev("job.status", { status: "running" }),
    ]);
    expect(store.getSnapshot().turnActive).toBe(true);
    store.apply([ev("turn.ended", { outcome: "done" }), ev("job.status", { status: "idle" })]);
    expect(store.getSnapshot().turnActive).toBe(false);
    // A job that settles without a turn end (its process went away) has no turn going either.
    for (const status of ["idle", "interrupted", "failed"] as const) {
      const s = new TranscriptStore();
      s.apply([
        ev("turn.started", { by: { type: "person", id: "usr_1" }, messageId: "u1" }),
        ev("job.status", { status: "running" }),
        ev("job.status", { status }),
      ]);
      expect(s.getSnapshot().turnActive).toBe(false);
    }
  });
});

// Ticket #61: the turn stays running for as long as the job works, and only its end ends it.
describe("a running turn", () => {
  const person = { type: "person", id: "usr_1" } as const;
  const ended = (callId: string) => ev("tool.ended", { callId, status: "ok" });

  it("stays running between one call's end and the next call, and through replies in between", () => {
    n = 0;
    const store = new TranscriptStore();
    const seen: boolean[] = [];
    const step = (events: JobEvent[]) => {
      store.apply(events);
      seen.push(store.getSnapshot().turnActive);
    };
    step([ev("turn.started", { by: person, messageId: "u1" }), ev("job.status", { status: "running" })]);
    step([start("a", "execute")]);
    step([ended("a")]);
    step([ev("message.delta", { messageId: "m1", text: "Now" })]);
    step([ev("message.assistant", { messageId: "m1", text: "Now the tests." })]);
    step([ev("usage", { inputTokens: 3, source: "harness" })]);
    step([start("b", "execute")]);
    step([ended("b")]);
    step([ev("thinking.delta", { messageId: "t1", text: "Hmm" })]);
    expect(seen.every(Boolean)).toBe(true);
    step([ev("turn.ended", { outcome: "done" }), ev("job.status", { status: "idle" })]);
    expect(seen.at(-1)).toBe(false);
  });

  it("is still running after a reconnect that replays events it already had, in batches of any size", () => {
    n = 0;
    const events = [
      ev("turn.started", { by: person, messageId: "u1" }),
      ev("message.user", { messageId: "u1", text: "Fix it", attachments: [] }),
      ev("job.status", { status: "running" }),
      start("a", "execute"),
      ended("a"),
      ev("message.assistant", { messageId: "m1", text: "Next." }),
      start("b", "execute"),
    ];
    const store = new TranscriptStore();
    store.apply(events.slice(0, 5));
    // The socket dropped and came back: the stream resumes after the last event seen, but may send some again.
    store.apply(events.slice(2, 6));
    store.apply(events.slice(4));
    const snap = store.getSnapshot();
    expect(snap.turnActive).toBe(true);
    expect(snap.status).toBe("running");
    expect(snap.items.filter((i) => i.type === "tool").map((i) => i.key)).toEqual(["c:a", "c:b"]);
    // An event replayed from long before changes nothing either.
    const fresh = new TranscriptStore();
    fresh.apply(events);
    fresh.apply([events[0] as JobEvent]);
    expect(fresh.getSnapshot().turnActive).toBe(true);
  });

  it("is the same loaded at once, after a reload, as followed live", () => {
    n = 0;
    const events = [
      ev("turn.started", { by: person, messageId: "u1" }),
      ev("job.status", { status: "running" }),
      start("a", "execute"),
      ended("a"),
    ];
    const live = new TranscriptStore();
    for (const e of events) live.apply([e]);
    expect(buildTranscript(events).snapshot.turnActive).toBe(live.getSnapshot().turnActive);
    expect(live.getSnapshot().turnActive).toBe(true);
  });

  it("runs a turn the harness started by itself, which has no message of its own", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("turn.started", { by: person, messageId: "u1" }),
      ev("message.user", { messageId: "u1", text: "Watch the build", attachments: [] }),
      ev("turn.ended", { outcome: "done" }),
      ev("job.status", { status: "idle" }),
      ev("turn.started", { by: person, messageId: "u_self" }),
      ev("job.status", { status: "running" }),
      start("a", "execute"),
    ]);
    expect(store.getSnapshot().turnActive).toBe(true);
    expect(store.getSnapshot().items.filter((i) => i.type === "user")).toHaveLength(1);
  });
});

describe("transcript history actions", () => {
  const person = { type: "person", id: "usr_sam" } as const;

  it("drops the turn a rewind superseded and keeps what came before", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("turn.started", { by: person, messageId: "u1" }),
      ev("message.user", { messageId: "u1", text: "First", attachments: [] }),
      ev("message.assistant", { messageId: "a1", text: "One" }),
      ev("turn.ended", { outcome: "done" }),
      ev("turn.started", { by: person, messageId: "u2" }),
      ev("message.user", { messageId: "u2", text: "Second", attachments: [] }),
      ev("message.assistant", { messageId: "a2", text: "Two" }),
      ev("turn.ended", { outcome: "done" }),
      ev("history.rewound", { fromMessageId: "u2", reason: "edit", by: person }),
      ev("turn.started", { by: person, messageId: "u3" }),
      ev("message.user", { messageId: "u3", text: "Second, better", attachments: [] }),
      ev("message.assistant", { messageId: "a3", text: "Three" }),
    ]);
    const items = store.getSnapshot().items;
    expect(items.map((i) => i.key)).toEqual(["u:u1", "a:a1", "u:u3", "a:a3"]);
    expect(store.getText("a:a1")).toBe("One");
    // The superseded reply's text is gone with it.
    expect(store.getText("a:a2")).toBe("");
    // An event after the rewind still finds its item (indexes stay right).
    store.apply([ev("message.delta", { messageId: "a4", text: "x" })]);
    expect(store.getSnapshot().items.at(-1)).toMatchObject({ key: "a:a4" });
  });

  it("deleting the first message leaves an empty conversation", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("message.user", { messageId: "u1", text: "Only", attachments: [] }),
      ev("message.assistant", { messageId: "a1", text: "Reply" }),
      ev("history.rewound", { fromMessageId: "u1", reason: "delete", by: person }),
    ]);
    expect(store.getSnapshot().items).toHaveLength(0);
    expect(store.getSnapshot().turnActive).toBe(false);
  });

  it("keeps the latest rating per person and clears a rating set to none", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("message.assistant", { messageId: "a1", text: "Reply" }),
      ev("message.feedback", { messageId: "a1", rating: "up", by: person }),
      ev("message.feedback", { messageId: "a1", rating: "down", by: { type: "person", id: "usr_priya" } }),
    ]);
    expect(store.getSnapshot().feedback.a1).toEqual({ usr_sam: "up", usr_priya: "down" });
    store.apply([ev("message.feedback", { messageId: "a1", rating: "none", by: person })]);
    expect(store.getSnapshot().feedback.a1).toEqual({ usr_priya: "down" });
  });

  it("totals a turn's tokens and duration for the line under its reply", () => {
    n = 0;
    const store = new TranscriptStore();
    const at = (iso: string, e: JobEvent): JobEvent => ({ ...e, at: iso }) as JobEvent;
    store.apply([
      at("2026-10-20T09:00:00.000Z", {
        ...ev("turn.started", { by: person, messageId: "u1" }),
        turnId: "t1",
      } as JobEvent),
      at("2026-10-20T09:00:05.000Z", {
        ...ev("usage", { outputTokens: 100, costUsd: 0.01, source: "harness" }),
        turnId: "t1",
      } as JobEvent),
      at("2026-10-20T09:00:10.000Z", { ...ev("turn.ended", { outcome: "done" }), turnId: "t1" } as JobEvent),
    ]);
    expect(store.getSnapshot().turns.t1).toMatchObject({
      outputTokens: 100,
      costUsd: 0.01,
      startedAt: "2026-10-20T09:00:00.000Z",
      endedAt: "2026-10-20T09:00:10.000Z",
      outcome: "done",
    });
  });
});

describe("reasoning written inline in a reply", () => {
  it("splits a finished reply into a reasoning item before it and the text to read", () => {
    n = 0;
    const { snapshot, text } = buildTranscript([
      ev("message.assistant", {
        messageId: "m1",
        text: "<think>Check the notes first.</think><think>Then answer.</think>\n\nThe answer.",
      }),
    ]);
    expect(snapshot.items.map((i) => i.key)).toEqual(["t:m1#0", "t:m1#1", "a:m1"]);
    expect(snapshot.items[0]).toMatchObject({ type: "thinking", complete: true, hidden: false });
    expect(text("t:m1#0")).toBe("Check the notes first.");
    expect(text("t:m1#1")).toBe("Then answer.");
    expect(text("a:m1")).toBe("The answer.");
  });

  it("shows streamed reasoning live, holds back a tag still arriving, and closes it when the tag does", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([ev("message.delta", { messageId: "m1", text: "<thi" })]);
    expect(store.getText("a:m1")).toBe("");
    store.apply([ev("message.delta", { messageId: "m1", text: "nk>Looking at" })]);
    expect(store.getSnapshot().items.map((i) => i.key)).toEqual(["t:m1#0", "a:m1"]);
    expect(store.getSnapshot().items[0]).toMatchObject({ complete: false });
    expect(store.getText("t:m1#0")).toBe("Looking at");
    store.apply([ev("message.delta", { messageId: "m1", text: " it.</think>Done" })]);
    expect(store.getSnapshot().items[0]).toMatchObject({ complete: true });
    expect(store.getText("a:m1")).toBe("Done");
  });

  it("reads a reply that starts mid-reasoning, moving the block above text already shown", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([ev("message.delta", { messageId: "m1", text: "The user wants a list." })]);
    expect(store.getText("a:m1")).toBe("The user wants a list.");
    store.apply([ev("message.delta", { messageId: "m1", text: "</think>Here it is." })]);
    expect(store.getSnapshot().items.map((i) => i.key)).toEqual(["t:m1#0", "a:m1"]);
    expect(store.getText("t:m1#0")).toBe("The user wants a list.");
    expect(store.getText("a:m1")).toBe("Here it is.");
  });

  it("drops a hollow pre-fill and lets the server's thinking event take the split blocks' place", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      ev("message.delta", { messageId: "m1", text: "<think>\n\n</think>Hi" }),
      ev("message.delta", { messageId: "m2", text: "<think>Plan it." }),
    ]);
    expect(store.getSnapshot().items.map((i) => i.key)).toEqual(["a:m1", "t:m2#0", "a:m2"]);
    store.apply([
      ev("thinking", { messageId: "m2", text: "Plan it." }),
      ev("message.assistant", { messageId: "m2", text: "Planned." }),
    ]);
    expect(store.getSnapshot().items.map((i) => i.key)).toEqual(["a:m1", "t:m2", "a:m2"]);
    expect(store.getText("a:m2")).toBe("Planned.");
  });

  it("closes reasoning that never closed when the turn ends", () => {
    n = 0;
    const { snapshot } = buildTranscript([
      ev("message.delta", { messageId: "m1", text: "<think>Still going" }),
      ev("turn.ended", { outcome: "stopped" }),
    ]);
    expect(snapshot.items[0]).toMatchObject({ type: "thinking", complete: true });
  });
});

describe("folding finished steps", () => {
  const tool = (callId: string, status: "running" | "ok" | "error" = "ok", category = "read"): Item =>
    ({
      type: "tool",
      key: `c:${callId}`,
      callId,
      name: "read_file",
      title: callId,
      category,
      input: {},
      locations: [],
      status,
      startedAt: "2026-10-20T09:00:00.000Z",
      endedAt: "2026-10-20T09:00:01.000Z",
      output: "",
    }) as Item;
  const say = (messageId: string): Item => ({
    type: "assistant",
    key: `a:${messageId}`,
    messageId,
    complete: true,
    at: "2026-10-20T09:00:00.000Z",
  });
  const think = (messageId: string): Item => ({
    type: "thinking",
    key: `t:${messageId}`,
    messageId,
    hidden: false,
    complete: true,
    startedAt: "2026-10-20T09:00:00.000Z",
  });
  const texts: Record<string, string> = {
    intro: "Let me look.",
    update: "Found it, checking one more.",
    answer: "Here is what I found.",
    table: "| a | b |\n|---|---|",
  };
  const fold = (items: Item[], ended = true) =>
    foldSteps(groupItems(items) as RunPart[], { ended, textOf: (id) => texts[id] ?? "" }).map((p) =>
      p.type === "step" ? `step(${p.parts.map((x) => x.key).join(",")})` : p.key,
    );

  it("folds reasoning, updates and two or more calls once the answer follows", () => {
    expect(
      fold([think("r1"), say("intro"), tool("a"), tool("b", "ok", "execute"), think("r2"), say("answer")]),
    ).toEqual(["step(t:r1,a:intro,c:a,c:b,t:r2)", "a:answer"]);
  });

  it("keeps updates inside the step, as v1 folds all of a reply's settled calls into one line", () => {
    expect(fold([tool("a"), tool("b"), say("update"), tool("c"), tool("d"), say("answer")])).toEqual([
      "step(g:c:a,a:update,g:c:c)",
      "a:answer",
    ]);
  });

  it("gathers single calls narrated one by one into one step", () => {
    expect(fold([tool("a"), say("update"), tool("b"), say("intro"), tool("c"), say("answer")])).toEqual([
      "step(c:a,a:update,c:b,a:intro,c:c)",
      "a:answer",
    ]);
  });

  it("keeps a call that ran the harness's own sub-agent in view, out of groups and folded steps", () => {
    const agent = (callId: string): Item =>
      ({ ...tool(callId, "ok", "other"), childJobId: `job_${callId}` }) as Item;
    expect(
      fold([tool("a"), tool("b"), agent("x"), agent("y"), tool("c", "ok", "other"), say("answer")]),
    ).toEqual(["step(g:c:a)", "c:x", "c:y", "c:c", "a:answer"]);
  });

  it("keeps the calls `standsAlone` picks out of folded steps, each on its own line", () => {
    const edits = (part: RunPart) => callsOf(part).some((c) => c.category === "edit");
    const items = [
      say("intro"),
      tool("a"),
      tool("b"),
      tool("e", "ok", "edit"),
      tool("f", "ok", "edit"),
      tool("c", "ok", "execute"),
      tool("d", "ok", "execute"),
      say("answer"),
    ];
    const folded = (ended: boolean) =>
      foldSteps(groupItems(items) as RunPart[], {
        ended,
        textOf: (id) => texts[id] ?? "",
        standsAlone: edits,
      }).map((p) => (p.type === "step" ? `step(${p.parts.map((x) => x.key).join(",")})` : p.key));
    expect(folded(true)).toEqual(["step(a:intro,g:c:a)", "g:c:e", "step(g:c:c)", "a:answer"]);
    // Nothing folds while the turn goes on, as without it.
    expect(folded(false)).toEqual(["a:intro", "g:c:a", "g:c:e", "g:c:c", "a:answer"]);
  });

  it("carries the sub-agent's job from either end of the call", () => {
    n = 0;
    const { snapshot } = buildTranscript([
      ev("tool.started", {
        callId: "s",
        name: "agent.spawnAgent",
        title: "Agent: x",
        category: "other",
        input: {},
      }),
      ev("tool.ended", { callId: "s", status: "ok", childJobId: "job_sub" }),
    ]);
    const call = snapshot.items[0];
    expect(call?.type === "tool" && call.childJobId).toBe("job_sub");
  });

  it("keeps the step being worked on open, and folds it when the turn ends", () => {
    const items = [say("intro"), tool("a"), tool("b")];
    expect(fold(items, false)).toEqual(["a:intro", "g:c:a"]);
    expect(fold(items, true)).toEqual(["step(a:intro,g:c:a)"]);
  });

  it("never folds a running call or a lone call, and folds failures with the rest", () => {
    expect(fold([tool("a"), tool("b", "running"), say("answer")])).toEqual(["g:c:a", "a:answer"]);
    expect(fold([tool("a"), say("answer")])).toEqual(["c:a", "a:answer"]);
    expect(fold([tool("a"), tool("b", "error"), say("answer")])).toEqual(["step(g:c:a)", "a:answer"]);
  });

  it("leaves structured prose on the run even when more work follows", () => {
    expect(fold([tool("a"), tool("b"), say("table"), tool("c"), tool("d"), say("answer")])).toEqual([
      "step(g:c:a)",
      "a:table",
      "step(g:c:c)",
      "a:answer",
    ]);
  });

  it("ends a step at a card or notice, which stays on the run", () => {
    const notice: Item = { type: "notice", key: "n:1", level: "info", code: "x", text: "Note" };
    expect(fold([tool("a"), tool("b"), notice, tool("c")])).toEqual(["step(g:c:a)", "n:1", "c:c"]);
  });

  it("folds nothing while the turn is still going, so the work stays in view", () => {
    const items = [tool("a"), tool("b"), say("update"), tool("c"), tool("d"), say("table"), tool("e")];
    expect(fold(items, false)).toEqual(["g:c:a", "a:update", "g:c:c", "a:table", "c:e"]);
  });
});

describe("a permission mode change", () => {
  it("says when Director changed it, why, and that the person allowed it", () => {
    const store = new TranscriptStore();
    store.apply([
      ev("job.permission_mode", {
        from: "ask",
        to: "always",
        label: "Always allow",
        by: { type: "person", id: "usr_sam" },
        byName: "Sam Rivera",
        applies: "now",
        director: { jobId: "job_director", reason: "It runs the same check on 40 pages." },
        confirmRequestId: "apr_1",
      }),
    ]);
    const item = store.getSnapshot().items.at(-1);
    expect(item).toMatchObject({
      note: { summary: "Permission mode changed to Always allow by Sam Rivera, via Director." },
    });
    const details = item?.type === "systemNote" ? item.note.details : "";
    expect(details).toContain("Reason: It runs the same check on 40 pages.");
    expect(details).toContain("Allowed on a card in Director chat");
    expect(details).not.toContain("apr_1");
  });

  it("says who changed it to what, and keeps the job's current mode", () => {
    const store = new TranscriptStore();
    store.apply([
      ev("job.permission_mode", {
        from: "approve",
        to: "auto",
        label: "Automatic",
        by: { type: "person", id: "usr_sam" },
        byName: "Sam Rivera",
        applies: "next_turn",
      }),
    ]);
    const snap = store.getSnapshot();
    expect(snap.permissionMode).toBe("auto");
    expect(snap.items.at(-1)).toMatchObject({
      type: "systemNote",
      note: {
        kind: "permission.changed",
        summary: "Permission mode changed to Automatic by Sam Rivera, from the next turn.",
      },
    });
  });

  it("opens to the modes by name, not the event's internal values", () => {
    const store = new TranscriptStore();
    store.apply([
      ev("job.permission_mode", {
        from: "untrusted",
        to: "never",
        label: "Always allow",
        fromLabel: "Ask first",
        by: { type: "person", id: "usr_sam" },
        byName: "Sam Rivera",
        applies: "next_turn",
      }),
    ]);
    const item = store.getSnapshot().items.at(-1);
    const details = item?.type === "systemNote" ? item.note.details : undefined;
    expect(details).toBe(
      "From: Ask first\nTo: Always allow\nChanged by: Sam Rivera\nApplies: from the next turn",
    );
    expect(details).not.toMatch(/untrusted|usr_sam|"to"/);
  });
});

describe("background tasks in the snapshot", () => {
  it("keeps the latest report of each task, with when it started and ended, out of the transcript", () => {
    n = 0;
    const store = new TranscriptStore();
    const report = (status: "running" | "done", at: string, extra: Record<string, unknown> = {}) => ({
      ...ev("task.updated", { taskId: "b1", kind: "shell", title: "npm run watch", status, ...extra }),
      at,
    });
    store.apply([
      report("running", "2026-11-03T10:00:00.000Z", { callId: "c1", command: "npm run watch" }) as JobEvent,
    ]);
    expect(store.getSnapshot().tasks.b1).toEqual({
      taskId: "b1",
      kind: "shell",
      title: "npm run watch",
      status: "running",
      callId: "c1",
      command: "npm run watch",
      startedAt: "2026-11-03T10:00:00.000Z",
    });
    store.apply([report("done", "2026-11-03T10:05:00.000Z") as JobEvent]);
    expect(store.getSnapshot().tasks.b1).toMatchObject({
      status: "done",
      callId: "c1",
      startedAt: "2026-11-03T10:00:00.000Z",
      endedAt: "2026-11-03T10:05:00.000Z",
    });
    expect(store.getSnapshot().items).toEqual([]);
  });
});

describe("suggested replies", () => {
  const inTurn = (e: JobEvent, turnId: string): JobEvent => ({ ...e, turnId }) as JobEvent;
  const turn = (turnId: string) => [
    inTurn(ev("turn.started", { by: { type: "person", id: "usr_sam" }, messageId: `m_${turnId}` }), turnId),
    inTurn(ev("message.user", { messageId: `m_${turnId}`, text: "Fix the parser", attachments: [] }), turnId),
    inTurn(ev("message.assistant", { messageId: `a_${turnId}`, text: "Fixed." }), turnId),
    inTurn(ev("turn.ended", { outcome: "done" }), turnId),
  ];
  const suggest = (turnId: string, ...suggestions: string[]) =>
    inTurn(ev("turn.suggestions", { suggestions }), turnId);

  it("keeps the harness's suggestions for the turn that just ended", () => {
    n = 0;
    const { snapshot } = buildTranscript([...turn("trn_1"), suggest("trn_1", "Now add tests", "Explain it")]);
    expect(snapshot.suggestions).toEqual({
      key: "trn_1:5",
      turnId: "trn_1",
      items: ["Now add tests", "Explain it"],
    });
    // Not a message: nothing is added to the transcript.
    expect(snapshot.items.map((i) => i.type)).toEqual(["user", "assistant"]);
  });

  it("drops them once the job moves on: another turn, a message or a question", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([...turn("trn_1"), suggest("trn_1", "Now add tests")]);
    expect(store.getSnapshot().suggestions).not.toBeNull();
    store.apply([ev("turn.started", { by: { type: "person", id: "usr_sam" }, messageId: "m2" })]);
    expect(store.getSnapshot().suggestions).toBeNull();

    n = 0;
    const other = new TranscriptStore();
    other.apply([...turn("trn_1"), suggest("trn_1", "Now add tests")]);
    other.apply([ev("message.assistant", { messageId: "late", text: "One more thing." })]);
    expect(other.getSnapshot().suggestions).toBeNull();

    n = 0;
    const asked = new TranscriptStore();
    asked.apply([...turn("trn_1"), suggest("trn_1", "Now add tests")]);
    asked.apply([ev("question.asked", { questionId: "q1", text: "Which file?", allowFreeText: true })]);
    expect(asked.getSnapshot().suggestions).toBeNull();
  });

  it("ignores a suggestion that arrives once the next turn is running", () => {
    n = 0;
    const events = [...turn("trn_1")];
    events.push(
      inTurn(ev("turn.started", { by: { type: "person", id: "usr_sam" }, messageId: "m2" }), "trn_2"),
      suggest("trn_1", "Too late"),
    );
    expect(buildTranscript(events).snapshot.suggestions).toBeNull();
  });
});

describe("a transcript started again from more of its history", () => {
  it("rebuilds from older events, keeps its subscribers and tells them once", () => {
    n = 0;
    const older = [
      ev("message.user", { messageId: "u1", text: "First", attachments: [] }),
      ev("message.assistant", { messageId: "m1", text: "One" }),
    ];
    const latest = [
      ev("message.user", { messageId: "u2", text: "Second", attachments: [] }),
      ev("message.assistant", { messageId: "m2", text: "Two" }),
    ];
    const store = new TranscriptStore();
    const earlier = {
      turns: 1,
      workedMs: 1000,
      inputTokens: 5,
      outputTokens: 2,
      cachedInputTokens: 0,
      costUsd: null,
    };
    store.reset(latest, earlier);
    expect(store.getSnapshot().earlier).toEqual(earlier);
    const changed = vi.fn();
    const text = vi.fn();
    store.subscribe(changed);
    store.subscribeText("a:m2", text);
    store.reset([...older, ...latest]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(text).toHaveBeenCalled();
    expect(store.getSnapshot().items.map((i) => i.key)).toEqual(["u:u1", "a:m1", "u:u2", "a:m2"]);
    expect(store.getSnapshot().earlier).toBeNull();
    expect(store.getText("a:m1")).toBe("One");
  });

  it("marks a call whose events the first load shortened, with their seqs", () => {
    n = 0;
    const store = new TranscriptStore();
    store.apply([
      start("c1", "execute"),
      { ...ev("tool.output", { callId: "c1", text: "cut…" }), trimmed: true },
      ev("tool.ended", { callId: "c1", status: "ok" }),
    ]);
    const call = store.getSnapshot().items[0];
    expect(call?.type === "tool" && call.trimmed).toEqual([2]);
  });
});

it("groups unknown items by type across messages and preserves a stable row and raw details", () => {
  const store = new TranscriptStore();
  const data = {
    level: "info" as const,
    code: "unmapped_event",
    text: "Codex activity: futureItem",
    itemType: "futureItem",
    raw: '{"id":"one"}',
  };
  store.apply([ev("notice", data)]);
  const first = store.getSnapshot().items[0];
  store.apply([
    ev("message.assistant", { messageId: "between", text: "Progress" }),
    ev("notice", { ...data, raw: '{"id":"two"}' }),
  ]);
  const rows = store.getSnapshot().items.filter((i) => i.type === "notice");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ key: first?.key, count: 2, raw: '{"id":"two"}' });
});

it("updates one stable agent row across lifecycle and lets it outlive the parent turn", () => {
  const store = new TranscriptStore();
  const data = {
    callId: "agent:billing",
    name: "agent.activity",
    title: "Sub-agent: Research billing rules",
    category: "other" as const,
    input: {},
    childJobId: "job_billing",
  };
  store.apply([ev("tool.started", data), ev("turn.ended", { outcome: "done" })]);
  expect(store.getSnapshot().items.find((i) => i.type === "tool")).toMatchObject({ status: "running" });
  store.apply([ev("tool.started", data), ev("tool.ended", { callId: data.callId, status: "error" })]);
  const rows = store.getSnapshot().items.filter((i) => i.type === "tool");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: "error", childJobId: "job_billing" });
});

it("collapses old repeated Claude warnings and updates account/window notices in place", () => {
  const store = new TranscriptStore();
  const old = {
    level: "info" as const,
    code: "rate_limit",
    text: "Claude Code is close to its usage limit.",
  };
  store.apply(Array.from({ length: 20 }, () => ev("notice", old)));
  const warning = {
    level: "warning" as const,
    code: "usage_limit_account_session_reset",
    text: "Session usage at 90%, resets 21:00",
  };
  store.apply([
    ev("notice", warning),
    ev("message.assistant", { messageId: "m", text: "Working" }),
    ev("notice", { ...warning, text: "Session usage at 92%, resets 21:00" }),
  ]);
  const notices = store.getSnapshot().items.filter((i) => i.type === "notice");
  expect(notices).toHaveLength(2);
  expect(notices[1]).toMatchObject({ text: "Session usage at 92%, resets 21:00" });
  store.apply([ev("notice", { ...warning, code: "usage_limit_account_week_reset" })]);
  expect(store.getSnapshot().items.filter((i) => i.type === "notice")).toHaveLength(3);
});

it("groups consecutive system notes and suppresses stable-marker echoes across updates", async () => {
  const { injectSystemNote } = await import("@turnpanel/api");
  const store = new TranscriptStore();
  const note = {
    noteId: "n1",
    kind: "github.changed",
    summary: "GitHub connection updated",
    agentText: "Check github_status",
  };
  store.apply([ev("system.note", note)]);
  store.apply([
    ev("message.user", { messageId: "echo", text: injectSystemNote(note), attachments: [] }),
    ev("system.note", { ...note, noteId: "n2" }),
  ]);
  expect(store.getSnapshot().items).toMatchObject([{ type: "systemNote", count: 2, noteIds: ["n1", "n2"] }]);
  store.apply([
    ev("message.assistant", { messageId: "a", text: "Working" }),
    ev("system.note", { ...note, noteId: "n3" }),
  ]);
  expect(store.getSnapshot().items.filter((i) => i.type === "systemNote")).toHaveLength(2);
});

it("shows old system injections as status rows and preserves a person's surrounding words", () => {
  const store = new TranscriptStore();
  store.apply([
    ev("message.user", {
      messageId: "old",
      text: "[System: GitHub connection changed. Check github_status.]",
      attachments: [],
    }),
    ev("message.user", { messageId: "person", text: "Explain [System: hello]", attachments: [] }),
  ]);
  expect(store.getSnapshot().items).toMatchObject([
    { type: "systemNote", note: { summary: "GitHub connection updated" } },
    { type: "user", text: "Explain [System: hello]" },
  ]);
});

it("groups consecutive helper completions and replaces repeated reports from the same helper", () => {
  const store = new TranscriptStore();
  const helper = {
    jobId: "helper_a",
    title: "Research billing",
    harness: "pi",
    event: "completed" as const,
    status: "idle" as const,
    summary: "Done",
    wake: true,
  };
  store.apply([
    ev("notice", { level: "info", code: "helper_finished", text: "Done", helper }),
    ev("notice", {
      level: "info",
      code: "helper_finished",
      text: "Done",
      helper: { ...helper, jobId: "helper_b", title: "Check invoices" },
    }),
    ev("notice", { level: "info", code: "helper_finished", text: "Done", helper }),
  ]);
  const row = store.getSnapshot().items[0];
  expect(store.getSnapshot().items).toHaveLength(1);
  expect(row).toMatchObject({ type: "helper", reports: [{ jobId: "helper_a" }, { jobId: "helper_b" }] });
});

it("shows an unrelated legacy helper status even after earlier helper reports", () => {
  const store = new TranscriptStore();
  const helper = {
    jobId: "old_helper",
    title: "Old report",
    harness: "pi",
    event: "completed" as const,
    status: "idle" as const,
    summary: "Done",
    wake: true,
  };
  store.apply([
    ev("notice", { code: "helper_finished", level: "info", text: "Done", helper }),
    ev("message.assistant", { messageId: "between", text: "Next task" }),
    ev("message.user", {
      messageId: "legacy",
      text: "[System: helper status]\nA different helper resumed.",
      attachments: [],
    }),
  ]);
  expect(store.getSnapshot().items.at(-1)).toMatchObject({
    type: "systemNote",
    note: { kind: "helper.reported" },
  });
});

it("keeps distinct answers inside a helper group while replacing identical repeats", () => {
  const store = new TranscriptStore();
  const helper = {
    jobId: "helper",
    title: "Check invoices",
    harness: "pi",
    event: "completed" as const,
    status: "idle" as const,
    summary: "First pass",
    result: "First result",
    wake: true,
  };
  store.apply([
    ev("notice", { code: "helper_finished", level: "info", text: "Done", helper }),
    ev("notice", {
      code: "helper_finished",
      level: "info",
      text: "Done",
      helper: { ...helper, summary: "Second pass", result: "Second result" },
    }),
  ]);
  expect(store.getSnapshot().items[0]).toMatchObject({
    type: "helper",
    reports: [{ result: "First result" }, { result: "Second result" }],
  });
});

it("gives native account and permission events grouped system rows with timestamps", () => {
  const store = new TranscriptStore();
  const mode = {
    to: "ask",
    label: "Ask first",
    by: { type: "person" as const, id: "usr_sam" },
    applies: "now" as const,
  };
  store.apply([
    ev("job.permission_mode", mode),
    ev("job.permission_mode", { ...mode, to: "allow", label: "Never ask" }),
    ev("notice", { code: "account_switched", level: "info", text: "Switched to account B" }),
    ev("notice", { code: "account_switched", level: "info", text: "Switched to account C" }),
  ]);
  expect(store.getSnapshot().items).toMatchObject([
    { type: "systemNote", count: 2, at: "2026-10-20T09:00:00.000Z", note: { kind: "permission.changed" } },
    {
      type: "systemNote",
      count: 2,
      at: "2026-10-20T09:00:00.000Z",
      note: { kind: "account.switched", summary: "Switched to account C" },
    },
  ]);
});

describe("answers from the person's Director", () => {
  it("keeps the mark and reason on the approval and the question", () => {
    const director = { jobId: "job_director", reason: "It only reads the build folder." };
    const by = { type: "person", id: "usr_1" } as const;
    const store = new TranscriptStore();
    store.apply([
      ev("approval.requested", {
        approvalId: "ap1",
        title: "Run rm",
        detail: "rm -rf build",
        options: [{ id: "o1", label: "Allow once", kind: "allow_once" }],
      }),
      ev("approval.resolved", { approvalId: "ap1", optionId: "o1", by, director }),
      ev("question.asked", { questionId: "q1", text: "Which folder?", allowFreeText: true }),
      ev("question.answered", { questionId: "q1", answer: "drafts", by, director }),
    ]);
    const items = store.getSnapshot().items;
    expect(items.find((i) => i.type === "approval")).toMatchObject({ resolved: { director } });
    expect(items.find((i) => i.type === "question")).toMatchObject({ resolved: { director } });
  });
});
