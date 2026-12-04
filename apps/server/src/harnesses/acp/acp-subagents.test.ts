import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import type { HarnessEvent, HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter } from "./acp-adapter.js";
import { type AcpScript, DEFAULT_INIT, FakeAcpLauncher, type FakeAcpProcess } from "./fake-acp-agent.js";

// The ACP adapter as it drives a harness through its ACP package, with that harness's own sub-agents as child
// sessions (ACP's sub-agents RFD), steering, and Claude Code's own messages. The fake agent speaks real ACP.

const claude = findHarness("claude-code") as HarnessCatalogueEntry;
const codex = findHarness("codex") as HarnessCatalogueEntry;
const claudeAcp = new AcpAdapter({
  entry: claude,
  command: ["/opt/harnesses/claude-code-acp/node_modules/.bin/claude-agent-acp"],
  harnessExecutable: "/opt/harnesses/claude-code/node_modules/.bin/claude",
  killAfterMs: 500,
});
const codexAcp = new AcpAdapter({
  entry: codex,
  command: ["/opt/harnesses/codex-acp/node_modules/.bin/codex-acp"],
  harnessExecutable: "/opt/harnesses/codex/node_modules/.bin/codex",
  killAfterMs: 500,
});
const turn = { turnId: "trn_1", messageId: "msg_1" };
const ROOT = "sess_root";
const CHILD = "sess_child";

function launchFor(launcher: FakeAcpLauncher, over: Partial<JobLaunch> = {}): JobLaunch {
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
    ...over,
  };
}

/** Reads events until `until` says enough, or the stream ends. */
async function collect(
  session: HarnessSession,
  until: (events: HarnessEvent[]) => boolean,
): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  const iterator = session.events[Symbol.asyncIterator]();
  while (!until(events)) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value);
  }
  return events;
}

const lastOf = (l: FakeAcpLauncher): FakeAcpProcess => l.processes[l.processes.length - 1] as FakeAcpProcess;
const parentEnded = (events: HarnessEvent[]) => events.some((e) => e.kind === "turn.ended" && !e.subagent);
const tagged = (events: HarnessEvent[]) => events.filter((e) => e.subagent);
const untagged = (events: HarnessEvent[]) => events.filter((e) => !e.subagent);

type Send = (update: Record<string, unknown>, sessionId?: string) => Promise<void>;
const sender =
  (agent: Parameters<NonNullable<AcpScript["prompt"]>>[1], root: string): Send =>
  (update, sessionId = root) =>
    agent.client.notify("session/update", { sessionId, update });

/** Claude Code's shape (claude-agent-acp 0.107): the launch's prompt as a message on both sides, linked by id. */
function claudeSubagentTurn(): AcpScript {
  return {
    newSession: () => ({ sessionId: ROOT }),
    prompt: async (_params, agent) => {
      const send = sender(agent, ROOT);
      await send({
        sessionUpdate: "subagent_update",
        sessionId: CHILD,
        title: "Helper",
        description: "general-purpose",
        capabilities: { cancel: {} },
        state: { state: "running" },
      });
      await send({
        sessionUpdate: "session_message",
        messageId: "toolu_agent1",
        senderSessionId: ROOT,
        recipientSessionId: CHILD,
        content: [{ type: "text", text: "Count the files" }],
        recipientMessageId: "toolu_agent1",
      });
      await send(
        {
          sessionUpdate: "session_message",
          messageId: "toolu_agent1",
          senderSessionId: ROOT,
          recipientSessionId: CHILD,
          content: [{ type: "text", text: "Count the files" }],
          senderMessageId: "toolu_agent1",
        },
        CHILD,
      );
      await send(
        {
          sessionUpdate: "config_option_update",
          configOptions: [{ id: "agent", type: "select", currentValue: "general-purpose", options: [] }],
        },
        CHILD,
      );
      await send(
        {
          sessionUpdate: "tool_call",
          toolCallId: "toolu_ls",
          title: "ls",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "ls" },
        },
        CHILD,
      );
      await send(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "toolu_ls",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "a\nb\n" } }],
        },
        CHILD,
      );
      await send(
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "There are two." } },
        CHILD,
      );
      await send({
        sessionUpdate: "subagent_update",
        sessionId: CHILD,
        state: { state: "idle", stopReason: "end_turn" },
      });
      await send({
        sessionUpdate: "session_message",
        messageId: "toolu_agent1:reply",
        senderSessionId: CHILD,
        recipientSessionId: ROOT,
        content: [{ type: "text", text: "There are two." }],
      });
      await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Two files." } });
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 50,
          outputTokens: 18,
          cachedReadTokens: 14,
          cachedWriteTokens: 6,
          totalTokens: 88,
        },
      };
    },
  };
}

describe("starting a harness through its ACP package", () => {
  it("runs the package with the pinned harness, isolated, and advertises sub-agents and compaction", async () => {
    const launcher = new FakeAcpLauncher({ newSession: () => ({ sessionId: ROOT }) });
    const session = await claudeAcp.start(launchFor(launcher));
    const start = launcher.starts[0];
    expect(start?.argv).toEqual(["/opt/harnesses/claude-code-acp/node_modules/.bin/claude-agent-acp"]);
    expect(start?.env).toMatchObject({
      CLAUDE_CODE_EXECUTABLE: "/opt/harnesses/claude-code/node_modules/.bin/claude",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    });
    const process = lastOf(launcher);
    expect(process.of("initialize")[0]).toMatchObject({
      clientCapabilities: { subagents: {}, session: { compaction: {} }, terminal: false },
    });
    // Only the person's own settings and TurnPanel's MCP server, bypass only for a session started in it, and
    // Claude Code's own messages for its background work.
    const created = process.of("session/new")[0] as { _meta: { claudeCode: Record<string, unknown> } };
    expect(created._meta.claudeCode.options).toEqual({
      settingSources: ["user"],
      strictMcpConfig: true,
      allowDangerouslySkipPermissions: false,
    });
    expect(created._meta.claudeCode.emitRawSDKMessages).toContainEqual({ type: "prompt_suggestion" });
    // claude-agent-acp starts in its own default ("auto"); the job's mode is selected explicitly.
    await session.close();
  });

  it("selects the job's mode rather than the package's own default", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({
        sessionId: ROOT,
        modes: {
          currentModeId: "auto",
          availableModes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].map((id) => ({
            id,
            name: id,
          })),
        },
      }),
    });
    const session = await claudeAcp.start(launchFor(launcher, { permissionMode: "acceptEdits" }));
    expect(lastOf(launcher).of("session/set_mode")).toEqual([{ sessionId: ROOT, modeId: "acceptEdits" }]);
    await session.close();
  });

  it("maps Codex's approval policies to codex-acp's modes", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({
        sessionId: ROOT,
        modes: {
          currentModeId: "agent",
          availableModes: ["read-only", "workspace-write", "agent", "agent-full-access"].map((id) => ({
            id,
            name: id,
          })),
        },
      }),
    });
    const session = await codexAcp.start(launchFor(launcher, { permissionMode: "untrusted" }));
    expect(launcher.starts[0]?.env.CODEX_PATH).toBe("/opt/harnesses/codex/node_modules/.bin/codex");
    expect(lastOf(launcher).of("session/set_mode")).toEqual([{ sessionId: ROOT, modeId: "read-only" }]);
    await session.close();
  });

  it("passes a model id the package doesn't list on, for it to resolve", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({
        sessionId: ROOT,
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "opus", name: "Opus" },
            ],
          },
          {
            id: "effort",
            category: "thought_level",
            type: "select",
            currentValue: "medium",
            options: ["low", "medium", "high", "xhigh"].map((value) => ({ value, name: value })),
          },
          { id: "fast", type: "select", currentValue: "off", options: [{ value: "off" }, { value: "on" }] },
          {
            id: "ultracode",
            type: "select",
            currentValue: "off",
            options: [{ value: "off" }, { value: "on" }],
          },
        ],
      }),
    });
    const session = await claudeAcp.start(
      launchFor(launcher, {
        model: "claude-opus-5-5",
        modelOptions: { effort: "ultracode", fastMode: true },
      }),
    );
    const set = lastOf(launcher).of("session/set_config_option");
    expect(set).toEqual([
      { sessionId: ROOT, configId: "model", value: "claude-opus-5-5" },
      { sessionId: ROOT, configId: "fast", value: "on" },
      { sessionId: ROOT, configId: "ultracode", value: "on" },
      { sessionId: ROOT, configId: "effort", value: "xhigh" },
    ]);
    await session.close();
  });

  it("starts Claude Code on the job's model, as launch config, and asks for a new process for one it won't switch to", async () => {
    const opened = (current: string) => ({
      sessionId: ROOT,
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: current,
          options: [
            { value: "default", name: "Default" },
            { value: "opus", name: "Opus 5.5" },
            ...(current.startsWith("claude-") ? [{ value: current, name: current }] : []),
          ],
        },
      ],
    });
    const launcher = new FakeAcpLauncher((start) => ({
      // claude-agent-acp lists the pinned model and starts on it.
      newSession: () => opened(start.env.ANTHROPIC_MODEL ?? "default"),
      setConfig: (p) => {
        if (p.value !== "claude-opus-5-5") {
          throw RequestError.invalidParams(
            undefined,
            `Invalid value for config option model: ${String(p.value)}`,
          );
        }
        return { configOptions: opened("opus").configOptions };
      },
    }));
    const pinned = await claudeAcp.start(
      launchFor(launcher, { model: "claude-opus-4-6", modelOptions: { contextWindow: "1m" } }),
    );
    expect(launcher.starts[0]?.env.ANTHROPIC_MODEL).toBe("claude-opus-4-6[1m]");
    // It started on it: nothing to switch.
    expect(lastOf(launcher).of("session/set_config_option")).toEqual([]);
    await pinned.close();

    const session = await claudeAcp.start(launchFor(launcher));
    expect(launcher.starts[1]?.env).not.toHaveProperty("ANTHROPIC_MODEL");
    expect(await session.setModel?.("claude-opus-5-5")).toBe("now");
    expect(await session.setModel?.("claude-fable-5-2")).toBe("restart");
    await session.close();
  });

  it("says a model the package can't resolve isn't offered, instead of that it didn't start", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({
        sessionId: ROOT,
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "opus", name: "Opus 5.5" },
            ],
          },
        ],
      }),
      setConfig: (p) => {
        throw RequestError.invalidParams(
          undefined,
          `Invalid value for config option model: ${String(p.value)}`,
        );
      },
    });
    await expect(claudeAcp.start(launchFor(launcher, { model: "claude-fable-5-2" }))).rejects.toMatchObject({
      code: "invalid_input",
      message: 'Claude Code doesn\'t offer the model "claude-fable-5-2". Choose one of its own models.',
    });
  });
});

describe("the harness's own sub-agents (subagent_update)", () => {
  it("records a sub-agent's task, calls and messages in its own job, linked to the call that ran it", async () => {
    const launcher = new FakeAcpLauncher(claudeSubagentTurn());
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Have a helper count the files", attachments: [] }, turn);
    const events = await collect(session, parentEnded);

    const child = tagged(events);
    // It opens with the task it was given, said once although both sides of the message came.
    expect(child[0]).toMatchObject({
      kind: "message.user",
      data: { text: "Count the files" },
      subagent: { key: CHILD, callId: "toolu_agent1", title: "Helper" },
    });
    expect(child.filter((e) => e.kind === "message.user")).toHaveLength(1);
    expect(child.map((e) => e.kind)).toEqual([
      "message.user",
      "tool.started",
      "tool.output",
      "tool.ended",
      "message.delta",
      "message.assistant",
      "turn.ended",
    ]);
    expect(child.find((e) => e.kind === "turn.ended")).toMatchObject({ data: { outcome: "done" } });
    // A sub-agent's settings are its parent's: no notice for them.
    expect(child.some((e) => e.kind === "notice")).toBe(false);

    // The parent's row for the call that ran it comes after the sub-agent's first event, so it can link to it.
    const parent = untagged(events);
    const launchAt = events.findIndex((e) => e.kind === "tool.started" && !e.subagent);
    expect(launchAt).toBeGreaterThan(events.indexOf(child[0] as HarnessEvent));
    expect(parent.find((e) => e.kind === "tool.started")).toMatchObject({
      turnId: "trn_1",
      data: { callId: "toolu_agent1", name: "Agent", title: "Helper", input: { prompt: "Count the files" } },
    });
    expect(parent.find((e) => e.kind === "tool.ended")).toMatchObject({
      data: { callId: "toolu_agent1", status: "ok" },
    });
    // Nothing of the sub-agent's reaches the parent's transcript as its own.
    expect(parent.filter((e) => e.kind === "message.assistant").map((e) => e.data)).toEqual([
      expect.objectContaining({ text: "Two files." }),
    ]);
    // Token-split usage from the prompt's answer.
    expect(parent.find((e) => e.kind === "usage")).toMatchObject({
      data: { inputTokens: 50, outputTokens: 18, cachedInputTokens: 14, source: "harness" },
    });
    expect(parent.at(-1)).toMatchObject({ kind: "turn.ended", data: { outcome: "done" } });
    await session.close();
  });

  it("opens a sub-agent whose task Codex doesn't share with a note, not its role or name, and nests its own", async () => {
    const GRANDCHILD = "sess_grandchild";
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        const send = sender(agent, ROOT);
        await send({
          sessionUpdate: "subagent_update",
          sessionId: CHILD,
          capabilities: {},
          description: "Fix the tests",
        });
        await send({ sessionUpdate: "subagent_update", sessionId: CHILD, state: { state: "running" } });
        await send(
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "On it." },
          },
          CHILD,
        );
        await send({ sessionUpdate: "subagent_update", sessionId: GRANDCHILD, title: "worker" }, CHILD);
        await send(
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Deep." } },
          GRANDCHILD,
        );
        await send(
          {
            sessionUpdate: "subagent_update",
            sessionId: GRANDCHILD,
            state: { state: "idle", stopReason: "end_turn" },
          },
          CHILD,
        );
        await send({
          sessionUpdate: "tool_call",
          toolCallId: "call_wait",
          title: "wait",
          kind: "other",
          status: "in_progress",
          rawInput: { receiverThreadIds: ["x"] },
          content: [{ type: "session", sessionId: CHILD }],
        });
        await send({
          sessionUpdate: "subagent_update",
          sessionId: CHILD,
          state: { state: "idle", stopReason: "error", error: { code: -32603, message: "model refused" } },
        });
        await send({ sessionUpdate: "tool_call_update", toolCallId: "call_wait", status: "completed" });
        return { stopReason: "end_turn" };
      },
    });
    const session = await codexAcp.start(launchFor(launcher, { permissionMode: "on-request" }));
    await session.send({ text: "Spawn a helper", attachments: [] }, turn);
    const events = await collect(session, parentEnded);
    const child = events.filter((e) => e.subagent?.key === CHILD);
    // Codex's role ("description") and agent name ("title") are no message: nobody sent them.
    expect(child[0]).toMatchObject({ kind: "notice", data: { code: "subagent_task_hidden" } });
    expect(child.some((e) => e.kind === "message.user")).toBe(false);
    expect(child.at(-1)).toMatchObject({
      kind: "turn.ended",
      data: { outcome: "failed", error: { message: "model refused" } },
    });
    const grandchild = events.filter((e) => e.subagent?.key === GRANDCHILD);
    expect(grandchild[0]).toMatchObject({
      kind: "notice",
      data: { code: "subagent_task_hidden", text: "Codex didn't share the message it sent this sub-agent." },
      subagent: { parentKey: CHILD, title: "worker" },
    });
    expect(grandchild.some((e) => e.kind === "message.user")).toBe(false);
    expect(grandchild.at(-1)).toMatchObject({ kind: "turn.ended", data: { outcome: "done" } });
    // The call that waits on the sub-agent links to it.
    expect(child.find((e) => e.kind === "turn.ended")?.subagent?.callId).toBe("call_wait");
    await session.close();
  });

  it("tags a Codex sub-agent's events with the model its settings name (spawn_agent's `model`)", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        const send = sender(agent, ROOT);
        // codex-acp 2.12's order: announced by name, then its settings on its own session, then its work.
        await send({ sessionUpdate: "subagent_update", sessionId: CHILD, capabilities: {}, title: "Editor" });
        await send(
          {
            sessionUpdate: "config_option_update",
            configOptions: [
              {
                id: "model",
                category: "model",
                type: "select",
                currentValue: "gpt-6.2-astra",
                options: [{ value: "gpt-6.2-astra", name: "6.2 Astra" }],
              },
              {
                id: "reasoning_effort",
                category: "thought_level",
                type: "select",
                currentValue: "low",
                options: [],
              },
            ],
          },
          CHILD,
        );
        await send({ sessionUpdate: "subagent_update", sessionId: CHILD, state: { state: "running" } });
        await send(
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reviewed." } },
          CHILD,
        );
        await send({ sessionUpdate: "subagent_update", sessionId: CHILD, state: { state: "idle" } });
        return { stopReason: "end_turn" };
      },
    });
    const session = await codexAcp.start(launchFor(launcher, { permissionMode: "on-request" }));
    await session.send({ text: "Ask an Astra helper", attachments: [] }, turn);
    const events = await collect(session, parentEnded);
    const child = events.filter((e) => e.subagent?.key === CHILD);
    expect(child.length).toBeGreaterThan(0);
    for (const e of child) expect(e.subagent).toMatchObject({ title: "Editor", model: "gpt-6.2-astra" });
    // Its settings are no change of the job's: no notice for them.
    expect(child.some((e) => e.kind === "notice" && e.data.code === "config_changed")).toBe(false);
    await session.close();
  });

  it("asks the job's people about a sub-agent's call, answers the sub-agent, and settles a refused call", async () => {
    let answer: unknown;
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        const send = sender(agent, ROOT);
        await send({
          sessionUpdate: "subagent_update",
          sessionId: CHILD,
          title: "Helper",
          state: { state: "running" },
        });
        await send(
          {
            sessionUpdate: "tool_call",
            toolCallId: "toolu_rm",
            title: "rm -rf build",
            kind: "execute",
            status: "pending",
            rawInput: { command: "rm -rf build" },
          },
          CHILD,
        );
        answer = await agent.client.request("session/request_permission", {
          sessionId: CHILD,
          toolCall: { toolCallId: "toolu_rm", title: "rm -rf build", kind: "execute" },
          options: [
            { optionId: "allow-once", name: "Yes", kind: "allow_once" },
            { optionId: "reject", name: "No", kind: "reject_once" },
          ],
        });
        await send({ sessionUpdate: "tool_call_update", toolCallId: "toolu_rm", status: "failed" }, CHILD);
        await send({
          sessionUpdate: "subagent_update",
          sessionId: CHILD,
          state: { state: "idle", stopReason: "end_turn" },
        });
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Clean up", attachments: [] }, turn);
    const asked = await collect(session, (e) => e.some((x) => x.kind === "approval.requested"));
    const approval = asked.find((e) => e.kind === "approval.requested");
    expect(approval).toMatchObject({
      subagent: { key: CHILD },
      data: { callId: "toolu_rm", title: "Run a command", command: "rm -rf build" },
    });
    if (approval?.kind !== "approval.requested") throw new Error("no approval");
    await session.respond(approval.data.approvalId, { kind: "approval", optionId: "reject" });
    const rest = await collect(session, parentEnded);
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    expect(rest.find((e) => e.kind === "tool.ended" && e.subagent)).toMatchObject({
      data: { callId: "toolu_rm", status: "cancelled" },
    });
    await session.close();
  });

  it("stops one sub-agent on its own, and leaves the parent's turn and its background sub-agents alone", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      cancel: (params) => {
        if (params.sessionId === CHILD) release();
      },
      prompt: async (_params, agent) => {
        const send = sender(agent, ROOT);
        await send({
          sessionUpdate: "subagent_update",
          sessionId: CHILD,
          title: "Helper",
          capabilities: { cancel: {} },
          state: { state: "running" },
        });
        await send(
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working." } },
          CHILD,
        );
        await held;
        await send({
          sessionUpdate: "subagent_update",
          sessionId: CHILD,
          state: { state: "idle", stopReason: "cancelled" },
        });
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    expect(session.subagentsOutliveStop).toBe(true);
    await session.send({ text: "Go", attachments: [] }, turn);
    await collect(session, (e) => e.some((x) => x.kind === "message.delta"));
    await session.stopSubagent?.(CHILD);
    const events = await collect(session, parentEnded);
    expect(lastOf(launcher).of("session/cancel")).toEqual([{ sessionId: CHILD }]);
    expect(events.find((e) => e.kind === "turn.ended" && e.subagent)).toMatchObject({
      data: { outcome: "stopped" },
    });
    expect(events.find((e) => e.kind === "turn.ended" && !e.subagent)).toMatchObject({
      data: { outcome: "done" },
    });
    await expect(session.stopSubagent?.(CHILD)).rejects.toThrow("isn't working");
    await session.close();
  });

  it("refuses to stop a sub-agent the harness doesn't let be stopped alone", async () => {
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        const send = sender(agent, ROOT);
        await send({ sessionUpdate: "subagent_update", sessionId: CHILD, capabilities: {} });
        await send(
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working." } },
          CHILD,
        );
        await done;
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Go", attachments: [] }, turn);
    await collect(session, (e) => e.some((x) => x.kind === "message.delta"));
    await expect(session.stopSubagent?.(CHILD)).rejects.toThrow("can't stop this sub-agent on its own");
    finish();
    await session.close();
  });
});

describe("steering", () => {
  const steerable: AcpScript["initialize"] = () => ({
    ...DEFAULT_INIT,
    _meta: { steering: { supported: true } },
  });

  it("sends a message into the running turn with _session/steering", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const launcher = new FakeAcpLauncher({
      initialize: steerable,
      newSession: () => ({ sessionId: ROOT }),
      requests: {
        "_session/steering": () => {
          release();
          return { outcome: "injected" };
        },
      },
      prompt: async () => {
        await held;
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Start", attachments: [] }, turn);
    await session.steer?.(
      { text: "Also check the tests", attachments: [] },
      { turnId: "trn_1", messageId: "msg_2" },
    );
    await collect(session, parentEnded);
    expect(lastOf(launcher).of("_session/steering")).toEqual([
      {
        sessionId: ROOT,
        prompt: [{ type: "text", text: "Also check the tests" }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      },
    ]);
    expect(lastOf(launcher).of("session/prompt")).toHaveLength(1);
    await session.close();
  });

  it("sends a message the prompt could no longer take as the turn's next prompt, in the same turn", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let prompts = 0;
    const launcher = new FakeAcpLauncher({
      initialize: steerable,
      newSession: () => ({ sessionId: ROOT }),
      requests: {
        "_session/steering": () => {
          release();
          return { outcome: "promptRequired", reason: "noRunningTurn" };
        },
      },
      prompt: async (_params, agent) => {
        prompts++;
        if (prompts === 1) await held;
        await sender(
          agent,
          ROOT,
        )({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Answer ${prompts}.` },
        });
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Start", attachments: [] }, turn);
    await session.steer?.({ text: "Then this", attachments: [] }, { turnId: "trn_1", messageId: "msg_2" });
    const events = await collect(session, parentEnded);
    const prompted = lastOf(launcher).of("session/prompt") as { prompt: { text?: string }[] }[];
    expect(prompted.map((p) => p.prompt.map((b) => b.text).join(""))).toEqual(["Start", "Then this"]);
    expect(events.filter((e) => e.kind === "turn.ended")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "message.assistant").map((e) => e.turnId)).toEqual([
      "trn_1",
      "trn_1",
    ]);
    await session.close();
  });
});

describe("a message for a turn Claude Code started by itself", () => {
  it("goes as a prompt in that turn when the harness can't take it in", async () => {
    const launcher = new FakeAcpLauncher({
      initialize: () => ({ ...DEFAULT_INIT, _meta: { steering: { supported: true } } }),
      newSession: () => ({ sessionId: ROOT }),
      requests: { "_session/steering": () => ({ outcome: "promptRequired", reason: "noRunningTurn" }) },
      prompt: async (_params, agent) => {
        await sender(
          agent,
          ROOT,
        )({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Sure." } });
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    const agent = lastOf(launcher).connection;
    await sender(
      agent,
      ROOT,
    )({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Woke up." } });
    const [started] = await collect(session, (e) => e.length >= 1);
    if (started?.kind !== "harness.turn_started") throw new Error("no turn of its own");
    await session.steer?.(
      { text: "Also this", attachments: [] },
      { turnId: started.turnId, messageId: "msg_9" },
    );
    const events = await collect(session, (e) => e.some((x) => x.kind === "turn.ended"));
    expect(lastOf(launcher).of("session/prompt")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "turn.ended")).toEqual([
      expect.objectContaining({ turnId: started.turnId, data: { outcome: "done" } }),
    ]);
    await session.close();
  });
});

describe("Claude Code's own messages through claude-agent-acp", () => {
  const sdk = (agent: Parameters<NonNullable<AcpScript["prompt"]>>[1], message: Record<string, unknown>) =>
    agent.client.notify("_claude/sdkMessage", { sessionId: ROOT, message });

  it("reports background commands as tasks and the predicted next prompt after the turn", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        const send = sender(agent, ROOT);
        await send({
          sessionUpdate: "tool_call",
          toolCallId: "toolu_bg",
          title: "npm test",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "npm test", run_in_background: true },
        });
        await sdk(agent, {
          type: "system",
          subtype: "task_started",
          task_id: "b1",
          tool_use_id: "toolu_bg",
          description: "Run the tests",
          is_backgrounded: true,
          task_type: "local_bash",
        });
        await sdk(agent, {
          type: "system",
          subtype: "task_started",
          task_id: "a1",
          tool_use_id: "toolu_agent",
          task_type: "local_agent",
          is_backgrounded: true,
        });
        await send({ sessionUpdate: "tool_call_update", toolCallId: "toolu_bg", status: "completed" });
        await sdk(agent, {
          type: "system",
          subtype: "task_notification",
          task_id: "b1",
          status: "completed",
          summary: 'Background command "Run the tests" completed (exit code 0)',
        });
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Run the tests in the background", attachments: [] }, turn);
    const events = await collect(session, parentEnded);
    const tasks = events.filter((e) => e.kind === "task.updated").map((e) => e.data);
    expect(tasks).toEqual([
      {
        taskId: "b1",
        kind: "shell",
        title: "Run the tests",
        command: "npm test",
        callId: "toolu_bg",
        status: "running",
      },
      expect.objectContaining({ taskId: "b1", status: "done", exitCode: 0 }),
    ]);
    // A sub-agent is a child session, never a task.
    expect(tasks.some((t) => t.taskId === "a1")).toBe(false);
    await sdk(lastOf(launcher).connection, { type: "prompt_suggestion", suggestion: "Fix the failing test" });
    const after = await collect(session, (e) => e.length >= 1);
    expect(after[0]).toMatchObject({
      kind: "turn.suggestions",
      turnId: "trn_1",
      data: { suggestions: ["Fix the failing test"] },
    });
    await session.close();
  });

  it("records a turn Claude Code starts by itself, ended by its own result", async () => {
    const launcher = new FakeAcpLauncher({ newSession: () => ({ sessionId: ROOT }) });
    const session = await claudeAcp.start(launchFor(launcher));
    const agent = lastOf(launcher).connection;
    await sender(
      agent,
      ROOT,
    )({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "The tests finished." },
    });
    await sdk(agent, { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn" });
    const events = await collect(session, (e) => e.some((x) => x.kind === "turn.ended"));
    const started = events[0];
    expect(started?.kind).toBe("harness.turn_started");
    if (started?.kind !== "harness.turn_started") throw new Error("no turn");
    expect(events.map((e) => e.kind)).toEqual([
      "harness.turn_started",
      "message.delta",
      "message.assistant",
      "turn.ended",
    ]);
    expect(events.every((e) => e.turnId === started.turnId)).toBe(true);
    await session.close();
  });

  it("fails a turn at a usage limit with when it resets", async () => {
    const resetsAt = Date.UTC(2030, 0, 1, 12) / 1000;
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: () => {
        throw new RequestError(-32603, "You've hit your session limit", {
          errorKind: "rate_limit",
          rateLimit: { status: "rejected", resetsAt },
        });
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Hello", attachments: [] }, turn);
    const events = await collect(session, parentEnded);
    expect(events.at(-1)).toMatchObject({
      kind: "turn.ended",
      data: {
        outcome: "failed",
        error: { code: "rate_limited", retryable: true, resetsAt: new Date(resetsAt * 1000).toISOString() },
      },
    });
    await session.close();
  });

  it("compacts with the harness's own command, as a turn of its own", async () => {
    const launcher = new FakeAcpLauncher({ newSession: () => ({ sessionId: ROOT }) });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.compact?.();
    const events = await collect(session, (e) => e.some((x) => x.kind === "turn.ended"));
    expect(events[0]?.kind).toBe("harness.turn_started");
    expect(lastOf(launcher).of("session/prompt")).toEqual([
      { sessionId: ROOT, prompt: [{ type: "text", text: "/compact" }] },
    ]);
    await session.close();
  });
});

describe("approvals through codex-acp", () => {
  it("keeps the session's own 'always' and drops the one written to the person's rules", async () => {
    let answer: unknown;
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        answer = await agent.client.request("session/request_permission", {
          sessionId: ROOT,
          toolCall: {
            toolCallId: "call_1",
            title: "npm test",
            kind: "execute",
            rawInput: { command: "npm test" },
          },
          options: [
            { optionId: "allow_once", name: "Yes, proceed", kind: "allow_once" },
            {
              optionId: "allow_for_session",
              name: "Yes, and don't ask again for this command in this session",
              kind: "allow_always",
            },
            {
              optionId: "accept_execpolicy_amendment",
              name: "Yes, and don't ask again for commands that start with `npm`",
              kind: "allow_always",
            },
            { optionId: "cancel", name: "No, and tell Codex what to do differently", kind: "reject_once" },
          ],
        });
        return { stopReason: "end_turn" };
      },
    });
    const session = await codexAcp.start(launchFor(launcher, { permissionMode: "on-request" }));
    await session.send({ text: "Test it", attachments: [] }, turn);
    const asked = await collect(session, (e) => e.some((x) => x.kind === "approval.requested"));
    const approval = asked.find((e) => e.kind === "approval.requested");
    if (approval?.kind !== "approval.requested") throw new Error("no approval");
    expect(approval.data.options.map((o) => o.id)).toEqual(["allow_once", "allow_for_session", "cancel"]);
    await session.respond(approval.data.approvalId, { kind: "approval", optionId: "allow_for_session" });
    await collect(session, parentEnded);
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "allow_for_session" } });
    await session.close();
  });
});
