import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { newId } from "@turnpanel/api";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { binaryProblem, Collector, FakeAnthropic, FakeMcp, findBinary } from "../fake-models.js";
import { HostLauncher } from "../host-launcher.js";
import type { HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter } from "./acp-adapter.js";

// These tests drive the real `claude` through its ACP package, `claude-agent-acp`, when both are installed, against
// a fake Messages API (fake-models.ts), so no credentials are needed and nothing is spent. The package runs the
// `claude` found on PATH, as a space runs the version the catalogue pins. Each test starts in an empty home folder,
// so the person's own sign-in is never used.

const claudePath = findBinary("claude");
const wrapperPath = findBinary("claude-agent-acp");
const problem =
  binaryProblem(claudePath, "claude") ?? binaryProblem(wrapperPath, "claude-agent-acp", ["--version"]);
if (problem) console.warn(`Skipping the Claude Code through ACP integration tests: ${problem}`);

const entry = findHarness("claude-code") as HarnessCatalogueEntry;

describe.skipIf(problem)(
  "Claude Code through claude-agent-acp, with the real claude",
  { timeout: 120_000 },
  () => {
    const fake = new FakeAnthropic();
    const mcp = new FakeMcp();
    const dirs: string[] = [];
    const open: HarnessSession[] = [];

    beforeAll(async () => {
      await fake.start();
      await mcp.start();
    });
    afterEach(async () => {
      for (const s of open.splice(0)) await s.close().catch(() => {});
    });
    afterAll(async () => {
      await fake.stop();
      await mcp.stop();
      for (const d of dirs) await rm(d, { recursive: true, force: true });
    });

    const adapter = new AcpAdapter({
      entry,
      command: [wrapperPath ?? "claude-agent-acp"],
      harnessExecutable: claudePath ?? "claude",
      killAfterMs: 3000,
    });

    async function launch(over: Partial<JobLaunch> = {}) {
      const root = await mkdtemp(join(tmpdir(), "tp-claude-acp-"));
      dirs.push(root);
      await mkdir(join(root, "work"), { recursive: true });
      await mkdir(join(root, "home"), { recursive: true });
      const job: JobLaunch = {
        spaceId: "spc_demo",
        jobId: newId("job"),
        user: "tester",
        workdir: join(root, "work"),
        permissionMode: "default",
        env: { ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: "sk-ant-fake-key-for-tests" },
        files: [],
        mcp: { url: mcp.url, token: "tok_demo_secret" },
        launcher: new HostLauncher({
          PATH: [dirname(process.execPath), dirname(claudePath ?? ""), "/usr/bin", "/bin"].join(delimiter),
          HOME: join(root, "home"),
        }),
        home: join(root, "home"),
        ...over,
      };
      const session = await adapter.start(job);
      open.push(session);
      return { job, session, events: new Collector(session), root };
    }

    const turn = () => ({ turnId: newId("turn"), messageId: newId("message") });

    it("answers a plain message and reports token-split usage", async () => {
      const { session, events } = await launch();
      await session.send({ text: "say hi", attachments: [] }, turn());
      const ended = await events.waitFor("turn.ended");
      expect(ended.data).toEqual({ outcome: "done" });
      const said = events
        .of("message.assistant")
        .map((m) => m.data.text)
        .join("");
      expect(said).toContain("Hello from the fake model.");
      // TurnPanel's MCP server is the one it loads, and it loads.
      expect(said).not.toContain("failed to start");
      // Nothing that is only the harness confirming what it was asked for.
      expect(events.of("notice")).toEqual([]);
      const usage = events.of("usage")[0]?.data;
      expect(usage).toMatchObject({ source: "harness" });
      expect(usage?.inputTokens).toBeGreaterThan(0);
      expect(usage?.outputTokens).toBeGreaterThan(0);
      expect(usage?.cachedInputTokens).toBeGreaterThan(0);
    });

    // Ticket #199: Claude Code tries an MCP server that fails as it starts for about six seconds, then gives up on it
    // for the session, and claude-agent-acp says it "failed to start". The adapter reconnects it.
    it("reconnects TurnPanel's MCP server when it wasn't there as Claude Code started, and says so", async () => {
      mcp.down = true;
      try {
        const { session, events } = await launch();
        await new Promise((resolve) => setTimeout(resolve, 9_000));
        mcp.down = false;
        const before = mcp.methods.length;
        await session.send({ text: "say hi", attachments: [] }, turn());
        await events.waitUntil((e) => e.kind === "notice" && e.data.code === "mcp_reconnected");
        await events.waitFor("turn.ended");
        const codes = events.of("notice").map((n) => n.data.code);
        expect(codes).toEqual(["mcp_unavailable", "mcp_reconnected"]);
        // Claude Code connected again and listed TurnPanel's tools.
        expect(mcp.methods.slice(before)).toContain("tools/list");
        const said = events
          .of("message.assistant")
          .map((m) => m.data.text)
          .join("");
        expect(said).toContain("Hello from the fake model.");
        expect(said).not.toContain("failed to start");
        expect(said).not.toContain("Reconnected");
      } finally {
        mcp.down = false;
      }
    });

    it("asks before running a command, runs it once allowed, and reports the output", async () => {
      const { session, events, root } = await launch();
      const marker = join(root, "allowed.txt");
      await session.send({ text: `RUN: touch ${marker} && echo tp-approval-ok`, attachments: [] }, turn());
      const asked = await events.waitFor("approval.requested");
      expect(asked.data.command).toContain("tp-approval-ok");
      const kinds = asked.data.options.map((o) => o.kind);
      expect(kinds).toContain("allow_once");
      expect(kinds).toContain("reject_once");
      expect(existsSync(marker)).toBe(false);
      const allow = asked.data.options.find((o) => o.kind === "allow_once");
      await session.respond(asked.data.approvalId, { kind: "approval", optionId: allow?.id ?? "" });
      const ended = await events.waitFor("turn.ended");
      expect(ended.data.outcome).toBe("done");
      expect(existsSync(marker)).toBe(true);
      expect(events.of("tool.started")[0]?.data).toMatchObject({ name: "Bash", category: "execute" });
      expect(events.of("tool.ended")[0]?.data.status).toBe("ok");
      expect(events.of("approval.resolved")).toEqual([]);
    });

    it("does not run a rejected command", async () => {
      const { session, events, root } = await launch();
      const marker = join(root, "rejected.txt");
      await session.send({ text: `RUN: touch ${marker}`, attachments: [] }, turn());
      const asked = await events.waitFor("approval.requested");
      const reject = asked.data.options.find((o) => o.kind === "reject_once");
      await session.respond(asked.data.approvalId, { kind: "approval", optionId: reject?.id ?? "" });
      await events.waitFor("turn.ended");
      expect(events.of("tool.ended")[0]?.data.status).toBe("cancelled");
      expect(existsSync(marker)).toBe(false);
    });

    it("runs a command without asking in the mode that never asks", async () => {
      const { session, events, root } = await launch({ permissionMode: "bypassPermissions" });
      const marker = join(root, "bypass.txt");
      await session.send({ text: `RUN: touch ${marker}`, attachments: [] }, turn());
      await events.waitFor("turn.ended");
      expect(events.of("approval.requested")).toEqual([]);
      expect(existsSync(marker)).toBe(true);
    });

    it("stops a turn that is still running", async () => {
      const { session, events } = await launch();
      await session.send({ text: "SLOW", attachments: [] }, turn());
      await events.waitFor("message.delta");
      await session.stop();
      const ended = await events.waitFor("turn.ended");
      expect(ended.data).toEqual({ outcome: "stopped" });
    });

    it("records a sub-agent the Agent tool runs as the sub-agent's own events", async () => {
      const { session, events } = await launch();
      await session.send({ text: "AGENT: count the files", attachments: [] }, turn());
      await events.waitFor("turn.ended");
      // A sub-agent Claude Code runs in the background may end after the parent's turn.
      const childEnd = await events.waitUntil((e) => e.kind === "turn.ended" && Boolean(e.subagent));
      const child = events.ofSubagents();
      expect(child[0]).toMatchObject({ kind: "message.user", data: { text: "CHILD-TASK count the files" } });
      expect(child[0]?.subagent).toMatchObject({ title: "Helper" });
      expect(child[0]?.subagent?.callId).toBeDefined();
      expect(
        child.some((e) => e.kind === "message.assistant" && e.data.text === "Child finished its work."),
      ).toBe(true);
      expect(childEnd).toMatchObject({ data: { outcome: "done" } });
      // The parent shows the call that ran it, linked by its id.
      const launchRow = events.of("tool.started").find((e) => e.data.name === "Agent");
      expect(launchRow?.data.callId).toBe(child[0]?.subagent?.callId);
    });

    it("reports a command run in the background as a task", async () => {
      const { session, events } = await launch({ permissionMode: "bypassPermissions" });
      await session.send({ text: "BG: sleep 1; echo tp-bg-done", attachments: [] }, turn());
      await events.waitFor("turn.ended");
      const done = await events.waitUntil((e) => e.kind === "task.updated" && e.data.status === "done");
      expect(done).toMatchObject({ data: { kind: "shell", command: "sleep 1; echo tp-bg-done" } });
    });

    it("asks Claude Code's question with its choices and sends the answer back", async () => {
      const { session, events } = await launch();
      await session.send({ text: "ASK", attachments: [] }, turn());
      const asked = await events.waitFor("question.asked");
      expect(asked.data).toMatchObject({
        text: "Which format?",
        header: "Format",
        choices: ["PDF", "HTML"],
        choiceDescriptions: ["Print ready", "Opens in a browser"],
        allowFreeText: true,
      });
      await session.respond(asked.data.questionId, { kind: "question", answer: "HTML" });
      await events.waitFor("turn.ended");
      expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain("HTML");
    });

    it("tells Claude Code a question went unanswered when the person replies in the chat instead", async () => {
      const { session, events } = await launch();
      await session.send({ text: "ASK", attachments: [] }, turn());
      const asked = await events.waitFor("question.asked");
      await session.declineQuestion?.(asked.data.questionId);
      expect((await events.waitFor("turn.ended")).data.outcome).toBe("done");
    });

    it("asks to approve a plan in plan mode, with the plan as its detail", async () => {
      const { session, events } = await launch({ permissionMode: "plan" });
      await session.send({ text: "PLAN", attachments: [] }, turn());
      const asked = await events.waitFor("approval.requested");
      expect(asked.data).toMatchObject({ plan: true, title: "Approve this plan?" });
      expect(asked.data.detail).toContain("Write the notes");
      expect(asked.data.options.map((o) => [o.kind, o.label])).toEqual([
        ["allow_once", "Approve plan"],
        ["reject_once", "Keep planning"],
      ]);
      const approve = asked.data.options.find((o) => o.kind === "allow_once");
      await session.respond(asked.data.approvalId, { kind: "approval", optionId: approve?.id ?? "" });
      expect((await events.waitFor("turn.ended")).data.outcome).toBe("done");
    });

    it("stops a command running in the background, and Claude Code says it was stopped", async () => {
      const { session, events } = await launch({ permissionMode: "bypassPermissions" });
      await session.send({ text: "BG: sleep 60", attachments: [] }, turn());
      await events.waitFor("turn.ended");
      const running = await events.waitUntil((e) => e.kind === "task.updated" && e.data.status === "running");
      if (running.kind !== "task.updated") throw new Error("no task");
      await session.stopTask?.(running.data.taskId);
      const stopped = await events.waitUntil(
        (e) =>
          e.kind === "task.updated" && e.data.taskId === running.data.taskId && e.data.status !== "running",
      );
      expect(stopped).toMatchObject({ data: { status: expect.stringMatching(/stopped|failed/) } });
      await expect(session.stopTask?.(running.data.taskId)).rejects.toThrow();
    });

    it("fails a turn with a sign-in message when Claude Code has no credentials", async () => {
      const { session, events } = await launch({ env: { ANTHROPIC_BASE_URL: "" } });
      await session.send({ text: "hello", attachments: [] }, turn());
      const ended = await events.waitFor("turn.ended");
      expect(ended.data.outcome).toBe("failed");
      expect(ended.data.error?.code).toBe("auth_required");
    });

    it("gives TurnPanel's instructions for the job as part of the system prompt, not the person's message", async () => {
      const { session, events } = await launch({ guidance: ["Call the person Sam, an example name."] });
      await session.send({ text: "say hi", attachments: [] }, turn());
      await events.waitFor("turn.ended");
      expect(fake.requests.at(-1)?.system).toContain("Call the person Sam, an example name.");
      expect(JSON.stringify(fake.requests.at(-1)?.messages)).not.toContain("Call the person Sam");
    });

    it("resumes a conversation by its session id in a new process", async () => {
      const first = await launch();
      await first.session.send({ text: "remember the word teal", attachments: [] }, turn());
      await first.events.waitFor("turn.ended");
      const ref = first.session.resumeRef;
      expect(ref).toBeDefined();
      await first.session.close();
      const second = await adapter.start({ ...first.job, resumeFrom: ref });
      open.push(second);
      expect(second.resumeRef).toBe(ref);
      const events = new Collector(second);
      await second.send({ text: "what word?", attachments: [] }, turn());
      await events.waitFor("turn.ended");
      expect(events.of("notice").map((n) => n.data.code)).not.toContain("session_not_resumed");
      expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain("remember the word teal");
    });
  },
);
