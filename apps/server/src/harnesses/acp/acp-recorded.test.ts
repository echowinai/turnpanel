import { readFileSync } from "node:fs";
import type { JobEventDraft } from "@turnpanel/api";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import type { HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter } from "./acp-adapter.js";
import { type AcpScript, FakeAcpLauncher } from "./fake-acp-agent.js";

// The fixtures are the frames `opencode acp` 1.19.4 sent while a real OpenCode ran a turn against a
// scripted fake model: a plain reply, a bash call that was approved, and one that was rejected. They
// are replayed here through a fake agent that sends exactly those frames, so the adapter and the
// mapper meet real OpenCode traffic: `rawInput` that grows, a title that changes, an approval whose
// options include "always", and token usage on the prompt response.

type Frame = {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
};

function frames(name: string): Frame[] {
  return readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Frame);
}

/** An agent that plays back what OpenCode said between the prompt and its answer. */
function replay(name: string): AcpScript {
  const all = frames(name);
  const session = all.find((f) => f.id === 2)?.result as Record<string, unknown>;
  const rest = all.filter((f) => f.id !== 1 && f.id !== 2);
  return {
    newSession: () => session,
    prompt: async (_params, agent) => {
      for (const f of rest) {
        if (f.method === "session/update") {
          await agent.client.notify("session/update", { ...f.params, sessionId: "ses_demo" });
        } else if (f.method === "session/request_permission") {
          await agent.client.request("session/request_permission", { ...f.params, sessionId: "ses_demo" });
        } else if (f.result?.stopReason) {
          return f.result;
        }
      }
      return { stopReason: "end_turn" };
    },
  };
}

const opencode = findHarness("opencode") as HarnessCatalogueEntry;
const adapter = new AcpAdapter({ entry: opencode, command: ["opencode"], killAfterMs: 500 });
const job = (launcher: FakeAcpLauncher): JobLaunch => ({
  spaceId: "spc_test",
  jobId: "job_test",
  user: "m-sam",
  workdir: "/work",
  permissionMode: "ask",
  env: {},
  files: [],
  mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_test", token: "tp_job_secret" },
  launcher,
  home: "/home/m-sam",
});

async function collect(session: HarnessSession, until: (events: JobEventDraft[]) => boolean) {
  const events: JobEventDraft[] = [];
  const iterator = session.events[Symbol.asyncIterator]();
  while (!until(events)) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value as JobEventDraft);
  }
  return events;
}

const only = <K extends JobEventDraft["kind"]>(drafts: JobEventDraft[], kind: K) =>
  drafts.filter((d): d is Extract<JobEventDraft, { kind: K }> => d.kind === kind);
const turn = { turnId: "trn_1", messageId: "msg_1" };
const has = (kind: string) => (events: JobEventDraft[]) => events.some((e) => e.kind === kind);

describe("OpenCode, recorded", () => {
  it("maps a plain reply, with the tokens OpenCode reports on the prompt response", async () => {
    const launcher = new FakeAcpLauncher(replay("opencode-text"));
    const session = await adapter.start(job(launcher));
    await session.send({ text: "say hi", attachments: [] }, turn);
    const events = await collect(session, has("turn.ended"));
    expect(events.map((e) => e.kind)).toEqual([
      "commands.available",
      "message.delta",
      "message.delta",
      "message.assistant",
      "usage",
      "turn.ended",
    ]);
    // OpenCode's own commands, from its `available_commands_update` (harnesses.md section 10).
    expect(only(events, "commands.available")[0]?.data.commands).toEqual([
      { name: "customize-opencode", description: "(trimmed)", source: "harness" },
      { name: "init", description: "(trimmed)", source: "harness" },
    ]);
    expect(only(events, "message.assistant")[0]?.data.text).toBe("Hello from the fake model.");
    expect(only(events, "usage")[0]?.data).toEqual({ inputTokens: 40, outputTokens: 8, source: "harness" });
    await session.close();
  });

  it("maps an approved bash call, announcing it once with its real input and title", async () => {
    const launcher = new FakeAcpLauncher(replay("opencode-tool-approved"));
    const session = await adapter.start(job(launcher));
    await session.send({ text: "make a note", attachments: [] }, turn);
    const asked = await collect(session, has("approval.requested"));
    const approval = only(asked, "approval.requested")[0]?.data;
    // OpenCode's first frame said `bash` with only a working folder; what people see is what it settled on.
    expect(only(asked, "tool.started")).toHaveLength(1);
    expect(only(asked, "tool.started")[0]?.data).toMatchObject({
      callId: "call_1",
      title: "touch note.txt && echo ok",
      category: "execute",
      input: { command: "touch note.txt && echo ok", description: "Make a note" },
    });
    // OpenCode offered once, always and reject; "always" stays out of the job.
    expect(approval?.options.map((o) => o.id)).toEqual(["once", "reject"]);
    await session.respond(approval?.approvalId ?? "", { kind: "approval", optionId: "once" });
    const rest = await collect(session, has("turn.ended"));
    expect(only(rest, "tool.output")[0]?.data).toEqual({ callId: "call_1", text: "ok\n" });
    expect(only(rest, "tool.ended")[0]?.data).toEqual({ callId: "call_1", status: "ok" });
    expect(only(rest, "message.assistant")[0]?.data.text).toBe("All finished.");
    expect(only(rest, "usage")[0]?.data).toMatchObject({ inputTokens: 60, outputTokens: 5 });
    expect(only(rest, "turn.ended")[0]?.data).toEqual({ outcome: "done" });
    await session.close();
  });

  it("ends a rejected call cancelled", async () => {
    const launcher = new FakeAcpLauncher(replay("opencode-tool-rejected"));
    const session = await adapter.start(job(launcher));
    await session.send({ text: "make a note", attachments: [] }, turn);
    const asked = await collect(session, has("approval.requested"));
    await session.respond(only(asked, "approval.requested")[0]?.data.approvalId ?? "", {
      kind: "approval",
      optionId: "reject",
    });
    const rest = await collect(session, has("turn.ended"));
    expect(only(rest, "tool.ended")[0]?.data.status).toBe("cancelled");
    expect(only(rest, "turn.ended")[0]?.data).toEqual({ outcome: "done" });
    await session.close();
  });
});
