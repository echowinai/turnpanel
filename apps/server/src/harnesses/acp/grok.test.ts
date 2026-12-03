import type { JobEventDraft } from "@turnpanel/api";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import type { HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter, acpModelsFrom } from "./acp-adapter.js";
import { type AcpScript, FakeAcpLauncher, type FakeAcpProcess } from "./fake-acp-agent.js";

// Grok Build through the generic ACP adapter. The frames are shaped on what `grok agent --no-leader stdio` 1.0.70
// sent while it was probed (docs/specs/harnesses.md section 1): the models under `models` with their reasoning
// efforts in `_meta`, a `reasoning_effort` config option, a shell call first named by its internal tool name, an
// approval whose "always" allows every shell command, token usage under `_meta`, and `_x.ai/...` notifications.

const grok = findHarness("grok") as HarnessCatalogueEntry;
const adapter = new AcpAdapter({
  entry: grok,
  command: ["/opt/harnesses/grok/.grok/bin/grok"],
  killAfterMs: 500,
});
const turn = { turnId: "trn_1", messageId: "msg_1" };

const efforts = (levels: string[]) =>
  levels.map((value) => ({ id: value, value, label: value, default: value === "high" }));

const grokSession = {
  sessionId: "01a17e45-0000-7000-8000-000000000001",
  models: {
    currentModelId: "grok-4.7",
    availableModels: [
      {
        modelId: "grok-4.7",
        name: "Grok 4.7",
        description: "The latest model",
        _meta: {
          supportsReasoningEffort: true,
          reasoningEfforts: efforts(["xhigh", "high", "medium", "low"]),
        },
      },
      {
        modelId: "grok-4.5",
        name: "Grok 4.5",
        _meta: { supportsReasoningEffort: true, reasoningEfforts: efforts(["high", "medium", "low"]) },
      },
    ],
  },
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "grok-4.7",
      options: [
        { value: "grok-4.7", name: "Grok 4.7" },
        { value: "grok-4.5", name: "Grok 4.5" },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: ["xhigh", "high", "medium", "low"].map((value) => ({ value, name: value })),
    },
  ],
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

const script = (over: AcpScript = {}): AcpScript => ({ newSession: () => grokSession, ...over });

describe("starting Grok", () => {
  it("runs it in a home folder of its own with settings that keep it to the job, and opens the session in Ask first", async () => {
    const launcher = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(launcher));
    const start = launcher.starts[0];
    expect(start?.argv).toEqual(["/opt/harnesses/grok/.grok/bin/grok", "agent", "--no-leader", "stdio"]);
    expect(start?.env).toMatchObject({
      HOME: "/home/m-sam/.grok-turnpanel",
      GROK_DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      GROK_MEMORY: "0",
      TURNPANEL_JOB: "job_test",
    });
    const config = launcher.files.get("/home/m-sam/.grok-turnpanel/.grok/config.toml");
    expect(config?.mode).toBe(0o600);
    expect(config?.text).toContain("auto_update = false");
    expect(config?.text).toContain("remember_tool_approvals = false");
    // The commands Grok runs get the member's real home back.
    expect(config?.text).toContain("set = { HOME = '/home/m-sam' }");
    expect(lastOf(launcher).of("session/new")[0]).toMatchObject({
      cwd: "/work",
      _meta: { autoMode: false, yoloMode: false },
    });
    await session.close();
  });

  it("opens and resumes an Auto job with Grok's auto mode, and an Ask first job with it turned off", async () => {
    const auto = new FakeAcpLauncher(script());
    await (await adapter.start(launchFor(auto, { permissionMode: "auto" }))).close();
    expect(lastOf(auto).of("session/new")[0]?._meta).toEqual({ autoMode: true, yoloMode: false });

    // Grok keeps the mode with the session, so a resume says it again: here, off.
    const resumed = new FakeAcpLauncher(script({ resume: () => grokSession }));
    await (await adapter.start(launchFor(resumed, { resumeFrom: grokSession.sessionId }))).close();
    expect(lastOf(resumed).of("session/resume")[0]).toMatchObject({
      sessionId: grokSession.sessionId,
      _meta: { autoMode: false, yoloMode: false },
    });
  });

  it("changes the permission mode in a new process, because Grok reads it only when a session opens", async () => {
    const launcher = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(launcher));
    expect(await session.setPermissionMode?.("auto")).toBe("restart");
    await session.close();
  });

  it("offers Always allow and Allow edits through TurnPanel, since Grok's own always-approve isn't used", () => {
    expect(grok.permissionModes.map((m) => [m.id, m.label, m.level])).toEqual([
      ["ask", "Ask first", "ask"],
      ["accept-edits", "Allow edits", "edits"],
      ["auto", "Auto", "auto"],
      ["always", "Always allow", "always"],
    ]);
    const always = grok.permissionModes.find((m) => m.id === "always");
    expect(always).toMatchObject({ risk: "high", autoApprove: "all" });
    expect(grok.permissionModes.find((m) => m.id === "accept-edits")?.autoApprove).toBe("edits");
    // Both run as Ask first, with Grok's own approvals on, and TurnPanel answers the requests.
    for (const id of ["always", "accept-edits"])
      expect(grok.acp?.modes[id]?.sessionMeta).toEqual({ autoMode: false, yoloMode: false });
  });

  it("opens an Always allow job with Grok still asking, and switches between it and Ask first inside the session", async () => {
    const launcher = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(launcher, { permissionMode: "always" }));
    expect(lastOf(launcher).of("session/new")[0]?._meta).toEqual({ autoMode: false, yoloMode: false });
    expect(await session.setPermissionMode?.("ask")).toBe("now");
    expect(await session.setPermissionMode?.("always")).toBe("now");
    expect(launcher.starts).toHaveLength(1);
    await session.close();
  });

  it("holds a switch from Auto to Always allow at once, leaving each request for TurnPanel to allow", async () => {
    const launcher = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(launcher, { permissionMode: "auto" }));
    expect(await session.setPermissionMode?.("always")).toBe("now_then_restart");
    await session.close();
  });
});

describe("Grok's models", () => {
  it("lists each model with its own reasoning efforts and Grok's default", () => {
    const { items, defaultModel } = acpModelsFrom(grokSession);
    expect(defaultModel).toBe("grok-4.7");
    expect(items.map((m) => m.id)).toEqual(["grok-4.7", "grok-4.5"]);
    const choices = (i: number) =>
      items[i]?.options[0]?.kind === "select" ? items[i]?.options[0]?.choices.map((c) => c.id) : [];
    expect(items[0]?.options[0]).toMatchObject({ kind: "select", id: "effort", label: "Reasoning" });
    expect(choices(0)).toEqual(["xhigh", "high", "medium", "low"]);
    expect(choices(1)).toEqual(["high", "medium", "low"]);
    const first = items[0]?.options[0];
    expect(first?.kind === "select" && first.choices.find((c) => c.isDefault)?.id).toBe("high");
  });

  it("selects the job's model and then its effort, and refuses an effort Grok doesn't offer", async () => {
    const launcher = new FakeAcpLauncher(
      // Grok answers with the whole list, the new value selected.
      script({
        setConfig: (p) => ({
          configOptions: grokSession.configOptions.map((o) =>
            o.id === p.configId ? { ...o, currentValue: p.value } : o,
          ),
        }),
      }),
    );
    const session = await adapter.start(
      launchFor(launcher, { model: "grok-4.5", modelOptions: { effort: "low" } }),
    );
    expect(lastOf(launcher).of("session/set_config_option")).toEqual([
      { sessionId: grokSession.sessionId, configId: "model", value: "grok-4.5" },
      { sessionId: grokSession.sessionId, configId: "reasoning_effort", value: "low" },
    ]);
    await session.setModel?.("grok-4.7", { effort: "xhigh" });
    expect(lastOf(launcher).of("session/set_config_option").slice(2)).toEqual([
      { sessionId: grokSession.sessionId, configId: "model", value: "grok-4.7" },
      { sessionId: grokSession.sessionId, configId: "reasoning_effort", value: "xhigh" },
    ]);
    await expect(session.setModel?.("grok-4.7", { effort: "ludicrous" })).rejects.toThrow(
      'doesn\'t offer the reasoning effort "ludicrous"',
    );
    await session.close();
  });
});

describe("a Grok turn", () => {
  const command = "echo note > note.txt";
  const shellTurn = (onAnswer: (optionId: string | undefined) => void): AcpScript =>
    script({
      prompt: async (params, agent) => {
        const send = (update: Record<string, unknown>) =>
          agent.client.notify("session/update", { sessionId: params.sessionId, update });
        await agent.client.notify("_x.ai/queue/changed", { sessionId: params.sessionId, entries: [] });
        await agent.client.notify("_x.ai/session_notification", {
          sessionId: params.sessionId,
          update: { sessionUpdate: "tool_call_delta_chunk", tool_index: 0, name: "run_terminal_command" },
        });
        await send({
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "run_terminal_command",
          rawInput: { command, description: "Write a note" },
          _meta: { "x.ai/tool": { name: "run_terminal_command", kind: "execute", read_only: false } },
        });
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          kind: "execute",
          title: `Execute \`${command}\``,
          rawInput: {
            command,
            description: "Write a note",
            is_background: false,
          },
        });
        const answer = (await agent.client.request("session/request_permission", {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "call-1",
            kind: "execute",
            title: `Execute \`${command}\``,
            rawInput: { command },
          },
          options: [
            {
              optionId: "always-allow",
              name: "Yes, and don't ask again for bash commands",
              kind: "allow_always",
            },
            { optionId: "allow-once", name: "Yes, proceed", kind: "allow_once" },
            {
              optionId: "reject-once",
              name: "No, and tell Grok what to do differently",
              kind: "reject_once",
            },
            {
              optionId: "reject-always",
              name: "No, and don't ask again for this command",
              kind: "reject_always",
            },
          ],
        })) as { outcome?: { optionId?: string } };
        onAnswer(answer.outcome?.optionId);
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "User rejected the execution" } }],
          _meta: { toolNotRun: "rejected" },
        });
        return {
          stopReason: "cancelled",
          _meta: {
            usage: { inputTokens: 16575, outputTokens: 89, cachedReadTokens: 2176, reasoningTokens: 36 },
          },
        };
      },
    });

  it("asks before a shell command with only the once options, and reports usage but no extension notifications", async () => {
    let answered: string | undefined;
    const launcher = new FakeAcpLauncher(shellTurn((id) => (answered = id)));
    const session = await adapter.start(launchFor(launcher));
    await session.send({ text: "write a note", attachments: [] }, turn);
    const events = await collect(session, hasKind("approval.requested"));
    expect(only(events, "tool.started")[0]?.data).toMatchObject({ callId: "call-1", category: "execute" });
    const approval = only(events, "approval.requested")[0]?.data;
    if (!approval) throw new Error("no approval");
    // Grok's "always" would allow every shell command from then on.
    expect(approval.options.map((o) => o.id)).toEqual(["allow-once", "reject-once"]);
    expect(approval.command).toBe(command);

    await session.respond(approval.approvalId, { kind: "approval", optionId: "reject-once" });
    const rest = await collect(session, hasKind("turn.ended"));
    expect(answered).toBe("reject-once");
    expect(only(rest, "tool.ended")[0]?.data).toMatchObject({ callId: "call-1", status: "cancelled" });
    expect(only(rest, "usage")[0]?.data).toMatchObject({
      inputTokens: 16575,
      outputTokens: 89,
      cachedInputTokens: 2176,
    });
    expect([...events, ...rest].filter((e) => e.kind === "notice")).toEqual([]);
    await session.close();
  });

  it("passes a request on in Always allow, for TurnPanel to allow and record", async () => {
    let answered: string | undefined;
    const launcher = new FakeAcpLauncher(shellTurn((id) => (answered = id)));
    const session = await adapter.start(launchFor(launcher, { permissionMode: "auto" }));
    // Switched from a mode with other launch config: the adapter must not allow it silently itself.
    await session.setPermissionMode?.("always");
    await session.send({ text: "write a note", attachments: [] }, turn);
    const events = await collect(session, hasKind("approval.requested"));
    const approval = only(events, "approval.requested")[0]?.data;
    if (!approval) throw new Error("no approval");
    expect(answered).toBeUndefined();
    await session.respond(approval.approvalId, { kind: "approval", optionId: "allow-once" });
    await collect(session, hasKind("turn.ended"));
    expect(answered).toBe("allow-once");
    await session.close();
  });

  it("sends a message that starts with a slash as text, so it can't run one of Grok's own commands", async () => {
    const launcher = new FakeAcpLauncher(script());
    const session = await adapter.start(launchFor(launcher));
    await session.send({ text: " /always-approve on", attachments: [] }, turn);
    await collect(session, hasKind("turn.ended"));
    await session.send(
      { text: "a path like /work/notes", attachments: [] },
      { turnId: "trn_2", messageId: "msg_2" },
    );
    await collect(session, hasKind("turn.ended"));
    const texts = lastOf(launcher)
      .of("session/prompt")
      .map((p) => (p.prompt as { text: string }[])[0]?.text);
    expect(texts).toEqual(["​ /always-approve on", "a path like /work/notes"]);
    await session.close();
  });
});
