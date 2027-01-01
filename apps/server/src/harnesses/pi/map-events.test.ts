import { readFileSync } from "node:fs";
import type { JobEventDraft } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { categoryOf, MAX_TOOL_OUTPUT_BYTES, PiEventMapper } from "./map-events.js";
import type { PiRecord } from "./rpc.js";

function fixture(name: string): PiRecord[] {
  const text = readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PiRecord);
}

function mapper(): PiEventMapper {
  const counts: Record<string, number> = {};
  return new PiEventMapper({
    newId: (kind) => {
      counts[kind] = (counts[kind] ?? 0) + 1;
      return `${kind}_${counts[kind]}`;
    },
  });
}

function run(name: string, m = mapper()) {
  m.beginTurn("trn_1");
  const drafts: JobEventDraft[] = [];
  const replies: Record<string, unknown>[] = [];
  for (const record of fixture(name)) {
    const r = m.map(record);
    drafts.push(...r.drafts);
    replies.push(...r.replies);
  }
  return { drafts, replies, m };
}

const kinds = (drafts: JobEventDraft[]) => drafts.map((d) => d.kind);
const only = <K extends JobEventDraft["kind"]>(drafts: JobEventDraft[], kind: K) =>
  drafts.filter((d): d is Extract<JobEventDraft, { kind: K }> => d.kind === kind);

describe("categories", () => {
  it("follows the tool name", () => {
    expect(categoryOf("bash")).toBe("execute");
    expect(categoryOf("read")).toBe("read");
    expect(categoryOf("edit")).toBe("edit");
    expect(categoryOf("write")).toBe("edit");
    expect(categoryOf("grep")).toBe("search");
    expect(categoryOf("find")).toBe("search");
    expect(categoryOf("ls")).toBe("search");
    expect(categoryOf("tools_call")).toBe("turnpanel");
    expect(categoryOf("browser_open")).toBe("browser");
    expect(categoryOf("mcp__x__y")).toBe("other");
  });
});

it("identifies progress sent with a tool call", () => {
  const m = mapper();
  m.beginTurn("trn_progress");
  const { drafts } = m.map({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Checking the plan." },
        { type: "toolCall", id: "call_read", name: "read" },
      ],
      stopReason: "toolUse",
    },
  });
  expect(only(drafts, "message.assistant")[0]?.data.phase).toBe("commentary");
});

describe("a text reply", () => {
  const { drafts } = run("text-reply");

  it("streams deltas under one message id, then the final message and usage", () => {
    expect(kinds(drafts)).toEqual([
      "message.delta",
      "message.delta",
      "message.assistant",
      "usage",
      "turn.ended",
    ]);
    const ids = new Set(drafts.flatMap((d) => ("messageId" in d.data ? [d.data.messageId] : [])));
    expect(ids.size).toBe(1);
    expect(only(drafts, "message.assistant")[0]?.data.text).toBe("Hello from the demo model.");
    expect(only(drafts, "message.assistant")[0]?.data.phase).toBe("final");
  });

  it("reports usage without an estimated cost", () => {
    expect(only(drafts, "usage")[0]?.data).toEqual({
      inputTokens: 40,
      outputTokens: 8,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      model: "demo-1",
      source: "harness",
    });
  });

  it("ends the turn at agent_settled, not agent_end", () => {
    const m = mapper();
    m.beginTurn("trn_1");
    expect(m.map({ type: "agent_end", messages: [], willRetry: false }).drafts).toEqual([]);
    expect(m.map({ type: "agent_settled", aborted: false }).drafts).toEqual([
      { kind: "turn.ended", turnId: "trn_1", data: { outcome: "done" } },
    ]);
  });

  it("never forwards the system message or our own user message, and tags events with the turn", () => {
    expect(JSON.stringify(drafts)).not.toContain("do-not-forward");
    expect(drafts.every((d) => d.turnId === "trn_1")).toBe(true);
  });

  it("ignores agent_settled when no turn is running", () => {
    expect(mapper().map({ type: "agent_settled", aborted: false }).drafts).toEqual([]);
  });
});

describe("a bash call held for approval", () => {
  it("announces the tool, then the approval, with a fresh apr id and once-only options", () => {
    const { drafts, m } = run("bash-approved");
    const k = kinds(drafts);
    expect(k.indexOf("tool.started")).toBeLessThan(k.indexOf("approval.requested"));
    const started = only(drafts, "tool.started")[0]?.data;
    expect(started).toMatchObject({
      callId: "call_1",
      name: "bash",
      category: "execute",
      input: { command: "echo hello from bash" },
    });
    const asked = only(drafts, "approval.requested")[0]?.data;
    expect(asked).toMatchObject({
      approvalId: "request_1",
      callId: "call_1",
      title: "Run a command",
      detail: "",
      action: "command",
      command: "echo hello from bash",
      cwd: "/work/demo",
    });
    expect(asked?.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
    expect(m.peekApproval("request_1")).toMatchObject({
      piRequestId: "ui-1",
      allow: "Allow once",
      reject: "Reject",
    });
  });

  it("sends only the new end of cumulative bash output and finishes ok", () => {
    const { drafts } = run("bash-approved");
    expect(only(drafts, "tool.output").map((d) => d.data.text)).toEqual(["hello", " from bash\n"]);
    expect(only(drafts, "tool.ended")[0]?.data).toEqual({ callId: "call_1", status: "ok" });
    expect(kinds(drafts).at(-1)).toBe("turn.ended");
  });

  it("reports a rejected call as cancelled once the adapter says a person rejected it", () => {
    const m = mapper();
    m.beginTurn("trn_1");
    const drafts: JobEventDraft[] = [];
    for (const record of fixture("bash-rejected")) {
      drafts.push(...m.map(record).drafts);
      if (record.type === "extension_ui_request") m.markRejected("call_1");
    }
    expect(only(drafts, "tool.ended")[0]?.data).toMatchObject({ callId: "call_1", status: "cancelled" });
    expect(only(drafts, "message.assistant")[0]?.data.text).toBe("The command printed hello.");
  });

  it("reports a failed call as error with the first line", () => {
    const { drafts } = run("bash-rejected");
    expect(only(drafts, "tool.ended")[0]?.data).toMatchObject({
      status: "error",
      summary: "A person rejected this action in TurnPanel.",
    });
  });
});

describe("large tool output", () => {
  it("emits at most 64 KB and says so in the summary", () => {
    const m = mapper();
    m.beginTurn("trn_1");
    m.map({ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: "yes" } });
    const big = "x".repeat(MAX_TOOL_OUTPUT_BYTES);
    const first = m.map({
      type: "tool_execution_update",
      toolCallId: "c",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: big }] },
    });
    const second = m.map({
      type: "tool_execution_update",
      toolCallId: "c",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: `${big}yyyy` }] },
    });
    const end = m.map({
      type: "tool_execution_end",
      toolCallId: "c",
      toolName: "bash",
      result: { content: [{ type: "text", text: `${big}yyyy` }] },
      isError: false,
    });
    expect(only(first.drafts, "tool.output")[0]?.data.text.length).toBe(MAX_TOOL_OUTPUT_BYTES);
    expect(second.drafts).toEqual([]);
    const ended = only(end.drafts, "tool.ended")[0]?.data;
    expect(ended?.status).toBe("ok");
    expect(ended?.summary).toMatch(/cut to the first 64 KB/);
  });

  it("emits output that only arrives at the end", () => {
    const m = mapper();
    m.map({ type: "tool_execution_start", toolCallId: "c", toolName: "read", args: { path: "a.txt" } });
    const end = m.map({
      type: "tool_execution_end",
      toolCallId: "c",
      toolName: "read",
      result: { content: [{ type: "text", text: "contents" }] },
      isError: false,
    });
    expect(only(end.drafts, "tool.output")[0]?.data.text).toBe("contents");
  });

  it("does not split a multibyte character at the limit", () => {
    const m = mapper();
    m.map({ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: {} });
    const text = "é".repeat(MAX_TOOL_OUTPUT_BYTES);
    const r = m.map({
      type: "tool_execution_update",
      toolCallId: "c",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text }] },
    });
    const out = only(r.drafts, "tool.output")[0]?.data.text ?? "";
    expect(out).toBe("é".repeat(MAX_TOOL_OUTPUT_BYTES / 2));
  });

  it("carries an edit's diff and the file location", () => {
    const m = mapper();
    const start = m.map({
      type: "tool_execution_start",
      toolCallId: "e",
      toolName: "edit",
      args: { path: "src/app.ts" },
    });
    expect(only(start.drafts, "tool.started")[0]?.data).toMatchObject({
      category: "edit",
      locations: [{ path: "src/app.ts" }],
    });
    const end = m.map({
      type: "tool_execution_end",
      toolCallId: "e",
      toolName: "edit",
      result: { content: [{ type: "text", text: "ok" }], details: { diff: "-a\n+b" } },
      isError: false,
    });
    expect(only(end.drafts, "tool.ended")[0]?.data.diff).toEqual([{ path: "src/app.ts", unified: "-a\n+b" }]);
  });
});

describe("failures, retries and stops", () => {
  it("keeps provider login instructions and internal paths out of job events", () => {
    const m = mapper();
    m.beginTurn("trn_1");
    const message = "No API key found. Use /login. See /work/node_modules/example";
    const retry = m.map({ type: "auto_retry_start", errorMessage: message });
    m.map({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: message },
    });
    const end = m.map({ type: "agent_settled" });
    expect(JSON.stringify([retry, end])).not.toMatch(/node_modules|login/);
    expect(only(end.drafts, "turn.ended")[0]?.data).toMatchObject({
      outcome: "failed",
      error: { code: "provider_error", message: expect.stringContaining("Settings") },
    });
  });
  it("notices each retry and fails the turn with the last error", () => {
    const { drafts } = run("provider-error");
    expect(only(drafts, "notice").map((d) => d.data.code)).toEqual(["retrying"]);
    expect(only(drafts, "turn.ended")[0]?.data).toEqual({
      outcome: "failed",
      error: {
        code: "provider_error",
        message: expect.stringContaining("temporarily unavailable"),
        retryable: true,
      },
    });
  });

  it("finishes done when a retry succeeds", () => {
    const { drafts } = run("retry-recovers");
    expect(only(drafts, "notice").map((d) => d.data.code)).toEqual(["retrying"]);
    expect(only(drafts, "turn.ended")[0]?.data).toEqual({ outcome: "done" });
  });

  it("maps an aborted settle to stopped", () => {
    const { drafts } = run("aborted");
    expect(only(drafts, "turn.ended")[0]?.data).toEqual({ outcome: "stopped" });
  });
});

describe("everything else", () => {
  const { drafts, replies } = run("misc");

  it("maps thinking, compaction, the title and notices", () => {
    expect(only(drafts, "thinking.delta").map((d) => d.data.text)).toEqual(["Considering ", "the question."]);
    expect(only(drafts, "thinking")[0]?.data.text).toBe("Considering the question.");
    expect(only(drafts, "job.title")[0]?.data.title).toBe("Plan the demo");
    const notices = only(drafts, "notice").map((d) => [d.data.level, d.data.code]);
    expect(notices).toContainEqual(["info", "compacted"]);
    expect(notices).toContainEqual(["warning", "compaction_failed"]);
    expect(only(drafts, "notice").find((d) => d.data.text === "Heads up")?.data.level).toBe("warning");
  });

  it("names an event it can't map instead of dropping it", () => {
    const unmapped = only(drafts, "notice").find((d) => d.data.code === "unmapped_event");
    expect(unmapped?.data.text).toContain("brand_new_event");
  });

  it("asks other extensions' dialogs as questions instead of cancelling them, and ignores status updates", () => {
    expect(replies).toEqual([]);
    expect(kinds(drafts)).not.toContain("approval.requested");
    expect(only(drafts, "question.asked").map((d) => d.data)).toEqual([
      { questionId: expect.any(String), text: "Name?", allowFreeText: true },
      { questionId: expect.any(String), text: "Plain question", choices: ["a", "b"], allowFreeText: false },
    ]);
  });
});

describe("reasoning blocks", () => {
  const update = (assistantMessageEvent: Record<string, unknown>) =>
    ({ type: "message_update", assistantMessageEvent }) as PiRecord;

  it("records a reasoning block when it ends, once, and keeps routine stream events quiet", () => {
    const m = mapper();
    m.beginTurn("trn_1");
    const drafts: JobEventDraft[] = [];
    const feed = (r: PiRecord) => drafts.push(...m.map(r).drafts);
    feed(update({ type: "start", partial: { role: "assistant", content: [] } }));
    feed(update({ type: "thinking_start", contentIndex: 0 }));
    feed(update({ type: "thinking_delta", contentIndex: 0, delta: "Check the notes." }));
    feed(update({ type: "thinking_end", contentIndex: 0, content: "Check the notes." }));
    // The block reads as finished before the reply streams.
    expect(kinds(drafts)).toEqual(["thinking.delta", "thinking"]);
    feed(update({ type: "text_start", contentIndex: 1 }));
    feed(update({ type: "text_delta", contentIndex: 1, delta: "Take the morning train." }));
    feed(update({ type: "text_end", contentIndex: 1, content: "Take the morning train." }));
    feed(update({ type: "done", reason: "stop" }));
    feed({ type: "bash_execution_update", delta: "ok" } as PiRecord);
    feed({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Check the notes." },
          { type: "text", text: "Take the morning train." },
        ],
        stopReason: "stop",
      },
    } as PiRecord);
    expect(only(drafts, "notice")).toEqual([]);
    expect(only(drafts, "thinking").map((d) => d.data.text)).toEqual(["Check the notes."]);
    expect(only(drafts, "message.assistant")[0]?.data.text).toBe("Take the morning train.");
    const ids = new Set(
      [...only(drafts, "thinking"), ...only(drafts, "message.assistant")].map((d) => d.data.messageId),
    );
    expect(ids.size).toBe(1);
  });

  it("still records reasoning that only arrives with the finished message", () => {
    const m = mapper();
    m.beginTurn("trn_1");
    const { drafts } = m.map({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Quick check." }],
        stopReason: "stop",
      },
    } as PiRecord);
    expect(only(drafts, "thinking").map((d) => d.data.text)).toEqual(["Quick check."]);
  });
});
