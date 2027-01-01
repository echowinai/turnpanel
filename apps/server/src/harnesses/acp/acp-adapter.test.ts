import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { JobEventDraft } from "@turnpanel/api";
import { findHarness, HARNESS_CATALOGUE, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import { readTarget } from "../../director/public-reads.js";
import type { HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter, pickedOptions } from "./acp-adapter.js";
import { CodexPublicReads } from "./codex-public-reads.js";
import { type AcpScript, DEFAULT_INIT, FakeAcpLauncher, type FakeAcpProcess } from "./fake-acp-agent.js";

const opencode = findHarness("opencode") as HarnessCatalogueEntry;
const cursor = findHarness("cursor") as HarnessCatalogueEntry;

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

const openCodeAdapter = new AcpAdapter({ entry: opencode, command: ["opencode"], killAfterMs: 500 });
const cursorAdapter = new AcpAdapter({ entry: cursor, command: ["cursor-agent"], killAfterMs: 500 });
const turn = { turnId: "trn_1", messageId: "msg_1" };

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

const sessionNew: AcpScript = {
  newSession: () => ({
    sessionId: "sess_1",
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "m/default",
        options: [
          { value: "m/default", name: "Default" },
          { value: "m/fast", name: "Fast" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "build",
        options: [
          { value: "build", name: "Build" },
          { value: "plan", name: "Plan" },
        ],
      },
    ],
  }),
};

describe("the catalogue makes the adapter", () => {
  it("takes its identity, capabilities and default mode from the entry", () => {
    expect(openCodeAdapter.id).toBe("opencode");
    expect(openCodeAdapter.label).toBe("OpenCode");
    expect(openCodeAdapter.capabilities.steering).toBe(false);
    expect(openCodeAdapter.defaultPermissionMode).toBe("ask");
    expect(cursorAdapter.id).toBe("cursor");
  });

  it("refuses an entry that isn't an ACP harness", () => {
    expect(
      () => new AcpAdapter({ entry: findHarness("pi") as HarnessCatalogueEntry, command: ["pi"] }),
    ).toThrow("isn't an ACP harness");
  });
});

describe("starting", () => {
  it("starts the harness with the entry's arguments and the mode's launch config, and advertises no fs or terminal", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const session = await openCodeAdapter.start(launchFor(launcher));
    const start = launcher.starts[0];
    expect(start?.argv).toEqual(["opencode", "acp"]);
    expect(start?.cwd).toBe("/work");
    // OpenCode allows everything by default, so "ask" is made real through its config.
    const ask = { edit: "ask", bash: "ask", webfetch: "ask" };
    expect(JSON.parse(start?.env.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({
      share: "disabled",
      default_agent: "build",
      permission: ask,
      // An agent's own rules beat the top-level ones, so a person's `agent.build.permission` can't loosen the mode.
      agent: { build: { permission: ask }, plan: { permission: ask } },
    });
    // A repo's config would loosen the mode and run its own MCP commands and plugins as OpenCode starts.
    expect(start?.env).toMatchObject({
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    });
    expect(start?.env.TURNPANEL_JOB).toBe("job_test");
    const process = lastOf(launcher);
    expect(process.of("initialize")[0]).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(process.of("session/new")[0]).toEqual({
      cwd: "/work",
      mcpServers: [
        {
          type: "http",
          name: "turnpanel",
          url: "http://turnpanel.internal/mcp/spaces/spc_test",
          headers: [{ name: "Authorization", value: "Bearer tp_job_secret" }],
        },
      ],
    });
    expect(session.resumeRef).toBe("sess_1");
    await session.close();
  });

  it("selects the session mode the permission mode goes with, and the model, through the config options", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const session = await openCodeAdapter.start(
      launchFor(launcher, { permissionMode: "plan", model: "m/fast" }),
    );
    const sets = lastOf(launcher).of("session/set_config_option");
    expect(sets).toEqual([
      { sessionId: "sess_1", configId: "mode", value: "plan" },
      { sessionId: "sess_1", configId: "model", value: "m/fast" },
    ]);
    await session.close();
  });

  it("refuses a model the harness doesn't offer, and a mode the entry doesn't have", async () => {
    await expect(
      openCodeAdapter.start(launchFor(new FakeAcpLauncher(sessionNew), { model: "m/unknown" })),
    ).rejects.toThrow("doesn't offer the model");
    await expect(
      openCodeAdapter.start(launchFor(new FakeAcpLauncher(sessionNew), { permissionMode: "yolo" })),
    ).rejects.toThrow("permission modes");
  });

  it("gives Cursor its own config folder and picks its mode and legacy model list", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({
        sessionId: "cur_1",
        modes: {
          currentModeId: "agent",
          availableModes: [
            { id: "agent", name: "Agent" },
            { id: "plan", name: "Plan" },
            { id: "ask", name: "Ask" },
          ],
        },
        models: {
          currentModelId: "auto",
          availableModels: [
            { modelId: "auto", name: "Auto" },
            { modelId: "gpt-x", name: "GPT X" },
          ],
        },
      }),
    });
    const session = await cursorAdapter.start(
      launchFor(launcher, { permissionMode: "plan", model: "gpt-x" }),
    );
    const start = launcher.starts[0];
    expect(start?.env.CURSOR_CONFIG_DIR).toBe("/home/m-sam/.cursor-turnpanel/job_test/config");
    expect(start?.env.CURSOR_DATA_DIR).toBe("/home/m-sam/.cursor-turnpanel/job_test/data");
    const config = launcher.files.get("/home/m-sam/.cursor-turnpanel/job_test/config/cli-config.json");
    expect(config?.mode).toBe(0o600);
    expect(JSON.parse(config?.text ?? "{}")).toMatchObject({ permissions: { allow: [], deny: [] } });
    const process = lastOf(launcher);
    expect(process.of("session/set_mode")).toEqual([{ sessionId: "cur_1", modeId: "plan" }]);
    expect(process.of("session/set_model")).toEqual([{ sessionId: "cur_1", modelId: "gpt-x" }]);
    await session.close();
  });

  it("switches Cursor between modes that share launch config with session/set_mode, inside the session", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({
        sessionId: "cur_1",
        modes: {
          currentModeId: "agent",
          availableModes: [
            { id: "agent", name: "Agent" },
            { id: "plan", name: "Plan" },
          ],
        },
      }),
    });
    const session = await cursorAdapter.start(launchFor(launcher, { permissionMode: "ask" }));
    const process = lastOf(launcher);
    expect(process.of("session/set_mode")).toEqual([]);
    expect(await session.setPermissionMode?.("plan")).toBe("now");
    expect(await session.setPermissionMode?.("ask")).toBe("now");
    expect(process.of("session/set_mode")).toEqual([
      { sessionId: "cur_1", modeId: "plan" },
      { sessionId: "cur_1", modeId: "agent" },
    ]);
    expect(launcher.starts).toHaveLength(1);
    await session.close();
  });

  it("starts Cursor's never-ask mode with --force, and needs a new process to enter or leave it", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({
        sessionId: "cur_1",
        modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] },
      }),
    });
    const auto = await cursorAdapter.start(launchFor(launcher, { permissionMode: "auto" }));
    expect(launcher.starts[0]?.argv).toEqual(["cursor-agent", "--force", "acp"]);
    expect(await auto.setPermissionMode?.("ask")).toBe("restart");
    await auto.close();
    const ask = await cursorAdapter.start(launchFor(launcher, { permissionMode: "ask" }));
    expect(launcher.starts[1]?.argv).toEqual(["cursor-agent", "acp"]);
    // Never ask holds at once: the session allows calls itself until the new process takes over.
    expect(await ask.setPermissionMode?.("auto")).toBe("now_then_restart");
    await ask.close();
  });

  it("reads a project's AGENTS.md for OpenCode, or its CLAUDE.md where a folder has no AGENTS.md, root first", async () => {
    const files = new Map([
      ["/work/CLAUDE.md", "Use tabs."],
      ["/work/AGENTS.md", "Write tests."],
      ["/work/garden/CLAUDE.md", "Keep the beds tidy."],
    ]);
    const reader = new AcpAdapter({
      entry: opencode,
      command: ["opencode"],
      killAfterMs: 500,
      readFile: async (path) => {
        const text = files.get(path);
        if (text === undefined) throw new Error("no such file");
        return new TextEncoder().encode(text);
      },
    });
    const launcher = new FakeAcpLauncher(sessionNew);
    const session = await reader.start(launchFor(launcher, { workdir: "/work/garden" }));
    await session.send({ text: "hello", attachments: [] }, turn);
    await collect(session, hasKind("turn.ended"));
    const prompt = lastOf(launcher).of("session/prompt")[0]?.prompt as { text: string }[];
    const text = prompt[0]?.text ?? "";
    expect(text).toContain("/work/AGENTS.md:\n\nWrite tests.");
    expect(text).toContain("/work/garden/CLAUDE.md:\n\nKeep the beds tidy.");
    expect(text).not.toContain("Use tabs.");
    expect(text.indexOf("/work/AGENTS.md")).toBeLessThan(text.indexOf("/work/garden/CLAUDE.md"));
    await session.close();
  });

  it("needs a new process for an OpenCode mode whose launch config differs", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const session = await openCodeAdapter.start(launchFor(launcher, { permissionMode: "auto" }));
    expect(await session.setPermissionMode?.("ask")).toBe("restart");
    expect(lastOf(launcher).of("session/set_config_option")).toEqual([]);
    await session.close();
  });

  it("says to sign in when the harness answers authentication required", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => {
        throw new RequestError(-32000, "Authentication required");
      },
    });
    await expect(openCodeAdapter.start(launchFor(launcher))).rejects.toThrow("Tools page");
  });

  it("authenticates with the entry's browser-free method when it has one", async () => {
    const entry: HarnessCatalogueEntry = {
      ...opencode,
      id: "keyed",
      acp: { ...(opencode.acp as NonNullable<typeof opencode.acp>), authMethodId: "api-key" },
    };
    let signedIn = false;
    const launcher = new FakeAcpLauncher({
      initialize: () => ({ ...DEFAULT_INIT, authMethods: [{ id: "api-key", name: "API key" }] }),
      authenticate: () => {
        signedIn = true;
        return {};
      },
      newSession: () => {
        if (!signedIn) throw new RequestError(-32000, "Authentication required");
        return { sessionId: "sess_k" };
      },
    });
    const adapter = new AcpAdapter({ entry, command: ["keyed"], killAfterMs: 500 });
    const session = await adapter.start(launchFor(launcher));
    expect(lastOf(launcher).of("authenticate")).toEqual([{ methodId: "api-key" }]);
    expect(session.resumeRef).toBe("sess_k");
    await session.close();
  });
});

describe("resuming", () => {
  it("prefers session/resume, which replays nothing", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const session = await openCodeAdapter.start(launchFor(launcher, { resumeFrom: "sess_old" }));
    const process = lastOf(launcher);
    expect(process.methods()).toContain("session/resume");
    expect(process.methods()).not.toContain("session/new");
    expect(process.of("session/resume")[0]).toMatchObject({ sessionId: "sess_old", cwd: "/work" });
    expect(session.resumeRef).toBe("sess_old");
    await session.close();
  });

  it("falls back to session/load and swallows the history it replays", async () => {
    const launcher = new FakeAcpLauncher({
      initialize: () => ({
        ...DEFAULT_INIT,
        agentCapabilities: { loadSession: true, sessionCapabilities: {} },
      }),
      load: async (params, agent) => {
        for (const text of ["Earlier question", "Earlier answer"]) {
          await agent.client.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: text.includes("question") ? "user_message_chunk" : "agent_message_chunk",
              content: { type: "text", text },
            },
          });
        }
        return {};
      },
    });
    const session = await cursorAdapter.start(launchFor(launcher, { resumeFrom: "cur_old" }));
    expect(lastOf(launcher).methods()).toContain("session/load");
    expect(lastOf(launcher).methods()).not.toContain("session/resume");
    expect(session.resumeRef).toBe("cur_old");
    // Nothing from the replay became an event.
    await session.close();
    expect(await collect(session, () => false)).toEqual([]);
  });

  it("starts a new session with a notice when neither works", async () => {
    const launcher = new FakeAcpLauncher({
      resume: () => {
        throw new RequestError(-32602, "no such session");
      },
      load: () => {
        throw new RequestError(-32602, "no such session");
      },
      newSession: () => ({ sessionId: "sess_new" }),
    });
    const session = await openCodeAdapter.start(launchFor(launcher, { resumeFrom: "sess_old" }));
    expect(session.resumeRef).toBe("sess_new");
    const [first] = await collect(session, (e) => e.length >= 1);
    expect(first).toMatchObject({ kind: "notice", data: { code: "session_not_resumed" } });
    await session.close();
  });
});

/** A turn that talks, runs a tool (with rawInput {} first), asks to approve it, and finishes. */
function toolTurn(opts: { onPermission?: (outcome: unknown) => void } = {}): AcpScript {
  return {
    ...sessionNew,
    prompt: async (params, agent) => {
      const send = (update: Record<string, unknown>) =>
        agent.client.notify("session/update", { sessionId: params.sessionId, update });
      await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I'll check. " } });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "tc_1",
        title: "bash",
        kind: "execute",
        status: "pending",
        rawInput: {},
      });
      const answer = await agent.client.request("session/request_permission", {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "tc_1",
          title: "bash: touch note.txt",
          kind: "execute",
          rawInput: { command: "touch note.txt" },
        },
        options: [
          { optionId: "once", name: "Allow once", kind: "allow_once" },
          { optionId: "always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
          { optionId: "reject-always", name: "Always reject", kind: "reject_always" },
        ],
      });
      opts.onPermission?.(answer);
      const outcome = (answer as { outcome?: { outcome?: string; optionId?: string } }).outcome;
      if (outcome?.outcome === "selected" && outcome.optionId === "once") {
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_1",
          status: "in_progress",
          rawInput: { command: "touch note.txt" },
        });
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_1",
          content: [{ type: "content", content: { type: "text", text: "do" } }],
        });
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "done\n" } }],
        });
        await send({
          sessionUpdate: "plan",
          entries: [
            { content: "Check", priority: "high", status: "completed" },
            { content: "Report", priority: "low", status: "pending" },
          ],
        });
        await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } });
        await send({
          sessionUpdate: "usage_update",
          used: 1200,
          size: 200000,
          cost: { amount: 0.02, currency: "USD" },
        });
        return { stopReason: "end_turn" };
      }
      await send({ sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "failed" });
      return { stopReason: outcome?.outcome === "cancelled" ? "cancelled" : "end_turn" };
    },
  };
}

describe("a turn with an approval round trip", () => {
  async function toApproval(script: AcpScript = toolTurn()) {
    const launcher = new FakeAcpLauncher(script);
    const session = await openCodeAdapter.start(launchFor(launcher));
    await session.send({ text: "make a note", attachments: [] }, turn);
    const events = await collect(session, hasKind("approval.requested"));
    const approval = only(events, "approval.requested")[0]?.data;
    if (!approval) throw new Error("no approval");
    return { session, launcher, process: lastOf(launcher), approval, events };
  }

  it("allows the rest of the turn's calls itself after a switch to a mode that never asks", async () => {
    let seen: unknown;
    const launcher = new FakeAcpLauncher(toolTurn({ onPermission: (o) => (seen = o) }));
    const session = await openCodeAdapter.start(launchFor(launcher, { permissionMode: "ask" }));
    expect(await session.setPermissionMode?.("auto")).toBe("now_then_restart");
    await session.send({ text: "make a note", attachments: [] }, turn);
    const events = await collect(session, hasKind("turn.ended"));
    expect(seen).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    expect(only(events, "approval.requested")).toEqual([]);
    expect(only(events, "tool.ended")[0]?.data).toMatchObject({ callId: "tc_1", status: "ok" });
    await session.close();
  });

  it("announces the call with its real input, offers only what stays in the job, and finishes after an answer", async () => {
    const { session, approval, events } = await toApproval();
    const started = only(events, "tool.started")[0]?.data;
    // The `{}` the harness sent first didn't become the call's input: the approval's input did.
    expect(started).toMatchObject({
      callId: "tc_1",
      category: "execute",
      input: { command: "touch note.txt" },
    });
    expect(events.map((e) => e.kind)).toEqual([
      "message.delta",
      "message.assistant",
      "tool.started",
      "approval.requested",
    ]);
    expect(only(events, "message.assistant")[0]?.data.text).toBe("I'll check. ");
    // "Always" grants could be written where another job meets them.
    expect(approval.options).toEqual([
      { id: "once", label: "Allow once", kind: "allow_once" },
      { id: "reject", label: "Reject", kind: "reject_once" },
    ]);
    expect(approval.callId).toBe("tc_1");
    expect(approval.command).toContain("touch note.txt");
    expect(approval.title).toBe("Run a command");

    await session.respond(approval.approvalId, { kind: "approval", optionId: "once" });
    const rest = await collect(session, hasKind("turn.ended"));
    expect(rest.map((e) => e.kind)).toEqual([
      "tool.output",
      "tool.output",
      "tool.ended",
      "plan.updated",
      "message.delta",
      "context.updated",
      "message.assistant",
      "usage",
      "turn.ended",
    ]);
    expect(
      only(rest, "tool.output")
        .map((o) => o.data.text)
        .join(""),
    ).toBe("done\n");
    expect(only(rest, "tool.ended")[0]?.data).toEqual({ callId: "tc_1", status: "ok" });
    expect(only(rest, "plan.updated")[0]?.data.entries).toEqual([
      { text: "Check", status: "done" },
      { text: "Report", status: "pending" },
    ]);
    expect(only(rest, "usage")[0]?.data).toEqual({ costUsd: 0.02, source: "harness" });
    expect(only(rest, "turn.ended")[0]?.data).toEqual({ outcome: "done" });
    // The job service records who answered; the adapter must not.
    expect([...events, ...rest].some((e) => e.kind === "approval.resolved")).toBe(false);
    await session.close();
  });

  it("answers the harness with the chosen option's own id", async () => {
    let seen: unknown;
    const { session, approval } = await toApproval(toolTurn({ onPermission: (o) => (seen = o) }));
    await session.respond(approval.approvalId, { kind: "approval", optionId: "once" });
    await collect(session, hasKind("turn.ended"));
    expect(seen).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    await session.close();
  });

  it("ends a rejected call cancelled", async () => {
    const { session, approval } = await toApproval();
    await session.respond(approval.approvalId, { kind: "approval", optionId: "reject" });
    const rest = await collect(session, hasKind("turn.ended"));
    expect(only(rest, "tool.ended")[0]?.data.status).toBe("cancelled");
    await session.close();
  });

  it("refuses an option that wasn't offered, including the always options it dropped", async () => {
    const { session, approval } = await toApproval();
    await expect(
      session.respond(approval.approvalId, { kind: "approval", optionId: "always" }),
    ).rejects.toThrow('"once", "reject", not "always"');
    await expect(session.respond(approval.approvalId, { kind: "question", answer: "yes" })).rejects.toThrow(
      "asks approvals",
    );
    await expect(session.respond("apr_missing", { kind: "approval", optionId: "once" })).rejects.toThrow(
      "isn't waiting",
    );
    await session.close();
  });

  it("keeps the always options when the entry says its harness keeps them in the person's home", async () => {
    const entry: HarnessCatalogueEntry = {
      ...opencode,
      acp: { ...(opencode.acp as NonNullable<typeof opencode.acp>), keepAllowAlways: true },
    };
    const launcher = new FakeAcpLauncher(toolTurn());
    const session = await new AcpAdapter({ entry, command: ["opencode"], killAfterMs: 500 }).start(
      launchFor(launcher),
    );
    await session.send({ text: "go", attachments: [] }, turn);
    const events = await collect(session, hasKind("approval.requested"));
    expect(only(events, "approval.requested")[0]?.data.options.map((o) => o.id)).toEqual([
      "once",
      "always",
      "reject",
      "reject-always",
    ]);
    await session.close();
  });

  it("stop answers what waits as cancelled, sends session/cancel, and ends the turn stopped with the call settled", async () => {
    const { session, process } = await toApproval();
    await session.stop();
    const rest = await collect(session, hasKind("turn.ended"));
    expect(process.methods()).toContain("session/cancel");
    expect(process.of("session/cancel")[0]).toEqual({ sessionId: "sess_1" });
    expect(only(rest, "tool.ended")[0]?.data.status).toBe("cancelled");
    expect(only(rest, "turn.ended")[0]?.data).toEqual({ outcome: "stopped" });
    await session.close();
  });
});

describe("what the harness may not ask of TurnPanel", () => {
  it("refuses fs, terminal and unknown requests with method-not-found, never with a made-up success", async () => {
    const answers: Record<string, string> = {};
    const launcher = new FakeAcpLauncher({
      ...sessionNew,
      prompt: async (params, agent) => {
        for (const [method, p] of [
          ["fs/write_text_file", { sessionId: params.sessionId, path: "/work/a.txt", content: "x" }],
          ["fs/read_text_file", { sessionId: params.sessionId, path: "/work/a.txt" }],
          ["terminal/create", { sessionId: params.sessionId, command: "ls" }],
          ["cursor/create_plan", { plan: "?" }],
        ] as const) {
          try {
            await agent.client.request(method, p);
            answers[method] = "answered";
          } catch (err) {
            answers[method] = err instanceof RequestError ? String(err.code) : "failed";
          }
        }
        return { stopReason: "end_turn" };
      },
    });
    const session = await openCodeAdapter.start(launchFor(launcher));
    await session.send({ text: "go", attachments: [] }, turn);
    const events = await collect(session, hasKind("turn.ended"));
    expect(answers).toEqual({
      "fs/write_text_file": "-32601",
      "fs/read_text_file": "-32601",
      "terminal/create": "-32601",
      "cursor/create_plan": "-32601",
    });
    expect(only(events, "notice").some((n) => n.data.code === "unsupported_request")).toBe(true);
    await session.close();
  });
});

describe("Cursor's to-do list", () => {
  it("shows cursor/update_todos as the job's plan, merging changed entries and leaving out cancelled ones", async () => {
    const answers: unknown[] = [];
    const launcher = new FakeAcpLauncher({
      ...sessionNew,
      prompt: async (_params, agent) => {
        answers.push(
          await agent.client.request("cursor/update_todos", {
            toolCallId: "tc_todo",
            merge: false,
            todos: [
              { id: "1", content: "Read the code", status: "in_progress" },
              { id: "2", content: "List improvements", status: "pending" },
              { id: "3", content: "Rewrite everything", status: "pending" },
            ],
          }),
        );
        await agent.client.request("cursor/update_todos", {
          toolCallId: "tc_todo_2",
          merge: true,
          todos: [
            { id: "1", content: "Read the code", status: "completed" },
            { id: "3", content: "Rewrite everything", status: "cancelled" },
          ],
        });
        return { stopReason: "end_turn" };
      },
    });
    const session = await cursorAdapter.start(launchFor(launcher));
    await session.send({ text: "go", attachments: [] }, turn);
    const events = await collect(session, hasKind("turn.ended"));
    expect(answers).toEqual([{}]);
    const plans = only(events, "plan.updated").map((e) => e.data.entries);
    expect(plans).toEqual([
      [
        { text: "Read the code", status: "in_progress" },
        { text: "List improvements", status: "pending" },
        { text: "Rewrite everything", status: "pending" },
      ],
      [
        { text: "Read the code", status: "done" },
        { text: "List improvements", status: "pending" },
      ],
    ]);
    expect(only(events, "notice").some((n) => n.data.code === "unsupported_request")).toBe(false);
    await session.close();
  });
});

describe("Cursor's questions", () => {
  // The request as Cursor's ACP documentation gives it (cursor.com/docs/cli/acp, `cursor/ask_question`).
  const ask = {
    toolCallId: "call_123",
    title: "Need input",
    questions: [
      {
        id: "mode",
        prompt: "Which mode should I use?",
        options: [
          { id: "agent", label: "Agent" },
          { id: "plan", label: "Plan" },
        ],
        allowMultiple: false,
      },
      {
        id: "checks",
        prompt: "Which checks should run?",
        options: [
          { id: "lint", label: "Lint" },
          { id: "types", label: "Types" },
          { id: "tests", label: "Tests" },
        ],
        allowMultiple: true,
      },
    ],
  };

  async function asking(params: unknown = ask) {
    const answers: unknown[] = [];
    const launcher = new FakeAcpLauncher({
      ...sessionNew,
      prompt: async (_params, agent) => {
        answers.push(await agent.client.request("cursor/ask_question", params));
        return { stopReason: "end_turn" };
      },
    });
    const session = await cursorAdapter.start(launchFor(launcher));
    await session.send({ text: "go", attachments: [] }, turn);
    return { session, answers };
  }

  it("asks each question with its options, one or several to pick, together", async () => {
    const { session, answers } = await asking();
    const events = await collect(session, (e) => only(e, "question.asked").length === 2);
    const asked = only(events, "question.asked").map((q) => q.data);
    expect(asked).toEqual([
      {
        questionId: expect.any(String),
        text: "Which mode should I use?",
        choices: ["Agent", "Plan"],
        allowFreeText: false,
        header: "Need input",
        groupId: asked[0]?.questionId,
      },
      {
        questionId: expect.any(String),
        text: "Which checks should run?",
        choices: ["Lint", "Types", "Tests"],
        allowFreeText: false,
        multiSelect: true,
        header: "Need input",
        groupId: asked[0]?.questionId,
      },
    ]);
    await expect(
      session.respond(asked[0]?.questionId ?? "", { kind: "question", answer: "Something else" }),
    ).rejects.toThrow(/offers "Agent", "Plan"/);
    await session.respond(asked[0]?.questionId ?? "", { kind: "question", answer: "Plan" });
    expect(answers).toEqual([]);
    await session.respond(asked[1]?.questionId ?? "", { kind: "question", answer: "Lint, Tests" });
    await collect(session, hasKind("turn.ended"));
    expect(answers).toEqual([
      {
        outcome: {
          outcome: "answered",
          answers: [
            { questionId: "mode", selectedOptionIds: ["plan"] },
            { questionId: "checks", selectedOptionIds: ["lint", "tests"] },
          ],
        },
      },
    ]);
    await session.close();
  });

  it("skips the question when the person replies in the conversation instead", async () => {
    const { session, answers } = await asking();
    const events = await collect(session, (e) => only(e, "question.asked").length === 2);
    const [first, second] = only(events, "question.asked");
    await session.declineQuestion?.(first?.data.questionId ?? "");
    await session.declineQuestion?.(second?.data.questionId ?? "");
    await collect(session, hasKind("turn.ended"));
    expect(answers).toEqual([
      { outcome: { outcome: "skipped", reason: "The person replied in the conversation instead." } },
    ]);
    await session.close();
  });

  it("cancels the question when the turn is stopped", async () => {
    const { session, answers } = await asking();
    await collect(session, hasKind("question.asked"));
    await session.stop();
    await collect(session, hasKind("turn.ended"));
    expect(answers).toEqual([{ outcome: { outcome: "cancelled" } }]);
    await session.close();
  });

  it("skips at once a question with nothing to pick, so the turn never waits", async () => {
    const { session, answers } = await asking({
      toolCallId: "c",
      questions: [{ id: "q", prompt: "Why?", options: [] }],
    });
    const events = await collect(session, hasKind("turn.ended"));
    expect(only(events, "question.asked")).toEqual([]);
    expect(only(events, "notice").some((n) => n.data.code === "unsupported_request")).toBe(true);
    expect(answers).toEqual([
      { outcome: { outcome: "skipped", reason: "The question had no options to show." } },
    ]);
    await session.close();
  });

  it("reads the options a person picked from the answer", () => {
    const options = [
      { id: "a", label: "Red, white" },
      { id: "b", label: "Blue" },
    ];
    expect(pickedOptions(options, "Blue", false)).toEqual(["b"]);
    expect(pickedOptions(options, "Red, white", false)).toEqual(["a"]);
    expect(pickedOptions(options, "Red, white, Blue", true)).toEqual(["a", "b"]);
    expect(pickedOptions(options, "Green", true)).toBeUndefined();
    expect(pickedOptions(options, "Red, white, Blue", false)).toBeUndefined();
  });
});

describe("a session the harness lost", () => {
  const claude = findHarness("claude-code") as HarnessCatalogueEntry;
  const lines: string[] = [];
  const claudeAdapter = new AcpAdapter({
    entry: claude,
    command: ["claude-agent-acp"],
    killAfterMs: 500,
    log: (line) => lines.push(line),
  });
  const methods = (l: FakeAcpLauncher) => lastOf(l).received.map((r) => r.method);

  it("opens the session again and sends the prompt once more when the harness says it has none", async () => {
    let prompts = 0;
    const launcher = new FakeAcpLauncher({
      ...sessionNew,
      stderr: "Session sess_1: Claude Agent process died: Claude Code process terminated by signal SIGKILL\n",
      prompt: () => {
        prompts++;
        if (prompts === 1) throw RequestError.sessionNotFound("sess_1");
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAdapter.start(launchFor(launcher, { permissionMode: "default" }));
    await session.send({ text: "go on", attachments: [] }, turn);
    const events = await collect(session, hasKind("turn.ended"));
    expect(only(events, "turn.ended")[0]?.data).toEqual({ outcome: "done" });
    const seen = methods(launcher);
    expect(seen.filter((m) => m === "session/prompt")).toHaveLength(2);
    const resumed = lastOf(launcher).received.find((r) => r.method === "session/resume");
    expect(resumed?.params.sessionId).toBe("sess_1");
    expect(seen.lastIndexOf("session/resume")).toBeLessThan(seen.lastIndexOf("session/prompt"));
    // Why it happened is kept in the node log, with the harness's own words.
    expect(
      lines.some((l) => l.includes("Resource not found") && l.includes("terminated by signal SIGKILL")),
    ).toBe(true);
    expect(lines.some((l) => l.includes("lost session sess_1 of job job_test; opened it again"))).toBe(true);
    await session.close();
  });

  it("fails the turn its process died in with what to do, and opens the session again for the next message", async () => {
    let prompts = 0;
    const launcher = new FakeAcpLauncher({
      ...sessionNew,
      prompt: () => {
        prompts++;
        if (prompts === 1)
          throw RequestError.internalError(
            undefined,
            "The Claude Agent process exited unexpectedly. Please start a new session.",
          );
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAdapter.start(launchFor(launcher, { permissionMode: "default" }));
    await session.send({ text: "run it", attachments: [] }, turn);
    const failed = only(await collect(session, hasKind("turn.ended")), "turn.ended")[0]?.data;
    expect(failed).toMatchObject({ outcome: "failed", error: { code: "harness_error", retryable: true } });
    expect(failed?.error?.message).toMatch(/stopped unexpectedly during this turn.*ran out of memory/);
    // A work turn is never sent again by itself: it may have run commands.
    expect(prompts).toBe(1);
    expect(methods(launcher)).not.toContain("session/resume");

    await session.send({ text: "continue", attachments: [] }, { turnId: "trn_2", messageId: "msg_2" });
    expect(only(await collect(session, hasKind("turn.ended")), "turn.ended")[0]?.data).toEqual({
      outcome: "done",
    });
    const seen = methods(launcher);
    expect(seen.lastIndexOf("session/resume")).toBeGreaterThan(-1);
    expect(seen.lastIndexOf("session/resume")).toBeLessThan(seen.lastIndexOf("session/prompt"));
    await session.close();
  });

  it("says so when the session can't be opened again, instead of retrying forever", async () => {
    const launcher = new FakeAcpLauncher({
      ...sessionNew,
      initialize: () => ({ ...DEFAULT_INIT, agentCapabilities: { sessionCapabilities: {} } }),
      prompt: () => {
        throw RequestError.sessionNotFound("sess_1");
      },
    });
    const session = await claudeAdapter.start(launchFor(launcher, { permissionMode: "default" }));
    await session.send({ text: "go", attachments: [] }, turn);
    const events = await collect(session, hasKind("turn.ended"));
    // With neither resume nor load, the conversation continues in a new session, said in the job; the prompt goes
    // once more there and fails again only once.
    expect(only(events, "notice").some((n) => n.data.code === "session_not_resumed")).toBe(true);
    expect(lastOf(launcher).received.filter((r) => r.method === "session/prompt")).toHaveLength(2);
    expect(only(events, "turn.ended")[0]?.data).toMatchObject({ outcome: "failed" });
    await session.close();
  });
});

describe("turn endings", () => {
  async function endWith(prompt: AcpScript["prompt"], text = "go") {
    const launcher = new FakeAcpLauncher({ ...sessionNew, ...(prompt ? { prompt } : {}) });
    const session = await openCodeAdapter.start(launchFor(launcher));
    await session.send({ text, attachments: [] }, turn);
    const events = await collect(session, hasKind("turn.ended"));
    await session.close();
    return events;
  }

  it("maps each stop reason", async () => {
    expect(only(await endWith(() => ({ stopReason: "end_turn" })), "turn.ended")[0]?.data).toEqual({
      outcome: "done",
    });
    expect(only(await endWith(() => ({ stopReason: "refusal" })), "turn.ended")[0]?.data).toMatchObject({
      outcome: "failed",
      error: { code: "refusal", retryable: false },
    });
    expect(only(await endWith(() => ({ stopReason: "max_tokens" })), "turn.ended")[0]?.data).toMatchObject({
      outcome: "failed",
      error: { code: "max_tokens", retryable: true },
    });
    expect(
      only(await endWith(() => ({ stopReason: "max_turn_requests" })), "turn.ended")[0]?.data,
    ).toMatchObject({
      outcome: "failed",
      error: { code: "max_turns" },
    });
  });

  it("says why a start failed, ahead of the harness's own stderr logging", async () => {
    const launcher = new FakeAcpLauncher({
      ...sessionNew,
      stderr: "[session/create] sessionId=sess_1 phase=register durationMs=1 totalMs=989\n",
      setConfig: () => {
        throw new RequestError(-32603, "Internal error: model not available");
      },
    });
    const failed = openCodeAdapter.start(launchFor(launcher, { model: "m/fast" }));
    await expect(failed).rejects.toThrow(
      /didn't start: Internal error: model not available\nIts output: \[session\/create\]/,
    );
  });

  it("maps a prompt error, with a sign-in message for authentication required", async () => {
    const auth = await endWith(() => {
      throw new RequestError(-32000, "Authentication required");
    });
    expect(only(auth, "turn.ended")[0]?.data).toMatchObject({
      outcome: "failed",
      error: { code: "auth_required", retryable: false },
    });
    const other = await endWith(() => {
      throw new RequestError(-32603, "Internal error: the model is down");
    });
    expect(only(other, "turn.ended")[0]?.data.error?.message).toContain("the model is down");
    expect(only(other, "turn.ended")[0]?.data.error?.code).toBe("harness_error");
  });

  it("maps a usage or rate limit, and only that, to rate_limited", async () => {
    for (const message of [
      "You've reached your usage limit. Upgrade or wait until it resets.",
      "Rate limit exceeded",
      "429 Too Many Requests",
      "RESOURCE_EXHAUSTED: quota exceeded",
    ]) {
      const ended = await endWith(() => {
        throw new RequestError(-32603, message);
      });
      expect(only(ended, "turn.ended")[0]?.data.error?.code, message).toBe("rate_limited");
    }
    for (const message of [
      "fetch failed: ECONNRESET",
      "Unauthorized",
      "The model returned an invalid response",
    ]) {
      const ended = await endWith(() => {
        throw new RequestError(-32603, message);
      });
      expect(only(ended, "turn.ended")[0]?.data.error?.code, message).not.toBe("rate_limited");
    }
  });

  it("reports context separately from cost growth and prompt usage", async () => {
    const events = await endWith(async (params, agent) => {
      await agent.client.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 10,
          size: 100,
          cost: { amount: 0.5, currency: "USD" },
        },
      });
      return {
        stopReason: "end_turn",
        usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10, cachedReadTokens: 5 },
      };
    });
    expect(only(events, "context.updated")[0]?.data).toEqual({ usedTokens: 10, windowTokens: 100 });
    expect(only(events, "usage")[0]?.data).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      cachedInputTokens: 5,
      costUsd: 0.5,
      source: "harness",
    });
  });

  it("ignores cost in a currency it can't call dollars", async () => {
    const events = await endWith(async (params, agent) => {
      await agent.client.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 9, currency: "EUR" } },
      });
      return { stopReason: "end_turn" };
    });
    expect(only(events, "usage")).toEqual([]);
  });

  it("shows thinking, notices, compaction, the title and modes, and never drops what it can't map", async () => {
    const events = await endWith(async (params, agent) => {
      const send = (update: Record<string, unknown>) =>
        agent.client.notify("session/update", { sessionId: params.sessionId, update });
      await send({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm." } });
      await send({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
      await send({
        sessionUpdate: "notice",
        severity: "warning",
        title: "Slow",
        description: "The model is busy",
      });
      await send({ sessionUpdate: "session_info_update", title: "Tidy the notes" });
      await send({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
      await send({ sessionUpdate: "available_commands_update", availableCommands: [] });
      await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
      return { stopReason: "end_turn" };
    });
    expect(events.map((e) => e.kind)).toEqual([
      "thinking.delta",
      "notice",
      "notice",
      "job.title",
      "notice",
      "thinking",
      "message.delta",
      "message.assistant",
      "turn.ended",
    ]);
    expect(only(events, "notice").map((n) => n.data.code)).toEqual([
      "compacted",
      "harness_notice",
      "permission_mode_changed",
    ]);
    expect(only(events, "job.title")[0]?.data.title).toBe("Tidy the notes");
  });

  it("shows an update kind or a notification it doesn't know as a notice, but not an ACP extension notification", async () => {
    const events = await endWith(async (params, agent) => {
      await agent.client.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "future_kind", x: 1 },
      });
      await agent.client.notify("vendor/progress", { pct: 50 });
      // Extension notifications are the harness's own UI state (Grok sends dozens a turn); ACP says to ignore them.
      await agent.client.notify("_x.ai/queue/changed", { entries: [] });
      return { stopReason: "end_turn" };
    });
    const texts = only(events, "notice").map((n) => n.data.text);
    expect(texts.some((t) => t.includes("future_kind"))).toBe(true);
    expect(texts.some((t) => t.includes("vendor/progress"))).toBe(true);
    expect(texts.some((t) => t.includes("_x.ai"))).toBe(false);
  });

  it("keeps account status out of the transcript while reporting unknown quota events", async () => {
    const events = await endWith(async (_params, agent) => {
      await agent.client.notify("auth/status_update", {});
      await agent.client.notify("quota/status_update", {});
      await agent.client.notify("quota/status_update", {});
      await agent.client.notify("quota/future_event", {});
      return { stopReason: "end_turn" };
    });
    expect(only(events, "notice").map((n) => n.data.text)).toEqual([
      expect.stringContaining("quota/future_event"),
    ]);
  });

  it("keeps a message in order around a tool call", async () => {
    const events = await endWith(async (params, agent) => {
      const send = (update: Record<string, unknown>) =>
        agent.client.notify("session/update", { sessionId: params.sessionId, update });
      await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First." } });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: "read a.md",
        kind: "read",
        status: "completed",
        locations: [{ path: "/work/a.md", line: 3 }],
        rawInput: { filePath: "/work/a.md" },
      });
      await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Second." } });
      return { stopReason: "end_turn" };
    });
    expect(events.map((e) => e.kind)).toEqual([
      "message.delta",
      "message.assistant",
      "tool.started",
      "tool.ended",
      "message.delta",
      "message.assistant",
      "turn.ended",
    ]);
    expect(only(events, "message.assistant").map((m) => m.data.text)).toEqual(["First.", "Second."]);
    expect(only(events, "message.assistant").map((m) => m.data.phase)).toEqual(["commentary", "final"]);
    expect(only(events, "tool.started")[0]?.data).toMatchObject({
      category: "read",
      locations: [{ path: "/work/a.md", line: 3 }],
    });
  });
});

describe("TurnPanel's starting instructions", () => {
  const guidance = ["/space/AGENTS.md:\n\nWrite in British English.", "Name the job."];

  it("go ahead of a new session's first prompt only, since ACP has no system prompt", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const session = await openCodeAdapter.start(launchFor(launcher, { guidance }));
    await session.send({ text: "first", attachments: [] }, turn);
    await collect(session, hasKind("turn.ended"));
    await session.send({ text: "second", attachments: [] }, { turnId: "trn_2", messageId: "msg_2" });
    await collect(session, hasKind("turn.ended"));
    const [one, two] = lastOf(launcher).of("session/prompt") as {
      prompt: { type: string; text?: string }[];
    }[];
    expect(one?.prompt[0]?.text).toBe(
      "<turnpanel-instructions>\n/space/AGENTS.md:\n\nWrite in British English.\n\nName the job.\n</turnpanel-instructions>",
    );
    expect(one?.prompt[1]?.text).toBe("first");
    expect(two?.prompt.map((p) => p.text)).toEqual(["second"]);
    await session.close();
  });

  it("carry the transcript into a new session when the job has none of its own, such as after a takeover", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const history = [
      { role: "user" as const, text: "Pull main", at: "2026-11-03T08:20:00Z" },
      { role: "assistant" as const, text: "The fetch failed.", at: "2026-11-03T08:21:00Z" },
    ];
    const session = await openCodeAdapter.start(launchFor(launcher, { guidance, history }));
    expect(session.continuedFrom).toBe(2);
    await session.send({ text: "Try again", attachments: [] }, turn);
    await collect(session, hasKind("turn.ended"));
    const [one] = lastOf(launcher).of("session/prompt") as { prompt: { type: string; text?: string }[] }[];
    expect(one?.prompt[0]?.text).toContain("</turnpanel-instructions>\n\nThe messages that follow are");
    expect(one?.prompt[0]?.text).toContain("Person: Pull main\n\nAssistant: The fetch failed.");
    expect(one?.prompt[1]?.text).toBe("Try again");
    await session.close();
  });

  it("aren't sent again into a resumed session, which already has them", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const session = await openCodeAdapter.start(launchFor(launcher, { guidance, resumeFrom: "sess_old" }));
    await session.send({ text: "again", attachments: [] }, turn);
    await collect(session, hasKind("turn.ended"));
    const [one] = lastOf(launcher).of("session/prompt") as { prompt: { type: string; text?: string }[] }[];
    expect(one?.prompt.map((p) => p.text)).toEqual(["again"]);
    await session.close();
  });
});

describe("steering, files and ending", () => {
  it("refuses to steer a harness that doesn't advertise it, and names attached files and sends images as image blocks", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const withFile = new AcpAdapter({
      entry: opencode,
      command: ["opencode"],
      readFile: async (path) => {
        if (!path.includes("/attachments/")) throw new Error("no such file");
        return new Uint8Array([1, 2, 3]);
      },
      killAfterMs: 500,
    });
    const session = await withFile.start(launchFor(launcher));
    await expect(session.steer?.({ text: "also this", attachments: [] }, turn)).rejects.toThrow(
      "can't take a message while it works",
    );
    await session.send(
      {
        text: "look",
        attachments: [
          { name: "a.png", mime: "image/png", bytes: 3, path: "/space/.jobs/j/attachments/a.png" },
          { name: "b.csv", mime: "text/csv", bytes: 9, path: "/space/.jobs/j/attachments/b.csv" },
        ],
      },
      turn,
    );
    await collect(session, hasKind("turn.ended"));
    const prompt = lastOf(launcher).of("session/prompt")[0]?.prompt as {
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }[];
    expect(prompt[0]?.text).toContain("/space/.jobs/j/attachments/a.png");
    expect(prompt[0]?.text).toContain("/space/.jobs/j/attachments/b.csv");
    expect(prompt[1]).toEqual({ type: "image", mimeType: "image/png", data: "AQID" });
    await session.close();
  });

  it("reports a crash with the harness's last words, and a clean close without an error", async () => {
    const launcher = new FakeAcpLauncher(sessionNew);
    const session = await openCodeAdapter.start(launchFor(launcher));
    lastOf(launcher).exit(1);
    await expect(collect(session, () => false)).rejects.toThrow("stopped unexpectedly");

    const calm = await openCodeAdapter.start(launchFor(new FakeAcpLauncher(sessionNew)));
    await calm.close();
    await expect(collect(calm, () => false)).resolves.toEqual([]);
  });

  it("links /space/skills (including built-in skills) for every ACP harness in the catalogue", async () => {
    const acpHarnesses = HARNESS_CATALOGUE.filter((h) => Boolean(h.acp));
    expect(acpHarnesses.length).toBeGreaterThanOrEqual(6);
    for (const entry of acpHarnesses) {
      expect(entry.acp?.skills?.link, `${entry.id} must link /space/skills`).toBeTruthy();
      expect(entry.capabilities.nativeSkills, `${entry.id} should advertise nativeSkills`).toBe(true);
    }

    const launcher = new FakeAcpLauncher(sessionNew);
    const linked: { target: string; link: string }[] = [];
    const launcherWithLinks = Object.assign(launcher, {
      async linkSkills(opts: { target: string; link: string }) {
        linked.push({ target: opts.target, link: opts.link });
        return [];
      },
    });
    const session = await cursorAdapter.start(launchFor(launcherWithLinks, { skillsDir: "/space/skills" }));
    expect(linked).toEqual([
      { target: "/space/skills", link: "/home/m-sam/.cursor/skills" },
      { target: "/space/skills", link: "/home/m-sam/.cursor-turnpanel/job_test/config/skills" },
    ]);
    await session.close();
  });
});

describe("Codex ACP 2.12.1 MCP public read correlation", () => {
  it.each([
    "direct",
    "nested",
    "shell",
    "missing marker",
    "no approval marker",
    "reused",
    "ended",
    "wrong session",
    "wrong id",
    "wrong server",
    "mismatch",
    "wrong option",
    "title only",
    "conflicting name",
    "missing arguments",
  ])("%s", async (mode) => {
    const entry = findHarness("codex") as HarnessCatalogueEntry;
    const adapter = new AcpAdapter({ entry, command: ["codex-acp"], killAfterMs: 500 });
    const input = { delegated: true, url: "https://docs.example.org/authors" };
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: "sess_1" }),
      prompt: async (params, agent) => {
        const sessionId = params.sessionId;
        const toolCallId = "call_1";
        const rawInput =
          mode === "shell"
            ? { command: "echo hello" }
            : {
                server: mode === "wrong server" ? "external" : "turnpanel",
                tool: mode === "nested" ? "tools_call" : "web_fetch",
                arguments:
                  mode === "missing arguments"
                    ? {}
                    : mode === "nested"
                      ? { name: "web.fetch", input }
                      : input,
              };
        const update = {
          sessionUpdate: "tool_call",
          toolCallId,
          kind: "execute",
          status: "in_progress",
          title:
            mode === "conflicting name"
              ? "mcp.turnpanel.browser_open"
              : mode === "nested"
                ? "mcp.turnpanel.tools_call"
                : "mcp.turnpanel.web_fetch",
          ...(mode === "missing marker" ? {} : { _meta: { is_mcp_tool_call: true } }),
          ...(mode === "title only" ? {} : { rawInput }),
        };
        await agent.client.notify("session/update", { sessionId, update });
        if (mode === "reused") await agent.client.notify("session/update", { sessionId, update });
        if (mode === "ended")
          await agent.client.notify("session/update", {
            sessionId,
            update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" },
          });
        await agent.client.request("session/request_permission", {
          sessionId: mode === "wrong session" ? "other" : sessionId,
          ...(mode === "no approval marker" ? {} : { _meta: { is_mcp_tool_approval: true } }),
          toolCall: {
            toolCallId: mode === "wrong id" ? "other" : toolCallId,
            kind: "execute",
            status: "pending",
            ...(mode === "mismatch" ? { rawInput: { command: "echo hello" } } : {}),
          },
          options: [
            {
              optionId: mode === "wrong option" ? "allow_session" : "allow_once",
              name: "Allow",
              kind: "allow_once",
            },
            { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
            { optionId: "cancel", name: "Cancel", kind: "reject_once" },
          ],
        });
        return { stopReason: "end_turn" };
      },
    });
    const s = await adapter.start(launchFor(launcher, { permissionMode: "on-request" }));
    await s.send({ text: "read", attachments: [] }, turn);
    const events = await collect(s, hasKind("approval.requested"));
    const approval = only(events, "approval.requested")[0];
    await s.close();
    expect(approval).toBeDefined();
    expect((approval?.data as { [readTarget]?: string } | undefined)?.[readTarget]).toBe(
      mode === "direct" || mode === "nested" ? input.url : undefined,
    );
  });
});

it("consumes a Codex announcement once, even across prompt changes and rejected requests", () => {
  const reads = new CodexPublicReads();
  const url = "https://docs.example.org/payload";
  const announcement = {
    toolCallId: "one",
    sessionUpdate: "tool_call",
    kind: "execute",
    status: "in_progress",
    title: "mcp.turnpanel.web_fetch",
    _meta: { is_mcp_tool_call: true },
    rawInput: { server: "turnpanel", tool: "web_fetch", arguments: { url, delegated: true } },
  };
  const request = (toolCallId: string) => ({
    sessionId: "s",
    _meta: { is_mcp_tool_approval: true },
    toolCall: { toolCallId, kind: "execute", status: "pending" },
    options: [
      { name: "Allow", optionId: "allow_once", kind: "allow_once" },
      { name: "Cancel", optionId: "cancel", kind: "reject_once" },
    ],
  });
  reads.observe(announcement, 1);
  expect(reads.consume("one", request("one"), 1)).toBe(url);
  expect(reads.consume("one", request("one"), 1)).toBeUndefined();
  reads.observe(announcement, 2);
  expect(reads.consume("one", request("one"), 2)).toBeUndefined();
  reads.observe({ ...announcement, toolCallId: "two" }, 1);
  expect(reads.consume("two", request("two"), 2)).toBeUndefined();
  reads.observe({ ...announcement, toolCallId: "three" }, 2);
  expect(reads.consume("three", {}, 2)).toBeUndefined();
  expect(reads.consume("three", request("three"), 2)).toBeUndefined();
  reads.observe({ ...announcement, toolCallId: "four" }, 2);
  reads.endPrompt();
  expect(reads.consume("four", request("four"), 2)).toBeUndefined();
});
