import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import { completeWithAgent } from "../background-completion.js";
import { FakeProcess } from "../fake-process.js";
import type { HarnessEvent, HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter } from "./acp-adapter.js";
import { type AcpScript, DEFAULT_INIT, FakeAcpLauncher, type FakeAcpProcess } from "./fake-acp-agent.js";
import { formAnswer, questionsOfForm } from "./form-questions.js";

// What Claude Code's and Codex's own protocol adapters did until ticket #157, as the ACP adapter does it through
// claude-agent-acp and codex-acp (harnesses.md section 1). The fake agent speaks real ACP, in the packages' shapes.

const claude = findHarness("claude-code") as HarnessCatalogueEntry;
const codex = findHarness("codex") as HarnessCatalogueEntry;
const claudeAcp = new AcpAdapter({
  entry: claude,
  command: ["claude-agent-acp"],
  harnessExecutable: "claude",
  killAfterMs: 500,
  readFile: async (path) => {
    if (path === "/work/.claude/commands/review.md")
      return new TextEncoder().encode("---\ndescription: Review\n---\nReview $ARGUMENTS carefully.");
    throw new Error("no such file");
  },
});
const codexAcp = new AcpAdapter({
  entry: codex,
  command: ["codex-acp"],
  harnessExecutable: "codex",
  killAfterMs: 500,
});
const turn = { turnId: "trn_1", messageId: "msg_1" };
const ROOT = "sess_root";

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
const ended = (events: HarnessEvent[]) => events.some((e) => e.kind === "turn.ended" && !e.subagent);
const has = (kind: string) => (events: HarnessEvent[]) => events.some((e) => e.kind === kind);
type Agent = Parameters<NonNullable<AcpScript["prompt"]>>[1];
const update = (agent: Agent, u: Record<string, unknown>, sessionId = ROOT) =>
  agent.client.notify("session/update", { sessionId, update: u });

/** claude-agent-acp's form for AskUserQuestion with one question. */
const claudeQuestion = {
  mode: "form",
  sessionId: ROOT,
  toolCallId: "toolu_1",
  message: "Which format?",
  requestedSchema: {
    type: "object",
    properties: {
      question_0: {
        type: "string",
        title: "Format",
        oneOf: [
          { const: "PDF", title: "PDF", description: "print" },
          { const: "HTML", title: "HTML", description: "web" },
        ],
      },
      question_0_custom: { type: "string", title: "Other", description: "Type your own answer." },
    },
  },
};

/** codex-acp's form for request_user_input with two questions. */
const codexQuestions = {
  sessionId: ROOT,
  toolCallId: "call_1",
  mode: "form",
  message: "Codex needs your input to continue.",
  requestedSchema: {
    type: "object",
    properties: {
      format: {
        title: "Which format?",
        description: "Format",
        _meta: { codex: { isOther: true } },
        type: "string",
        oneOf: [
          { const: "PDF", title: "PDF", description: "Print" },
          { const: "None of the above", title: "None of the above", description: "Use the note." },
        ],
      },
      format_note: {
        type: "string",
        title: "Note",
        _meta: { codex: { questionId: "format", role: "user_note" } },
      },
      parts: {
        title: "Which parts?",
        type: "array",
        items: {
          anyOf: [
            { const: "Intro", title: "Intro" },
            { const: "Body", title: "Body" },
          ],
        },
      },
    },
  },
};

describe("questions asked as a form", () => {
  it("reads Claude Code's and Codex's question forms, and leaves other forms alone", () => {
    expect(questionsOfForm(claudeQuestion)).toEqual([
      {
        key: "question_0",
        text: "Which format?",
        header: "Format",
        choices: [
          { value: "PDF", label: "PDF", description: "print" },
          { value: "HTML", label: "HTML", description: "web" },
        ],
        multi: false,
        noteKey: "question_0_custom",
      },
    ]);
    expect(
      questionsOfForm(codexQuestions)?.map((q) => [q.key, q.text, q.multi, q.noteKey, q.otherValue]),
    ).toEqual([
      ["format", "Which format?", false, "format_note", "None of the above"],
      ["parts", "Which parts?", true, undefined, undefined],
    ]);
    expect(
      questionsOfForm({ requestedSchema: { properties: { name: { type: "string", title: "Name" } } } }),
    ).toBeUndefined();
  });

  it("answers with the choice, the choices joined, or a typed answer where the question takes one", () => {
    const [format, parts] = questionsOfForm(codexQuestions) ?? [];
    if (!format || !parts) throw new Error("no questions");
    expect(formAnswer(format, "PDF")).toEqual({ format: "PDF" });
    expect(formAnswer(format, "Plain text")).toEqual({
      format: "None of the above",
      format_note: "Plain text",
    });
    expect(formAnswer(parts, "Intro, Body")).toEqual({ parts: ["Intro", "Body"] });
    expect(formAnswer(parts, "Appendix")).toBeUndefined();
    const [custom] = questionsOfForm(claudeQuestion) ?? [];
    if (!custom) throw new Error("no question");
    expect(formAnswer(custom, "Markdown")).toEqual({ question_0_custom: "Markdown" });
  });

  it("asks Codex's questions together and answers the form once every one is answered", async () => {
    let answer: unknown;
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        answer = await agent.client.request("elicitation/create", codexQuestions);
        return { stopReason: "end_turn" };
      },
    });
    const session = await codexAcp.start(launchFor(launcher, { permissionMode: "never" }));
    await session.send({ text: "Ask me", attachments: [] }, turn);
    const asked = await collect(session, (e) => e.filter((x) => x.kind === "question.asked").length === 2);
    const [first, second] = asked.filter((e) => e.kind === "question.asked");
    if (first?.kind !== "question.asked" || second?.kind !== "question.asked")
      throw new Error("no questions");
    expect(first.data).toMatchObject({
      text: "Which format?",
      header: "Format",
      choices: ["PDF"],
      allowFreeText: true,
      groupId: first.data.questionId,
    });
    expect(second.data).toMatchObject({
      multiSelect: true,
      allowFreeText: false,
      groupId: first.data.questionId,
    });
    await expect(
      session.respond(second.data.questionId, { kind: "question", answer: "Appendix" }),
    ).rejects.toThrow("pick one or more");
    await session.respond(first.data.questionId, { kind: "question", answer: "Plain text" });
    expect(answer).toBeUndefined();
    await session.respond(second.data.questionId, { kind: "question", answer: "Body" });
    await collect(session, ended);
    expect(answer).toEqual({
      action: "accept",
      content: { format: "None of the above", format_note: "Plain text", parts: ["Body"] },
    });
    await session.close();
  });

  it("tells the harness the questions went unanswered when the person replies in the chat", async () => {
    let answer: unknown;
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        answer = await agent.client.request("elicitation/create", claudeQuestion);
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Ask me", attachments: [] }, turn);
    const asked = (await collect(session, has("question.asked"))).find((e) => e.kind === "question.asked");
    if (asked?.kind !== "question.asked") throw new Error("no question");
    expect(asked.data).toMatchObject({ text: "Which format?", header: "Format", choices: ["PDF", "HTML"] });
    await session.declineQuestion?.(asked.data.questionId);
    await collect(session, ended);
    expect(answer).toEqual({ action: "decline" });
    await session.close();
  });
});

it.each([
  ["Claude Code", claudeAcp, "plan"],
  ["Codex", codexAcp, "untrusted"],
  ...(
    [
      ["opencode", "plan"],
      ["cursor", "plan"],
      ["grok", "ask"],
      ["antigravity", "ask"],
    ] as const
  ).map(
    ([id, mode]) =>
      [
        id,
        new AcpAdapter({
          entry: findHarness(id) as HarnessCatalogueEntry,
          command: [id],
          killAfterMs: 500,
        }),
        mode,
      ] as const,
  ),
] as const)(
  "runs %s background completions without granting tool permissions",
  async (_name, adapter, permissionMode) => {
    let permission: unknown;
    const launcher = new FakeAcpLauncher((start) => {
      if (start.label === "Codex user namespace probe") return { stderr: "" };
      return {
        newSession: () => ({ sessionId: ROOT }),
        prompt: async (_params, agent) => {
          permission = await agent.client.request("session/request_permission", {
            sessionId: ROOT,
            toolCall: { toolCallId: "write", kind: "edit" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
          await update(agent, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "A curated result" },
          });
          return { stopReason: "end_turn" };
        },
      };
    });
    const start = launcher.start.bind(launcher);
    launcher.start = async (options) => {
      if (options.label !== "Codex user namespace probe") return start(options);
      const probe = new FakeProcess();
      probe.exit(0);
      return probe;
    };
    const launch = launchFor(launcher, { permissionMode });
    await expect(completeWithAgent(adapter, launch, "Summarize this.")).resolves.toBe("A curated result");
    expect(permission).toEqual({ outcome: { outcome: "cancelled" } });
    expect(lastOf(launcher).of("session/new")[0]?.mcpServers).toEqual([]);
    const env = launcher.starts[0]?.env ?? {};
    expect(env.TURNPANEL_MCP_TOKEN).toBeUndefined();
    if (adapter === codexAcp)
      expect(JSON.parse(env.CODEX_CONFIG ?? "{}")).toMatchObject({
        mcp_servers: {},
        sandbox_mode: "read-only",
        approval_policy: "never",
      });
    else if (adapter === claudeAcp)
      expect(lastOf(launcher).of("session/new")[0]?._meta).toMatchObject({
        claudeCode: { options: { tools: [], settingSources: [], strictMcpConfig: true } },
      });
    if (adapter.id === "opencode")
      expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}")).toMatchObject({ permission: { "*": "deny" } });
    if (adapter.id === "grok") expect(env.GROK_SANDBOX).toBe("strict");
  },
);

describe("Claude Code's approvals through claude-agent-acp", () => {
  const permission = (agent: Agent, toolCall: Record<string, unknown>, options: Record<string, unknown>[]) =>
    agent.client.request("session/request_permission", { sessionId: ROOT, toolCall, options });
  const yes = { optionId: "allow-once", name: "Yes", kind: "allow_once" };
  const no = { optionId: "reject", name: "No", kind: "reject_once" };

  it("asks to approve a plan with the plan as its detail, and leaves the mode to the job", async () => {
    let answer: unknown;
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        await update(agent, {
          sessionUpdate: "tool_call",
          toolCallId: "toolu_plan",
          name: "ExitPlanMode",
          title: "Approve Plan",
          kind: "switch_mode",
          status: "pending",
          rawInput: { plan: "1. Write\n2. Check" },
        });
        answer = await permission(
          agent,
          { toolCallId: "toolu_plan", name: "ExitPlanMode", kind: "switch_mode", rawInput: {} },
          [
            { optionId: "exit-plan-default", name: "Yes, manually approve edits", kind: "allow_once" },
            { optionId: "exit-plan-auto", name: "Yes, and use auto mode", kind: "allow_always" },
            { optionId: "reject", name: "No, keep planning", kind: "reject_once" },
          ],
        );
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher, { permissionMode: "plan" }));
    await session.send({ text: "Plan it", attachments: [] }, turn);
    const asked = (await collect(session, has("approval.requested"))).find(
      (e) => e.kind === "approval.requested",
    );
    if (asked?.kind !== "approval.requested") throw new Error("no approval");
    expect(asked.data).toMatchObject({
      plan: true,
      title: "Approve this plan?",
      detail: "1. Write\n2. Check",
      options: [
        { id: "exit-plan-default", label: "Approve plan", kind: "allow_once" },
        { id: "reject", label: "Keep planning", kind: "reject_once" },
      ],
    });
    await session.respond(asked.data.approvalId, { kind: "approval", optionId: "exit-plan-default" });
    await collect(session, ended);
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "exit-plan-default" } });
    await session.close();
  });

  it("keeps an 'always' Claude Code keeps for the session, and offers its own for a command it would write to the project", async () => {
    const answers: unknown[] = [];
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        answers.push(
          await permission(agent, { toolCallId: "t1", title: "Write a.txt", kind: "edit", rawInput: {} }, [
            yes,
            {
              optionId: "allow-with-updates",
              name: "Yes, allow all edits during this session",
              kind: "allow_always",
            },
            no,
          ]),
        );
        const command = { title: "npm test", kind: "execute", rawInput: { command: "npm test" } };
        const options = [
          yes,
          {
            optionId: "allow-with-updates",
            name: "Yes, and don't ask again for npm test commands",
            kind: "allow_always",
          },
          no,
        ];
        answers.push(await permission(agent, { toolCallId: "t2", ...command }, options));
        // The same command again: TurnPanel's own "always" answers it.
        answers.push(await permission(agent, { toolCallId: "t3", ...command }, options));
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Go", attachments: [] }, turn);
    let events = await collect(session, has("approval.requested"));
    const first = events.find((e) => e.kind === "approval.requested");
    if (first?.kind !== "approval.requested") throw new Error("no approval");
    expect(first.data.options.map((o) => o.id)).toEqual(["allow-once", "allow-with-updates", "reject"]);
    await session.respond(first.data.approvalId, { kind: "approval", optionId: "allow-with-updates" });
    events = await collect(session, has("approval.requested"));
    const second = events.find((e) => e.kind === "approval.requested");
    if (second?.kind !== "approval.requested") throw new Error("no approval");
    expect(second.data.options.map((o) => [o.id, o.label])).toEqual([
      ["allow-once", "Yes"],
      ["turnpanel-always", "Always allow this command in this job"],
      ["reject", "No"],
    ]);
    await session.respond(second.data.approvalId, { kind: "approval", optionId: "turnpanel-always" });
    events = await collect(session, ended);
    expect(events.some((e) => e.kind === "approval.requested")).toBe(false);
    expect(answers).toEqual([
      { outcome: { outcome: "selected", optionId: "allow-with-updates" } },
      { outcome: { outcome: "selected", optionId: "allow-once" } },
      { outcome: { outcome: "selected", optionId: "allow-once" } },
    ]);
    await session.close();
  });

  it("passes a person's note with a refusal on as a message for the running turn", async () => {
    let release!: () => void;
    const steered = new Promise<void>((r) => (release = r));
    const launcher = new FakeAcpLauncher({
      initialize: () => ({ ...DEFAULT_INIT, _meta: { steering: { supported: true } } }),
      newSession: () => ({ sessionId: ROOT }),
      requests: {
        "_session/steering": () => {
          release();
          return { outcome: "injected" };
        },
      },
      prompt: async (_params, agent) => {
        await permission(
          agent,
          { toolCallId: "t1", title: "rm -rf build", kind: "execute", rawInput: { command: "rm -rf build" } },
          [yes, no],
        );
        await steered;
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Clean", attachments: [] }, turn);
    const asked = (await collect(session, has("approval.requested"))).find(
      (e) => e.kind === "approval.requested",
    );
    if (asked?.kind !== "approval.requested") throw new Error("no approval");
    expect(asked.data.options.find((o) => o.id === "reject")?.feedback).toBe(true);
    await session.respond(asked.data.approvalId, {
      kind: "approval",
      optionId: "reject",
      feedback: "Keep build.",
    });
    await collect(session, ended);
    expect(lastOf(launcher).of("_session/steering")[0]).toMatchObject({
      prompt: [{ type: "text", text: "I declined that. Keep build." }],
    });
    await session.close();
  });
});

describe("Claude Code's own messages and commands through claude-agent-acp", () => {
  const sdk = (agent: Agent, message: Record<string, unknown>) =>
    agent.client.notify("_claude/sdkMessage", { sessionId: ROOT, message });

  it("sends the project's own command as its prompt, and leaves Claude Code's own commands to it", async () => {
    const launcher = new FakeAcpLauncher({ newSession: () => ({ sessionId: ROOT }) });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "/review the parser", attachments: [] }, turn);
    await collect(session, ended);
    await session.send({ text: "/nothing-here", attachments: [] }, { turnId: "trn_2", messageId: "msg_2" });
    await collect(session, ended);
    const prompts = lastOf(launcher).of("session/prompt") as { prompt: { text?: string }[] }[];
    expect(prompts.map((p) => p.prompt.map((b) => b.text).join(""))).toEqual([
      "Review the parser carefully.",
      "/nothing-here",
    ]);
    await session.close();
  });

  it("says when it retries, and once when the account bills extra usage", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        await sdk(agent, { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10 });
        for (let i = 0; i < 2; i++)
          await sdk(agent, {
            type: "rate_limit_event",
            rate_limit_info: { status: "allowed", isUsingOverage: true },
          });
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Go", attachments: [] }, turn);
    const events = await collect(session, ended);
    expect(events.filter((e) => e.kind === "notice").map((e) => e.kind === "notice" && e.data.code)).toEqual([
      "retrying",
      "bills_extra",
    ]);
    await session.close();
  });

  it("fails a sub-agent stopped by a usage limit with when the limit resets", async () => {
    const resetsAt = Date.UTC(2030, 0, 1, 12) / 1000;
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        await update(agent, { sessionUpdate: "subagent_update", sessionId: "child", title: "Helper" });
        await update(
          agent,
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hm." } },
          "child",
        );
        await update(agent, {
          sessionUpdate: "subagent_update",
          sessionId: "child",
          state: {
            state: "idle",
            stopReason: "error",
            error: {
              code: -32603,
              message: "You've hit your session limit",
              data: { errorKind: "rate_limit", rateLimit: { status: "rejected", resetsAt } },
            },
          },
        });
        return { stopReason: "end_turn" };
      },
    });
    const session = await claudeAcp.start(launchFor(launcher));
    await session.send({ text: "Go", attachments: [] }, turn);
    const events = await collect(session, ended);
    expect(events.find((e) => e.kind === "turn.ended" && e.subagent)).toMatchObject({
      data: {
        outcome: "failed",
        error: { code: "rate_limited", resetsAt: new Date(resetsAt * 1000).toISOString() },
      },
    });
    await session.close();
  });
});

describe("Codex through codex-acp", () => {
  it("names TurnPanel's MCP server in Codex's own config, with its token only in the environment", async () => {
    const launcher = new FakeAcpLauncher({ newSession: () => ({ sessionId: ROOT }) });
    const session = await codexAcp.start(launchFor(launcher, { permissionMode: "never" }));
    const env = launcher.starts[0]?.env ?? {};
    expect(env.TURNPANEL_MCP_TOKEN).toBe("tp_job_secret");
    const config = JSON.parse(env.CODEX_CONFIG ?? "{}");
    expect(config.mcp_servers.turnpanel).toEqual({
      url: "http://turnpanel.internal/mcp/spaces/spc_test",
      bearer_token_env_var: "TURNPANEL_MCP_TOKEN",
      default_tools_approval_mode: "approve",
    });
    expect(config.features).toMatchObject({ memories: false, default_mode_request_user_input: true });
    expect(env.CODEX_CONFIG).not.toContain("tp_job_secret");
    expect(lastOf(launcher).of("session/new")[0]?.mcpServers).toEqual([]);
    await session.close();
  });

  it("filters repeated model resume warnings and keeps other Codex warnings", async () => {
    const warning = {
      sessionUpdate: "notice",
      severity: "warning",
      title: "This session was recorded with model `gpt-old` but is resuming with `gpt-new`.",
    };
    const launcher = new FakeAcpLauncher({
      initialize: () => ({ ...DEFAULT_INIT, agentCapabilities: { sessionCapabilities: { resume: {} } } }),
      resume: () => ({
        configOptions: [
          {
            id: "model",
            type: "select",
            category: "model",
            currentValue: "gpt-new",
            options: [{ value: "gpt-new", name: "New" }],
          },
        ],
      }),
      prompt: async (_params, agent) => {
        await update(agent, warning);
        await update(agent, warning);
        await update(agent, { ...warning, title: "An unrelated Codex warning." });
        return { stopReason: "end_turn" };
      },
    });
    const session = await codexAcp.start(
      launchFor(launcher, { resumeFrom: ROOT, model: "gpt-new", permissionMode: "never" }),
    );
    expect(JSON.parse(launcher.starts[0]?.env.CODEX_CONFIG ?? "{}")).toMatchObject({ model: "gpt-new" });
    expect(lastOf(launcher).of("session/resume")).toHaveLength(1);
    await session.send({ text: "Hello", attachments: [] }, turn);
    const events = await collect(session, ended);
    expect(events.filter((event) => event.kind === "notice").map((event) => event.data.text)).toEqual([
      "An unrelated Codex warning.",
    ]);
    await session.close();
  });

  it("fails a turn Codex ended with a system error, with what it said", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: async (_params, agent) => {
        await update(agent, {
          sessionUpdate: "session_info_update",
          _meta: { codex: { threadStatus: { type: "active" } } },
        });
        await update(agent, {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Warning: Model metadata not found.\n\nunexpected status 401 Unauthorized\n\n",
          },
        });
        await update(agent, {
          sessionUpdate: "session_info_update",
          _meta: { codex: { threadStatus: { type: "systemError" } } },
        });
        return { stopReason: "end_turn" };
      },
    });
    const session = await codexAcp.start(launchFor(launcher, { permissionMode: "never" }));
    await session.send({ text: "Hello", attachments: [] }, turn);
    const events = await collect(session, ended);
    expect(events.at(-1)).toMatchObject({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "auth_required" } },
    });
    await session.close();
  });

  it("fails a turn at a usage limit as one, for the job to wait for the reset", async () => {
    const launcher = new FakeAcpLauncher({
      newSession: () => ({ sessionId: ROOT }),
      prompt: () => {
        throw new RequestError(-32603, "Internal error", {
          message: "You've hit your usage limit.",
          codexErrorInfo: "usageLimitExceeded",
        });
      },
    });
    const session = await codexAcp.start(launchFor(launcher, { permissionMode: "never" }));
    await session.send({ text: "Hello", attachments: [] }, turn);
    const events = await collect(session, ended);
    expect(events.at(-1)).toMatchObject({
      kind: "turn.ended",
      data: { outcome: "failed", error: { code: "rate_limited", retryable: true } },
    });
    await session.close();
  });

  it.each(["untrusted", "never"])(
    "reports a missing Codex account without trying an absent key (%s)",
    async (permissionMode) => {
      const launcher = new FakeAcpLauncher({
        initialize: () => ({ ...DEFAULT_INIT, authMethods: [{ id: "api-key", name: "API key" }] }),
        newSession: () => {
          throw new RequestError(-32000, "Authentication required");
        },
      });
      await expect(codexAcp.start(launchFor(launcher, { permissionMode }))).rejects.toMatchObject({
        details: { reason: "auth_required" },
      });
      expect(lastOf(launcher).of("authenticate")).toEqual([]);
    },
  );

  it.each([undefined, "CODEX_API_KEY", "OPENAI_API_KEY"])(
    "keeps account sessions and authenticates only when requested (%s)",
    async (key) => {
      let ready = !key;
      const launcher = new FakeAcpLauncher({
        initialize: () => ({ ...DEFAULT_INIT, authMethods: [{ id: "api-key", name: "API key" }] }),
        newSession: () => {
          if (!ready) throw new RequestError(-32000, "Authentication required");
          return { sessionId: ROOT };
        },
        authenticate: () => {
          ready = true;
          return {};
        },
      });
      const session = await codexAcp.start(
        launchFor(launcher, { permissionMode: "untrusted", env: key ? { [key]: "fictional" } : {} }),
      );
      expect(lastOf(launcher).of("authenticate")).toEqual(key ? [{ methodId: "api-key" }] : []);
      await session.close();
    },
  );

  it("starts Codex in Ask first when a VM allows user namespaces", async () => {
    const launcher = new FakeAcpLauncher({ newSession: () => ({ sessionId: ROOT }) });
    const start = launcher.start.bind(launcher);
    launcher.start = async (opts) => {
      if (opts.label !== "Codex user namespace probe") return start(opts);
      const probe = new FakeProcess();
      probe.exit(0);
      return probe;
    };
    const session = await codexAcp.start(
      launchFor(launcher, { permissionMode: "untrusted", spaceRuntime: "vm" }),
    );
    expect(session.resumeRef).toBe(ROOT);
    await session.close();
  });

  it("checks Codex's sandbox can run before a mode that asks, and refuses where it can't", async () => {
    const launcher = new FakeAcpLauncher({ newSession: () => ({ sessionId: ROOT }) });
    const start = launcher.start.bind(launcher);
    launcher.start = async (opts) => {
      if (opts.label === "Codex user namespace probe") {
        const blocked = new FakeProcess();
        blocked.emitStderr("unshare: Operation not permitted");
        blocked.exit(1);
        return blocked;
      }
      return start(opts);
    };
    await expect(
      codexAcp.start(launchFor(launcher, { permissionMode: "untrusted", spaceRuntime: "container" })),
    ).rejects.toMatchObject({ code: "unavailable", details: { reason: "space_sandbox_unavailable" } });
    // Always allow needs no sandbox of Codex's: the space is the boundary.
    const session = await codexAcp.start(
      launchFor(launcher, { permissionMode: "never", spaceRuntime: "container" }),
    );
    await session.close();
  });
});
