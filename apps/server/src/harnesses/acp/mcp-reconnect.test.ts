import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import type { HarnessEvent, HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter } from "./acp-adapter.js";
import { type AcpScript, FakeAcpLauncher, type FakeAcpProcess } from "./fake-acp-agent.js";
import { mcpServerFailure, reconnectResult } from "./mcp-reconnect.js";

// Ticket #199: Claude Code gives up on an MCP server that doesn't answer in the first seconds of its start, and
// claude-agent-acp then says once that it "failed to start". The adapter reconnects it with `/mcp reconnect`, out of
// the job's sight, and shows what came of it. The fake agent speaks real ACP, with claude-agent-acp's texts.

const claude = findHarness("claude-code") as HarnessCatalogueEntry;
const logs: string[] = [];
const claudeAcp = new AcpAdapter({
  entry: claude,
  command: ["claude-agent-acp"],
  harnessExecutable: "claude",
  killAfterMs: 500,
  log: (line) => logs.push(line),
});
const turn = { turnId: "trn_1", messageId: "msg_1" };

function launchFor(launcher: FakeAcpLauncher): JobLaunch {
  return {
    spaceId: "spc_test",
    jobId: "job_test",
    user: "m-sam",
    workdir: "/work",
    permissionMode: "default",
    env: {},
    files: [],
    mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_test", token: "tp_job_secret" },
    launcher,
    home: "/home/m-sam",
  };
}

async function collect(
  session: HarnessSession,
  until: (events: HarnessEvent[]) => boolean,
  events: HarnessEvent[] = [],
): Promise<HarnessEvent[]> {
  const iterator = session.events[Symbol.asyncIterator]();
  while (!until(events)) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value);
  }
  return events;
}

const ended = (n: number) => (events: HarnessEvent[]) =>
  events.filter((e) => e.kind === "turn.ended").length >= n;
const notices = (events: HarnessEvent[]) =>
  events.flatMap((e) => (e.kind === "notice" ? [`${e.data.code}: ${e.data.text}`] : []));
const said = (events: HarnessEvent[]) =>
  events.flatMap((e) => (e.kind === "message.assistant" ? [e.data.text] : []));
const prompts = (p: FakeAcpProcess) =>
  p.of("session/prompt").map((x) => ((x.prompt as { text: string }[])[0]?.text ?? "").trim());

const FAILED_NOTICE = {
  sessionUpdate: "notice",
  severity: "warning",
  title: 'MCP server "turnpanel" failed to start',
  description: "Its tools are unavailable in this session. Run /mcp for the error.",
};
const REFUSED = "connect ECONNREFUSED 192.168.127.254:80";

/**
 * claude-agent-acp with TurnPanel's server down as Claude Code started: the first prompt's `system/init` says so (a
 * notice, or with `transcript` the transcript line a client without notices gets), and `/mcp reconnect turnpanel`
 * fails `failures` times before it works. `outputFirst` has the prompt show work before the notice comes.
 */
function claudeWithMcpDown(o: { failures?: number; transcript?: boolean; outputFirst?: boolean } = {}) {
  let failures = o.failures ?? 0;
  let connected = false;
  let reported = false;
  let cancelled: (() => void) | undefined;
  const script: AcpScript = {
    newSession: () => ({ sessionId: "sess_1" }),
    cancel: () => cancelled?.(),
    prompt: async (params, agent) => {
      const text = ((params.prompt as { text: string }[])[0]?.text ?? "").trim();
      const send = (update: Record<string, unknown>) =>
        agent.client.notify("session/update", { sessionId: "sess_1", update });
      const chunk = (t: string, meta?: Record<string, unknown>) =>
        send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t }, ...meta });
      if (text === "/mcp reconnect turnpanel") {
        if (failures > 0) {
          failures--;
          await chunk(
            `- Couldn't reconnect \`turnpanel\`: ${REFUSED}\n\n**MCP servers:** 1 (1 failed)\n\n**Failed**\n- \`turnpanel\`: ${REFUSED}`,
          );
        } else {
          connected = true;
          await chunk(
            "- Reconnected `turnpanel`\n\n**MCP servers:** 1 (1 connected)\n\n**Connected**\n- `turnpanel`: 40 tools",
          );
        }
        return { stopReason: "end_turn" };
      }
      if (o.outputFirst) await chunk("Working on it. ");
      if (!connected && !reported) {
        reported = true;
        const wasCancelled = new Promise<void>((resolve) => {
          cancelled = resolve;
        });
        if (o.transcript)
          await chunk(
            '\n\n> **MCP server "turnpanel" failed to start:** Its tools are unavailable in this session. Run /mcp for the error.\n\n',
            { _meta: { claudeCode: { kind: "mcpServerStatus", server: "turnpanel", status: "failed" } } },
          );
        else await send(FAILED_NOTICE);
        const outcome = await Promise.race([
          wasCancelled.then(() => "cancelled" as const),
          new Promise<"on">((resolve) => setTimeout(() => resolve("on"), 300)),
        ]);
        cancelled = undefined;
        if (outcome === "cancelled") return { stopReason: "cancelled" };
      }
      await chunk(connected ? "With TurnPanel's tools." : "Without TurnPanel's tools.");
      return { stopReason: "end_turn" };
    },
  };
  return script;
}

describe("TurnPanel's MCP server not connecting in Claude Code", () => {
  it("advertises notices, so claude-agent-acp says so in a notice and not in the transcript", async () => {
    const launcher = new FakeAcpLauncher(claudeWithMcpDown());
    const session = await claudeAcp.start(launchFor(launcher));
    const process = launcher.processes[0] as FakeAcpProcess;
    expect(process.of("initialize")[0]).toMatchObject({
      clientCapabilities: { session: { compaction: {}, notices: {} } },
    });
    await session.close();
  });

  it("cancels a prompt that hasn't shown anything, reconnects out of sight, and sends it again in the same turn", async () => {
    logs.length = 0;
    const launcher = new FakeAcpLauncher(claudeWithMcpDown());
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Fix ticket 12", attachments: [] }, turn);
    const events = await collect(session, ended(1));
    const process = launcher.processes[0] as FakeAcpProcess;
    expect(prompts(process)).toEqual(["Fix ticket 12", "/mcp reconnect turnpanel", "Fix ticket 12"]);
    expect(process.of("session/cancel")).toHaveLength(1);
    // The whole turn has the tools, and nothing of the reconnect reaches the job.
    expect(said(events)).toEqual(["With TurnPanel's tools."]);
    expect(events.filter((e) => e.kind === "turn.ended").map((e) => e.data)).toEqual([{ outcome: "done" }]);
    expect(notices(events)).toEqual([
      `mcp_unavailable: TurnPanel's tools aren't connected in this Claude Code session (MCP server "turnpanel" failed to start: Its tools are unavailable in this session. Run /mcp for the error.). Reconnecting them.`,
      "mcp_reconnected: TurnPanel's tools are connected again.",
    ]);
    expect(logs.join("\n")).toContain("reconnected TurnPanel's MCP server in job job_test after 1 try");
    await session.close();
  });

  it("reads the transcript line of a client without notices the same way, and doesn't show it as the reply", async () => {
    const launcher = new FakeAcpLauncher(claudeWithMcpDown({ transcript: true }));
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Fix ticket 12", attachments: [] }, turn);
    const events = await collect(session, ended(1));
    expect(said(events)).toEqual(["With TurnPanel's tools."]);
    expect(notices(events)[0]).toMatch(/^mcp_unavailable: .*MCP server "turnpanel" failed to start/);
  });

  it("lets a prompt that has shown work finish, then reconnects before the next one", async () => {
    const launcher = new FakeAcpLauncher(claudeWithMcpDown({ outputFirst: true }));
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Fix ticket 12", attachments: [] }, turn);
    const events = await collect(session, ended(1));
    expect(said(events)).toEqual(["Working on it. Without TurnPanel's tools."]);
    await session.send({ text: "Go on", attachments: [] }, { turnId: "trn_2", messageId: "msg_2" });
    await collect(session, ended(2), events);
    const process = launcher.processes[0] as FakeAcpProcess;
    expect(process.of("session/cancel")).toHaveLength(0);
    expect(prompts(process)).toEqual(["Fix ticket 12", "/mcp reconnect turnpanel", "Go on"]);
    expect(said(events).at(-1)).toBe("Working on it. With TurnPanel's tools.");
    expect(notices(events).at(-1)).toBe("mcp_reconnected: TurnPanel's tools are connected again.");
  });

  it("tries three times, then shows and logs the harness's own error, and tries again before the next message", {
    timeout: 20_000,
  }, async () => {
    logs.length = 0;
    const launcher = new FakeAcpLauncher(claudeWithMcpDown({ failures: 3 }));
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Fix ticket 12", attachments: [] }, turn);
    const events = await collect(session, ended(1));
    const process = launcher.processes[0] as FakeAcpProcess;
    expect(prompts(process)).toEqual([
      "Fix ticket 12",
      "/mcp reconnect turnpanel",
      "/mcp reconnect turnpanel",
      "/mcp reconnect turnpanel",
      "Fix ticket 12",
    ]);
    expect(said(events)).toEqual(["Without TurnPanel's tools."]);
    expect(notices(events)[1]).toBe(
      `mcp_unavailable: TurnPanel's tools couldn't be reconnected: ${REFUSED} TurnPanel tries again before the next message.`,
    );
    expect(logs.filter((l) => l.includes(REFUSED))).toHaveLength(3);
    // The fourth try, before the next message, works.
    await session.send({ text: "Go on", attachments: [] }, { turnId: "trn_2", messageId: "msg_2" });
    await collect(session, ended(2), events);
    expect(prompts(process).slice(-2)).toEqual(["/mcp reconnect turnpanel", "Go on"]);
    expect(said(events).at(-1)).toBe("With TurnPanel's tools.");
    expect(notices(events).at(-1)).toBe("mcp_reconnected: TurnPanel's tools are connected again.");
  });
});

describe("reading claude-agent-acp's MCP texts", () => {
  it("knows TurnPanel's server failing from another server's, in a notice or a marked transcript line", () => {
    expect(mcpServerFailure(FAILED_NOTICE)).toContain('MCP server "turnpanel" failed to start');
    expect(
      mcpServerFailure({ ...FAILED_NOTICE, title: 'MCP server "github" failed to start' }),
    ).toBeUndefined();
    expect(
      mcpServerFailure({
        sessionUpdate: "notice",
        severity: "info",
        title: 'MCP server "turnpanel" needs authentication',
      }),
    ).toBe('MCP server "turnpanel" needs authentication');
    expect(
      mcpServerFailure({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: '\n\n> **MCP server "turnpanel" failed to start:** Its tools...\n\n' },
        _meta: { claudeCode: { kind: "mcpServerStatus", server: "turnpanel", status: "failed" } },
      }),
    ).toBe('MCP server "turnpanel" failed to start: Its tools...');
    expect(
      mcpServerFailure({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }),
    ).toBeUndefined();
  });

  it("reads a reconnect's outcome, with the server's error unescaped", () => {
    expect(reconnectResult("- Reconnected `turnpanel`\n\n**MCP servers:** 1 (1 connected)")).toEqual({
      ok: true,
    });
    expect(reconnectResult("- Couldn't reconnect `turnpanel`: HTTP 401 \\(Unauthorized\\)")).toEqual({
      ok: false,
      error: "HTTP 401 (Unauthorized)",
    });
    // The list's error when the line has none.
    expect(
      reconnectResult(
        "- Couldn't reconnect `turnpanel`\n\n**MCP servers:** 1 (1 failed)\n\n**Failed**\n- `turnpanel`: The request timed out.",
      ),
    ).toEqual({ ok: false, error: "The request timed out." });
    expect(reconnectResult("")).toEqual({ ok: false, error: "The harness gave no answer." });
  });
});
