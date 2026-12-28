import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { newId } from "@turnpanel/api";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { binaryProblem, Collector, FakeMcp, FakeResponses, findBinary } from "../fake-models.js";
import { HostLauncher } from "../host-launcher.js";
import type { HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter } from "./acp-adapter.js";

// These tests drive the real `codex` through its ACP package, `codex-acp`, when both are installed, against a fake
// Responses API (fake-models.ts), so no credentials are needed and nothing is spent. The package runs the `codex`
// found on PATH (CODEX_PATH), as a space runs the version the catalogue pins. Each test starts in an empty home
// folder whose Codex config names the fake as its model provider, so the person's own sign-in is never used.

const codexPath = findBinary("codex");
const wrapperPath = findBinary("codex-acp");
const problem = binaryProblem(codexPath, "codex") ?? binaryProblem(wrapperPath, "codex-acp");
if (problem) console.warn(`Skipping the Codex through ACP integration tests: ${problem}`);

const entry = findHarness("codex") as HarnessCatalogueEntry;

describe.skipIf(problem)("Codex through codex-acp, with the real codex", { timeout: 120_000 }, () => {
  const fake = new FakeResponses();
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
    command: [wrapperPath ?? "codex-acp"],
    harnessExecutable: codexPath ?? "codex",
    killAfterMs: 3000,
  });

  async function launch(over: Partial<JobLaunch> = {}, refuseUnshare = false) {
    const root = await mkdtemp(join(tmpdir(), "tp-codex-acp-"));
    dirs.push(root);
    await mkdir(join(root, "work"), { recursive: true });
    await mkdir(join(root, "home", ".codex"), { recursive: true });
    await writeFile(
      join(root, "home", ".codex", "config.toml"),
      [
        'model_provider = "fake"',
        'model = "fake-1"',
        "[model_providers.fake]",
        'name = "fake"',
        `base_url = "${fake.url}"`,
        'env_key = "FAKE_KEY"',
        'wire_api = "responses"',
        "supports_websockets = false",
        "[features]",
        "multi_agent = true",
        "",
      ].join("\n"),
    );
    if (refuseUnshare) {
      await writeFile(
        join(root, "unshare"),
        "#!/bin/sh\necho 'unshare: Operation not permitted' >&2\nexit 1\n",
        { mode: 0o700 },
      );
    }
    const job: JobLaunch = {
      spaceRuntime: "vm",
      spaceId: "spc_demo",
      jobId: newId("job"),
      user: "tester",
      workdir: join(root, "work"),
      permissionMode: "on-request",
      env: { FAKE_KEY: "key-for-the-fake" },
      files: [],
      mcp: { url: mcp.url, token: "tok_demo_secret" },
      launcher: new HostLauncher({
        PATH: [
          ...(refuseUnshare ? [root] : []),
          dirname(process.execPath),
          dirname(codexPath ?? ""),
          "/usr/bin",
          "/bin",
        ].join(delimiter),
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
    expect(events.of("usage")[0]?.data).toMatchObject({
      inputTokens: expect.any(Number),
      outputTokens: 10,
      cachedInputTokens: 10,
      source: "harness",
    });
  });

  it.each([undefined, "gpt-5.4"])(
    "keeps the recorded model on resume after the Codex default changes (selection %s)",
    async (model) => {
      const { job, session, events, root } = await launch({ model, permissionMode: "never" });
      const expected = model ?? "fake-1";
      await session.send({ text: "First turn", attachments: [] }, turn());
      expect((await events.waitFor("turn.ended")).data.outcome).toBe("done");
      expect(fake.models.at(-1)).toBe(expected);
      await session.close();

      const config = join(root, "home", ".codex", "config.toml");
      await writeFile(
        config,
        (await readFile(config, "utf8")).replace('model = "fake-1"', 'model = "fake-2"'),
      );
      const resumed = await adapter.start({ ...job, resumeFrom: session.resumeRef });
      open.push(resumed);
      const resumedEvents = new Collector(resumed);
      await resumed.send({ text: "Next turn", attachments: [] }, turn());
      expect((await resumedEvents.waitFor("turn.ended")).data.outcome).toBe("done");
      expect(fake.models.at(-1)).toBe(expected);
      expect(
        resumedEvents
          .of("notice")
          .map((e) => e.data.text)
          .join("\n"),
      ).not.toContain("was recorded with model");
    },
  );

  it("applies an explicit model change across resumes without showing Codex's warning", async () => {
    const { job, session, events } = await launch({ permissionMode: "never" });
    await session.send({ text: "First turn", attachments: [] }, turn());
    expect((await events.waitFor("turn.ended")).data.outcome).toBe("done");
    await session.close();

    for (const text of ["Switch models", "Keep the selected model"]) {
      const resumed = await adapter.start({ ...job, resumeFrom: session.resumeRef, model: "gpt-5.4" });
      open.push(resumed);
      const resumedEvents = new Collector(resumed);
      await resumed.send({ text, attachments: [] }, turn());
      expect((await resumedEvents.waitFor("turn.ended")).data.outcome).toBe("done");
      expect(fake.models.at(-1)).toBe("gpt-5.4");
      expect(
        resumedEvents
          .of("notice")
          .map((e) => e.data.text)
          .join("\n"),
      ).not.toContain("was recorded with model");
      await resumed.close();
    }
  });

  it.skipIf(process.platform !== "linux")(
    "runs in Ask first when only the host unshare utility is blocked",
    async () => {
      const { session, events, root } = await launch(
        { spaceRuntime: "host", permissionMode: "untrusted" },
        true,
      );
      await session.send({ text: "RUN: echo restricted-host", attachments: [] }, turn());
      await events.waitFor("turn.ended");
      expect(events.of("tool.ended")[0]?.data.status).toBe("ok");
      expect(
        events
          .of("tool.output")
          .map((o) => o.data.text)
          .join(""),
      ).toContain("restricted-host");
      const from = events.events.length;
      const marker = join(root, "work", "denied.txt");
      await session.send({ text: `ESCALATE: touch ${marker}`, attachments: [] }, turn());
      const asked = await events.waitFor("approval.requested");
      const reject = asked.data.options.find((o) => o.kind === "reject_once");
      await session.respond(asked.data.approvalId, { kind: "approval", optionId: reject?.id ?? "" });
      await events.waitFor("turn.ended", from);
      expect(existsSync(marker)).toBe(false);
    },
  );

  it("runs a command in its sandbox and shows its output", async () => {
    const { session, events } = await launch();
    await session.send({ text: "RUN: echo tp-codex-ok", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    expect(events.of("tool.started")[0]?.data).toMatchObject({ name: "exec_command", category: "execute" });
    expect(events.of("tool.ended")[0]?.data.status).toBe("ok");
    expect(
      events
        .of("tool.output")
        .map((o) => o.data.text)
        .join(""),
    ).toContain("tp-codex-ok");
  });

  it("asks before running a command outside its sandbox, and runs it once allowed", async () => {
    const { session, events, root } = await launch();
    const marker = join(root, "allowed.txt");
    await session.send({ text: `ESCALATE: touch ${marker}`, attachments: [] }, turn());
    const asked = await events.waitFor("approval.requested");
    expect(asked.data.action).toBe("command");
    expect(asked.data.command).toContain("touch");
    const allow = asked.data.options.find((o) => o.kind === "allow_once");
    expect(allow).toBeDefined();
    await session.respond(asked.data.approvalId, { kind: "approval", optionId: allow?.id ?? "" });
    const ended = await events.waitFor("turn.ended");
    expect(ended.data.outcome).toBe("done");
    expect(existsSync(marker)).toBe(true);
  });

  it("does not run a refused command", async () => {
    const { session, events, root } = await launch();
    const marker = join(root, "refused.txt");
    await session.send({ text: `ESCALATE: touch ${marker}`, attachments: [] }, turn());
    const asked = await events.waitFor("approval.requested");
    const reject = asked.data.options.find((o) => o.kind === "reject_once");
    await session.respond(asked.data.approvalId, { kind: "approval", optionId: reject?.id ?? "" });
    await events.waitFor("turn.ended");
    expect(existsSync(marker)).toBe(false);
  });

  it("stops a turn that is still running", async () => {
    const { session, events } = await launch();
    await session.send({ text: "SLOW", attachments: [] }, turn());
    await events.waitFor("message.delta");
    await session.stop();
    const ended = await events.waitFor("turn.ended");
    expect(ended.data.outcome).toBe("stopped");
  });

  it("records a sub-agent spawn_agent starts as the sub-agent's own events", async () => {
    const { session, events } = await launch();
    await session.send({ text: "SPAWN: count the files", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    const child = events.ofSubagents();
    expect(child[0]).toMatchObject({ kind: "message.user", data: { text: "CHILD-TASK count the files" } });
    expect(
      child.some((e) => e.kind === "message.assistant" && e.data.text.includes("Child finished its work.")),
    ).toBe(true);
    expect(child.at(-1)).toMatchObject({ kind: "turn.ended", data: { outcome: "done" } });
    // Its usage stays out of the job's.
    expect(child.some((e) => e.kind === "usage")).toBe(false);
  });

  it("asks Codex's questions with their choices, together, and sends the answers back", async () => {
    const { session, events } = await launch();
    await session.send({ text: "ASK", attachments: [] }, turn());
    const first = await events.waitFor("question.asked");
    const second = await events.waitUntil((e) => e.kind === "question.asked" && e !== first);
    if (second.kind !== "question.asked") throw new Error("one question");
    expect(first.data).toMatchObject({
      text: "Which format?",
      header: "Format",
      choices: ["PDF (Recommended)", "HTML"],
      allowFreeText: true,
      groupId: first.data.questionId,
    });
    await session.respond(first.data.questionId, { kind: "question", answer: "HTML" });
    await session.respond(second.data.questionId, { kind: "question", answer: "A name of my own" });
    expect((await events.waitFor("turn.ended")).data.outcome).toBe("done");
    const answered = JSON.stringify(fake.inputs.at(-1));
    expect(answered).toContain("HTML");
    expect(answered).toContain("A name of my own");
  });

  it.each(["jobs_list", "jobs_setTitle"])(
    "calls TurnPanel's %s, asking first in Ask first and not in Always allow",
    async (tool) => {
      for (const permissionMode of ["untrusted", "never"]) {
        const { session, events } = await launch({ permissionMode });
        const before = mcp.calls.length;
        await session.send({ text: `CALL_MCP:${tool}`, attachments: [] }, turn());
        if (permissionMode === "untrusted") {
          const asked = await events.waitFor("approval.requested");
          expect(mcp.calls.length).toBe(before);
          const allow = asked.data.options.find((o) => o.kind === "allow_once");
          await session.respond(asked.data.approvalId, { kind: "approval", optionId: allow?.id ?? "" });
        }
        expect((await events.waitFor("turn.ended")).data.outcome).toBe("done");
        expect(mcp.calls.slice(before)).toEqual([{ appId: "app_demo" }]);
        if (permissionMode === "never") expect(events.of("approval.requested")).toEqual([]);
        await session.close();
      }
    },
  );

  it("fails a turn Codex couldn't run, with what Codex said", async () => {
    const { session, events } = await launch({ env: {} });
    await session.send({ text: "hello", attachments: [] }, turn());
    const ended = await events.waitFor("turn.ended");
    expect(ended.data.outcome).toBe("failed");
    expect(ended.data.error?.message).toContain("FAKE_KEY");
  });

  it("gives TurnPanel's instructions for the job as part of the system prompt, not the person's message", async () => {
    const { session, events } = await launch({ guidance: ["Call the person Sam, an example name."] });
    await session.send({ text: "say hi", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    // Codex gives them as developer instructions, apart from what the person said.
    const input = fake.inputs.at(-1) ?? [];
    const by = (role: string) => JSON.stringify(input.filter((i) => i.role === role));
    expect(`${fake.instructions.at(-1)}${by("developer")}`).toContain(
      "Call the person Sam, an example name.",
    );
    expect(by("user")).not.toContain("Call the person Sam");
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
    expect(JSON.stringify(fake.inputs.at(-1))).toContain("remember the word teal");
  });
});
