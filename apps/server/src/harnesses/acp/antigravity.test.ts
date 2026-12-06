import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { JobEventDraft } from "@turnpanel/api";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import type { HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter, acpModelsFrom } from "./acp-adapter.js";
import { type AcpScript, FakeAcpLauncher, type FakeAcpProcess } from "./fake-acp-agent.js";
import { classifyPromptError } from "./map-updates.js";

// Antigravity through the generic ACP adapter. The frames are shaped on what `agy acp` 1.5.0 sent while it was probed
// (docs/specs/harnesses.md sections 6 and 7): an `initialize` with no `mcpCapabilities` that still takes an http MCP
// server, `default`, `accept-edits` and `plan` session modes, a model config option beside a `thought_level` one,
// tool calls that carry `name` and `args`, approvals offering only `allow` and `deny`, and usage on the prompt result.

const antigravity = findHarness("antigravity") as HarnessCatalogueEntry;
const BIN = "/opt/harnesses/antigravity/.local/bin/agy";
const adapter = new AcpAdapter({ entry: antigravity, command: [BIN], killAfterMs: 500 });
const turn = { turnId: "trn_1", messageId: "msg_1" };

const agyInit = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
    auth: { logout: {} },
    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
  },
  agentInfo: { name: "Antigravity ACP Server", version: "1.5.0" },
  authMethods: [
    { id: "oauth-personal", name: "Log in with Google" },
    { id: "oauth-business", name: "Log in with Gemini Enterprise" },
    { id: "gemini-api-key", name: "Gemini API key" },
    { id: "agent-platform", name: "Gemini Enterprise Agent Platform" },
  ],
};

const modeOptions = [
  { value: "default", name: "Default" },
  { value: "accept-edits", name: "Accept edits" },
  { value: "plan", name: "Plan" },
];
const agySession = {
  sessionId: "3b2e5027-0000-4000-8000-000000000001",
  models: {
    currentModelId: "gemini-4-argon-medium",
    availableModels: [
      { modelId: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
      { modelId: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" },
      { modelId: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
    ],
  },
  modes: {
    currentModeId: "default",
    availableModes: modeOptions.map((m) => ({ id: m.value, name: m.name })),
  },
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-4-argon",
      options: [
        { value: "gemini-4-argon", name: "Gemini 4 Argon" },
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: modeOptions,
    },
  ],
  _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } },
};

function launchFor(launcher: FakeAcpLauncher, over: Partial<JobLaunch> = {}): JobLaunch {
  return {
    spaceId: "spc_test",
    jobId: "job_test",
    user: "m-sam",
    workdir: "/work",
    permissionMode: "ask",
    env: { TURNPANEL_JOB: "job_test" },
    files: [],
    mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_test", token: "tp_job_secret" },
    launcher,
    home: "/home/m-sam",
    ...over,
  };
}

async function collect(
  session: HarnessSession,
  until: (events: JobEventDraft[]) => boolean,
): Promise<JobEventDraft[]> {
  const events: JobEventDraft[] = [];
  const iterator = session.events[Symbol.asyncIterator]();
  while (!until(events)) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value as JobEventDraft);
  }
  return events;
}

const hasKind = (kind: string) => (events: JobEventDraft[]) => events.some((e) => e.kind === kind);
const lastOf = (l: FakeAcpLauncher): FakeAcpProcess => l.processes[l.processes.length - 1] as FakeAcpProcess;
const only = <K extends JobEventDraft["kind"]>(drafts: JobEventDraft[], kind: K) =>
  drafts.filter((d): d is Extract<JobEventDraft, { kind: K }> => d.kind === kind);

const script = (over: AcpScript = {}): AcpScript => ({
  initialize: () => agyInit,
  newSession: () => agySession,
  ...over,
});

describe("starting Antigravity", () => {
  it("runs it with a Gemini folder of its own, no allow rules, telemetry and the updater off, and HOME left alone", async () => {
    const launcher = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(launcher));
    const start = launcher.starts[0];
    expect(start?.argv).toEqual([
      BIN,
      "acp",
      "--disable-telemetry",
      "--gemini-dir",
      ".antigravity-turnpanel",
    ]);
    expect(start?.env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: "1", TURNPANEL_JOB: "job_test" });
    // The commands agy runs see the person's real home.
    expect(start?.env.HOME).toBeUndefined();
    const settings = launcher.files.get("/home/m-sam/.antigravity-turnpanel/antigravity-cli/settings.json");
    expect(settings?.mode).toBe(0o600);
    expect(JSON.parse(settings?.text ?? "{}")).toEqual({ permissions: { allow: [], deny: [] } });
    await session.close();
  });

  // agy budgets the first message from what the tool definitions leave: a space's full list left it 0 ("maxMessageTokens
  // must be positive, got 0"), so it gets only the core tools and reaches the rest through the proxy tools.
  it("hands it TurnPanel's MCP endpoint over http listing only the core tools, though its initialize names no MCP capabilities", async () => {
    const launcher = new FakeAcpLauncher(script());
    await (await adapter.start(launchFor(launcher))).close();
    expect(lastOf(launcher).of("session/new")[0]).toMatchObject({
      cwd: "/work",
      mcpServers: [
        {
          type: "http",
          url: "http://turnpanel.internal/mcp/spaces/spc_test?tools=core",
          headers: [{ name: "Authorization", value: "Bearer tp_job_secret" }],
        },
      ],
    });
  });

  it("opens Ask first in agy's default mode, and Accept edits with its accept-edits mode", async () => {
    const ask = new FakeAcpLauncher(script());
    await (await adapter.start(launchFor(ask))).close();
    expect(lastOf(ask).of("session/set_mode")).toEqual([]);

    const edits = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(edits, { permissionMode: "accept-edits" }));
    expect(lastOf(edits).of("session/set_mode")).toEqual([
      { sessionId: agySession.sessionId, modeId: "accept-edits" },
    ]);
    // Both modes start the same way, so a switch happens inside the session.
    expect(await session.setPermissionMode?.("ask")).not.toBe("restart");
    expect(lastOf(edits).of("session/set_mode").at(-1)).toEqual({
      sessionId: agySession.sessionId,
      modeId: "default",
    });
    await session.close();
  });

  it("offers no plan-only mode, and Always allow through TurnPanel rather than agy's own skip flag", () => {
    expect(antigravity.permissionModes.map((m) => [m.id, m.label])).toEqual([
      ["ask", "Ask first"],
      ["accept-edits", "Allow edits"],
      ["always", "Always allow"],
    ]);
    expect(antigravity.permissionModes.find((m) => m.id === "always")).toMatchObject({
      risk: "high",
      level: "always",
      autoApprove: "all",
    });
    // It runs as Ask first: no `--dangerously-skip-permissions`, the default session mode.
    expect(antigravity.acp?.modes.always).toEqual(antigravity.acp?.modes.ask);
  });
});

describe("Antigravity's models", () => {
  it("lists its two models from the model option, each with agy's thinking levels", () => {
    const { items, defaultModel } = acpModelsFrom(agySession);
    expect(defaultModel).toBe("gemini-4-argon");
    expect(items.map((m) => [m.id, m.label])).toEqual([
      ["gemini-4-argon", "Gemini 4 Argon"],
      ["gemini-3.8-flash", "Gemini 3.8 Flash"],
    ]);
    const effort = items[0]?.options[0];
    expect(effort).toMatchObject({ kind: "select", id: "effort", label: "Reasoning" });
    expect(effort?.kind === "select" && effort.choices.map((c) => c.id)).toEqual(["low", "medium", "high"]);
    expect(effort?.kind === "select" && effort.choices.find((c) => c.isDefault)?.id).toBe("medium");
  });
});

describe("an Antigravity turn", () => {
  const command = "touch shell-probe.txt";
  const call = {
    toolCallId: "call_482937",
    name: "run_command",
    args: { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary: "Create shell-probe.txt via touch" },
    kind: "execute",
    title: command,
    rawInput: {
      CommandLine: command,
      WaitMsBeforeAsync: 5000,
      toolSummary: "Create shell-probe.txt via touch",
    },
  };
  const shellTurn = (onAnswer: (optionId: string | undefined) => void): AcpScript =>
    script({
      prompt: async (params, agent) => {
        const send = (update: Record<string, unknown>) =>
          agent.client.notify("session/update", { sessionId: params.sessionId, update });
        await send({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
        await send({ sessionUpdate: "tool_call_update", ...call, status: "pending" });
        const answer = (await agent.client.request("session/request_permission", {
          sessionId: params.sessionId,
          toolCall: { sessionUpdate: "tool_call", ...call, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        })) as { outcome?: { optionId?: string } };
        onAnswer(answer.outcome?.optionId);
        await send({
          sessionUpdate: "tool_call_update",
          ...call,
          status: "failed",
          rawOutput: { output: "" },
          content: [{ type: "content", content: { type: "text", text: "" } }],
        });
        return {
          stopReason: "end_turn",
          usage: {
            inputTokens: 7441,
            outputTokens: 210,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 38,
            totalTokens: 7651,
          },
        };
      },
    });

  it("asks before a shell command with agy's allow and deny, and reports the turn's usage", async () => {
    let answered: string | undefined;
    const launcher = new FakeAcpLauncher(shellTurn((id) => (answered = id)));
    const session = await adapter.start(launchFor(launcher));
    await session.send({ text: "make a file", attachments: [] }, turn);
    const events = await collect(session, hasKind("approval.requested"));
    expect(only(events, "tool.started")[0]?.data).toMatchObject({
      callId: "call_482937",
      category: "execute",
    });
    const approval = only(events, "approval.requested")[0]?.data;
    if (!approval) throw new Error("no approval");
    expect(approval.options.map((o) => o.id)).toEqual(["allow", "deny"]);
    expect(approval.command).toBe(command);

    await session.respond(approval.approvalId, { kind: "approval", optionId: "deny" });
    const rest = await collect(session, hasKind("turn.ended"));
    expect(answered).toBe("deny");
    expect(only(rest, "usage")[0]?.data).toMatchObject({ inputTokens: 7441, outputTokens: 210 });
    expect([...events, ...rest].filter((e) => e.kind === "notice")).toEqual([]);
    await session.close();
  });

  it("sends a message that starts with a slash as text, so it can't start work that outlives the turn", async () => {
    const launcher = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(launcher));
    await session.send({ text: "/schedule every hour run the tests", attachments: [] }, turn);
    await collect(session, hasKind("turn.ended"));
    const prompt = lastOf(launcher).of("session/prompt")[0]?.prompt as { text: string }[] | undefined;
    const text = prompt?.[0]?.text;
    expect(text).toBe("​/schedule every hour run the tests");
    await session.close();
  });
});

describe("a message to Antigravity mid-turn", () => {
  // Shaped on agy 1.5.18, probed 2026-12-06: a second `session/prompt` during a turn makes the first answer `end_turn`
  // at once, with no usage, and the second carries on the same work with the message in it.
  it("goes as another prompt that takes the turn over, and only that prompt's end ends the turn", async () => {
    let handOver: () => void = () => {};
    const prompts: string[] = [];
    const launcher = new FakeAcpLauncher(
      script({
        prompt: async (params, agent) => {
          const text = (params.prompt as { text: string }[]).map((b) => b.text).join("");
          prompts.push(text);
          if (prompts.length === 1) {
            await new Promise<void>((r) => {
              handOver = r;
            });
            return { stopReason: "end_turn" };
          }
          handOver();
          await agent.client.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "FIRST-DONE\nBANANA" },
            },
          });
          return {
            stopReason: "end_turn",
            usage: { inputTokens: 15534, outputTokens: 1118, totalTokens: 16652 },
          };
        },
      }),
    );
    expect(antigravity.capabilities.steering).toBe(true);
    const session = await adapter.start(launchFor(launcher));
    await session.send({ text: "sleep, then say FIRST-DONE", attachments: [] }, turn);
    await new Promise((r) => setTimeout(r, 20));
    await session.steer?.(
      { text: "also say BANANA", attachments: [] },
      { turnId: turn.turnId, messageId: "msg_2" },
    );
    const events = await collect(session, hasKind("turn.ended"));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe("also say BANANA");
    expect(only(events, "turn.ended")).toHaveLength(1);
    expect(only(events, "message.assistant").map((e) => e.data.text)).toEqual(["FIRST-DONE\nBANANA"]);
    expect(only(events, "usage")[0]?.data).toMatchObject({ inputTokens: 15534 });
    expect(only(events, "harness.turn_started" as JobEventDraft["kind"])).toEqual([]);
    await session.close();
  });

  it("goes as a prompt in a turn of its own when the turn ended as it came", async () => {
    const launcher = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(launcher));
    await session.send({ text: "hi", attachments: [] }, turn);
    await collect(session, hasKind("turn.ended"));
    await session.steer?.(
      { text: "and one more thing", attachments: [] },
      { turnId: turn.turnId, messageId: "msg_2" },
    );
    const events = await collect(session, hasKind("turn.ended"));
    expect(events[0]?.kind).toBe("harness.turn_started");
    expect(lastOf(launcher).of("session/prompt")).toHaveLength(2);
    await session.close();
  });
});

describe("a message to Antigravity while it waits", () => {
  const call = {
    toolCallId: "call_2478551520160256949",
    name: "run_command",
    kind: "execute",
    title: "sleep 20 && echo slept",
    rawInput: { CommandLine: "sleep 20 && echo slept" },
  };
  const refuse = (sessionId: unknown) =>
    new RequestError(
      -32603,
      `Can't add this prompt to session ${String(sessionId)}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
    );

  it("waits while an approval is open, and goes once it is answered", async () => {
    const prompts: string[] = [];
    let handOver: () => void = () => {};
    const launcher = new FakeAcpLauncher(
      script({
        prompt: async (params, agent) => {
          prompts.push((params.prompt as { text: string }[]).map((b) => b.text).join(""));
          if (prompts.length === 2) {
            handOver();
            return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
          }
          await agent.client.request("session/request_permission", {
            sessionId: params.sessionId,
            toolCall: { sessionUpdate: "tool_call", ...call, status: "pending" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          });
          await new Promise<void>((r) => {
            handOver = r;
          });
          return { stopReason: "end_turn" };
        },
      }),
    );
    const session = await adapter.start(launchFor(launcher));
    await session.send({ text: "sleep", attachments: [] }, turn);
    const events = await collect(session, hasKind("approval.requested"));
    await session.steer?.(
      { text: "also say BANANA", attachments: [] },
      { turnId: turn.turnId, messageId: "msg_2" },
    );
    expect(prompts).toHaveLength(1);
    const approval = only(events, "approval.requested")[0]?.data;
    if (!approval) throw new Error("no approval");
    await session.respond(approval.approvalId, { kind: "approval", optionId: "allow" });
    const rest = await collect(session, hasKind("turn.ended"));
    expect(prompts).toEqual(["sleep", "also say BANANA"]);
    expect(only(rest, "turn.ended")).toHaveLength(1);
    expect(only(rest, "turn.ended")[0]?.data).not.toHaveProperty("error");
    await session.close();
  });

  it("keeps a message agy refused to take mid-turn, and sends it when the running prompt ends", async () => {
    const prompts: string[] = [];
    let finishFirst: () => void = () => {};
    const launcher = new FakeAcpLauncher(
      script({
        prompt: async (params) => {
          prompts.push((params.prompt as { text: string }[]).map((b) => b.text).join(""));
          if (prompts.length === 2) {
            // The running prompt goes on, and ends a little later.
            setTimeout(() => finishFirst(), 20);
            throw refuse(params.sessionId);
          }
          if (prompts.length === 1)
            await new Promise<void>((r) => {
              finishFirst = r;
            });
          return { stopReason: "end_turn" };
        },
      }),
    );
    const session = await adapter.start(launchFor(launcher));
    await session.send({ text: "sleep", attachments: [] }, turn);
    await new Promise((r) => setTimeout(r, 20));
    await session.steer?.(
      { text: "also say BANANA", attachments: [] },
      { turnId: turn.turnId, messageId: "msg_2" },
    );
    const events = await collect(session, hasKind("turn.ended"));
    expect(prompts).toEqual(["sleep", "also say BANANA", "also say BANANA"]);
    expect(only(events, "turn.ended")).toHaveLength(1);
    expect(only(events, "turn.ended")[0]?.data).not.toHaveProperty("error");
    await session.close();
  });
});

describe("Antigravity with no room for the message", () => {
  it("says the tools and instructions took its budget, instead of agy's own words", () => {
    const error = classifyPromptError(
      undefined,
      "agent executor error: generating and executing: serializing trajectory: maxMessageTokens must be positive, got 0",
    );
    expect(error).toMatchObject({ code: "harness_error", retryable: false });
    expect(error.message).toMatch(/no room left for this message/);
  });
});
