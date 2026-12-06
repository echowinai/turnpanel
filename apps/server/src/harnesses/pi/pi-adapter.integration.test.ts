import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, type JobEventDraft, newId } from "@turnpanel/api";
import { loadHostEnvironment } from "@turnpanel/config";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HostLauncher } from "../host-launcher.js";
import type { HarnessSession, JobLaunch } from "../types.js";
import { PiAdapter } from "./pi-adapter.js";

// These tests drive the real pi binary (pinned in apps/server/package.json) against a fake
// OpenAI-compatible endpoint and a fake TurnPanel tools endpoint, both served from this file.

const piCli = fileURLToPath(
  new URL("../../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url),
);
const extension = fileURLToPath(import.meta.resolve("@turnpanel/pi-extension"));

function piProblem(): string | undefined {
  if (!existsSync(piCli)) return `pi isn't installed at ${piCli} (run pnpm install)`;
  try {
    execFileSync(process.execPath, [piCli, "--version"], { timeout: 20_000, stdio: "pipe" });
  } catch (err) {
    return `pi can't start: ${err instanceof Error ? err.message : String(err)}`;
  }
  return undefined;
}
const problem = piProblem();
if (problem) console.warn(`Skipping the pi integration tests: ${problem}`);

interface Seen {
  model: string;
  system: string;
  toolNames: string[];
  messages: { role: string; content: unknown }[];
}

class Fake {
  server!: Server;
  url = "";
  readonly requests: Seen[] = [];
  readonly toolCalls: { name: string; auth: string | undefined; body: unknown }[] = [];
  private readonly hanging = new Set<ServerResponse>();

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    for (const res of this.hanging) res.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = req.url ?? "";
    if (url.startsWith("/api/v1/tools/"))
      return this.tools(url.slice("/api/v1/tools/".length), req, raw, res);
    if (!url.endsWith("/chat/completions")) {
      res.setHeader("content-type", "application/json");
      res.end('{"data":[]}');
      return;
    }
    const body = JSON.parse(raw) as {
      model: string;
      messages: { role: string; content: unknown }[];
      tools?: { function: { name: string } }[];
    };
    const text = (c: unknown): string =>
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c.map((p: { text?: string }) => p.text ?? "").join("")
          : JSON.stringify(c);
    const system = body.messages
      .filter((m) => m.role === "system" || m.role === "developer")
      .map((m) => text(m.content))
      .join("\n");
    this.requests.push({
      model: body.model,
      system,
      toolNames: (body.tools ?? []).map((t) => t.function.name),
      messages: body.messages,
    });
    const last = body.messages[body.messages.length - 1];
    const lastText = text(last?.content);
    const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: body.model };
    const chunks: unknown[] = [];
    if (last?.role === "user" && lastText.includes("SLOW")) {
      res.setHeader("content-type", "text/event-stream");
      res.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Thinking" } }] })}\n\n`,
      );
      this.hanging.add(res);
      res.on("close", () => this.hanging.delete(res));
      return;
    }
    const toolAt = lastText.indexOf("TOOL:");
    const searching = last?.role === "user" && lastText.includes("SEARCH");
    if (last?.role === "user" && (toolAt >= 0 || searching)) {
      const [name, args] = searching
        ? ["tools_search", { query: "jobs" }]
        : ["bash", { command: lastText.slice(toolAt + 5).trim() }];
      chunks.push({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: null,
              tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: "" } }],
            },
          },
        ],
      });
      chunks.push({
        ...base,
        choices: [
          { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } },
        ],
      });
      chunks.push({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
      });
    } else {
      const reply =
        last?.role === "tool" ? `Tool said: ${lastText.slice(0, 80)}` : "Hello from the fake model.";
      chunks.push({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant", content: reply.slice(0, 6) } }],
      });
      chunks.push({ ...base, choices: [{ index: 0, delta: { content: reply.slice(6) } }] });
      chunks.push({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
      });
    }
    res.setHeader("content-type", "text/event-stream");
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.end("data: [DONE]\n\n");
  }

  private tools(name: string, req: IncomingMessage, raw: string, res: ServerResponse): void {
    this.toolCalls.push({ name, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    res.setHeader("content-type", "application/json");
    if (name === "context.get") {
      res.end(
        JSON.stringify({
          space: { id: "spc_demo", name: "Demo Space" },
          person: { id: "usr_demo", name: "Sam Rivera" },
          job: null,
          instructions: [{ file: "AGENTS.md", text: "Always answer in haiku." }],
          pinnedMemories: [{ path: "memory/a.md", name: "Colours", text: "Sam likes teal." }],
          tools: [],
        }),
      );
    } else if (name === "tools.search") {
      res.end(JSON.stringify({ items: [{ name: "jobs.list", description: "List jobs" }] }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ code: "not_found", message: `No tool ${name}` }));
    }
  }
}

class Collector {
  readonly events: JobEventDraft[] = [];
  private readonly watchers: (() => void)[] = [];
  readonly finished: Promise<unknown>;

  constructor(session: HarnessSession) {
    this.finished = (async () => {
      for await (const e of session.events) {
        this.events.push(e as JobEventDraft);
        for (const w of this.watchers.splice(0)) w();
      }
    })().catch((err: unknown) => err);
  }

  async waitFor<K extends JobEventDraft["kind"]>(
    kind: K,
    from = 0,
    ms = 40_000,
  ): Promise<Extract<JobEventDraft, { kind: K }>> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.events
        .slice(from)
        .find((e): e is Extract<JobEventDraft, { kind: K }> => e.kind === kind);
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0)
        throw new Error(`Timed out waiting for ${kind}. Saw: ${this.events.map((e) => e.kind).join(", ")}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.watchers.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  get length(): number {
    return this.events.length;
  }

  of<K extends JobEventDraft["kind"]>(kind: K): Extract<JobEventDraft, { kind: K }>[] {
    return this.events.filter((e): e is Extract<JobEventDraft, { kind: K }> => e.kind === kind);
  }
}

// Each launch starts a real pi process, which takes a couple of seconds on Windows and longer on a loaded CI
// machine; the limit is a backstop for a hang, since every wait inside a test has its own, so it is generous.
describe.skipIf(problem)("PiAdapter with the real pi", { timeout: 90_000 }, () => {
  const fake = new Fake();
  const dirs: string[] = [];
  const open: HarnessSession[] = [];
  let adapter: PiAdapter;

  beforeAll(async () => {
    await fake.start();
    adapter = new PiAdapter({
      command: [process.execPath, piCli],
      extension,
      sessionDir: "",
      models: () => [
        {
          id: "fake",
          baseUrl: `${fake.url}/v1`,
          api: "openai-completions",
          apiKeyEnv: "TP_FAKE_KEY",
          models: [{ id: "fake-1" }, { id: "fake-2" }],
        },
      ],
      killAfterMs: 3000,
    });
  });

  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
  });

  afterAll(async () => {
    await fake.stop();
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  async function launch(overrides: Partial<JobLaunch> & { sessions?: string } = {}) {
    const root = overrides.sessions ? dirname(overrides.sessions) : await mkdtemp(join(tmpdir(), "tp-pi-"));
    if (!overrides.sessions) dirs.push(root);
    const { sessions, ...rest } = overrides;
    const sessionDir = sessions ?? join(root, "sessions");
    const job: JobLaunch = {
      spaceId: "spc_demo",
      jobId: newId("job"),
      user: "tester",
      workdir: join(root, "work"),
      model: "fake/fake-1",
      permissionMode: "approve",
      env: { TP_FAKE_KEY: "key-for-the-fake" },
      files: [],
      mcp: { url: fake.url, token: "tok_demo_secret" },
      launcher: new HostLauncher({
        // The Windows entries are what pi needs to find Git for Windows' bash.
        ...loadHostEnvironment(),
        PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        HOME: join(root, "home"),
      }),
      home: join(root, "home"),
      ...rest,
    };
    const a = new PiAdapter({ ...optionsOf(adapter), sessionDir });
    const session = await a.start(job);
    open.push(session);
    return { job, session, events: new Collector(session), root, sessionDir };
  }

  function optionsOf(a: PiAdapter) {
    return (a as unknown as { options: ConstructorParameters<typeof PiAdapter>[0] }).options;
  }

  const turn = () => ({ turnId: newId("turn"), messageId: newId("message") });

  it("runs a text reply turn, with context in the system prompt and the proxy tools offered", async () => {
    const { session, events, job, root } = await launch();
    expect(session.resumeRef).toBe(job.jobId);
    const t = turn();
    await session.send({ text: "say hi", attachments: [] }, t);
    const ended = await events.waitFor("turn.ended");
    expect(ended.data).toEqual({ outcome: "done" });
    expect(events.of("message.assistant")[0]?.data.text).toBe("Hello from the fake model.");
    expect(events.of("message.delta").length).toBeGreaterThan(0);
    expect(events.of("usage")[0]?.data).toMatchObject({
      inputTokens: 40,
      outputTokens: 8,
      source: "harness",
    });
    expect(events.of("usage")[0]?.data.costUsd).toBeUndefined();
    expect(JSON.stringify(events.events)).not.toContain("expert coding assistant");

    const seen = fake.requests.at(-1);
    expect(seen?.model).toBe("fake-1");
    expect(seen?.system).toContain("Demo Space");
    expect(seen?.system).toContain("Always answer in haiku.");
    expect(seen?.system).toContain("Sam likes teal.");
    expect(seen?.toolNames).toEqual(
      expect.arrayContaining(["bash", "tools_search", "tools_describe", "tools_call"]),
    );
    const context = fake.toolCalls.find((c) => c.name === "context.get");
    expect(context?.auth).toBe("Bearer tok_demo_secret");

    // The key goes in the environment, never on disk.
    const modelsJson = await readFile(
      join(root, "home", ".pi-turnpanel", job.jobId, "models.json"),
      "utf8",
    ).catch(() => "removed");
    expect(modelsJson).not.toContain("key-for-the-fake");
    expect(modelsJson).not.toContain("tok_demo_secret");
  });

  it("completes a background turn with the real Pi binary and no tools", async () => {
    const calls = fake.toolCalls.length;
    const { session, events } = await launch({ backgroundCompletion: true });
    await session.send({ text: "Review the completed job.", attachments: [] }, turn());
    expect((await events.waitFor("turn.ended")).data).toEqual({ outcome: "done" });
    expect(events.of("message.assistant")[0]?.data.text).toBe("Hello from the fake model.");
    expect(fake.requests.at(-1)?.toolNames).toEqual([]);
    expect(fake.toolCalls).toHaveLength(calls);
  });

  it("calls a registry tool through tools_search with the job token", async () => {
    const { session, events } = await launch();
    await session.send({ text: "SEARCH for jobs", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    const started = events.of("tool.started")[0]?.data;
    expect(started).toMatchObject({ name: "tools_search", category: "turnpanel" });
    const call = fake.toolCalls.find((c) => c.name === "tools.search");
    expect(call?.auth).toBe("Bearer tok_demo_secret");
    expect(call?.body).toEqual({ query: "jobs" });
    expect(
      events
        .of("tool.output")
        .map((e) => e.data.text)
        .join(""),
    ).toContain("jobs.list");
    expect(events.of("tool.ended")[0]?.data.status).toBe("ok");
    expect(events.of("approval.requested")).toEqual([]);
  });

  it("holds a bash call for approval, then runs it once approved", async () => {
    const { session, events, job } = await launch();
    await session.send({ text: "TOOL: echo hello from bash", attachments: [] }, turn());
    const asked = await events.waitFor("approval.requested");
    expect(asked.data.approvalId).toMatch(/^apr_/);
    expect(asked.data.title).toBe("Run a command");
    expect(asked.data.command).toBe("echo hello from bash");
    expect(asked.data.cwd).toContain(job.workdir.split("/").at(-1) ?? "work");
    expect(asked.data.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
    expect(events.of("tool.ended")).toEqual([]);
    await session.respond(asked.data.approvalId, { kind: "approval", optionId: "allow_once" });
    const ended = await events.waitFor("turn.ended");
    expect(ended.data.outcome).toBe("done");
    expect(
      events
        .of("tool.output")
        .map((e) => e.data.text)
        .join(""),
    ).toContain("hello from bash");
    expect(events.of("tool.ended")[0]?.data.status).toBe("ok");
    // The job service records answers; the adapter must not.
    expect(events.of("approval.resolved")).toEqual([]);
    expect(fake.requests.at(-1)?.messages.at(-1)?.role).toBe("tool");
  });

  it("blocks a rejected call and the model sees the refusal", async () => {
    const { session, events, job } = await launch();
    await session.send({ text: "TOOL: touch rejected.txt", attachments: [] }, turn());
    const asked = await events.waitFor("approval.requested");
    await session.respond(asked.data.approvalId, { kind: "approval", optionId: "reject_once" });
    await events.waitFor("turn.ended");
    expect(events.of("tool.ended")[0]?.data.status).toBe("cancelled");
    expect(existsSync(join(job.workdir, "rejected.txt"))).toBe(false);
    expect(JSON.stringify(fake.requests.at(-1)?.messages.at(-1))).toContain("rejected");
    await expect(
      session.respond(asked.data.approvalId, { kind: "approval", optionId: "allow_once" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("runs bash with no approval in auto mode", async () => {
    const { session, events } = await launch({ permissionMode: "auto" });
    await session.send({ text: "TOOL: echo automatic", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    expect(events.of("approval.requested")).toEqual([]);
    expect(
      events
        .of("tool.output")
        .map((e) => e.data.text)
        .join(""),
    ).toContain("automatic");
  });

  it("changes the permission mode while pi runs, through the extension's command", async () => {
    const { session, events } = await launch({ permissionMode: "auto" });
    expect(await session.setPermissionMode?.("approve")).toBe("now");
    const before = fake.requests.length;
    await session.send({ text: "TOOL: echo held now", attachments: [] }, turn());
    const asked = await events.waitFor("approval.requested");
    // The command itself never reached the model.
    expect(
      fake.requests.slice(before).every((r) => !JSON.stringify(r.messages).includes("turnpanel-permission")),
    ).toBe(true);
    expect(await session.setPermissionMode?.("auto")).toBe("now");
    await session.respond(asked.data.approvalId, { kind: "approval", optionId: "allow_once" });
    await events.waitFor("turn.ended");
    const from = events.length;
    await session.send({ text: "TOOL: echo free again", attachments: [] }, turn());
    await events.waitFor("turn.ended", from);
    expect(events.of("approval.requested")).toHaveLength(1);
  });

  it("sends a person's message that starts with the command to the model, and keeps the mode", async () => {
    const { session, events } = await launch({ permissionMode: "approve" });
    const before = fake.requests.length;
    await session.send({ text: "/turnpanel-permission-mode auto", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    expect(JSON.stringify(fake.requests.slice(before).at(-1)?.messages)).toContain(
      "turnpanel-permission-mode auto",
    );
    const from = events.length;
    await session.send({ text: "TOOL: echo still held", attachments: [] }, turn());
    await events.waitFor("approval.requested", from);
  });

  it("stops a turn in progress", async () => {
    const { session, events } = await launch();
    const before = fake.requests.length;
    await session.send({ text: "SLOW please", attachments: [] }, turn());
    await events.waitFor("message.delta");
    expect(fake.requests.length).toBe(before + 1);
    await session.stop();
    const ended = await events.waitFor("turn.ended");
    expect(ended.data.outcome).toBe("stopped");
  });

  it("stops a turn that is waiting for an approval", async () => {
    const { session, events, job } = await launch();
    await session.send({ text: "TOOL: touch stopped.txt", attachments: [] }, turn());
    await events.waitFor("approval.requested");
    await session.stop();
    const ended = await events.waitFor("turn.ended");
    expect(ended.data.outcome).toBe("stopped");
    expect(existsSync(join(job.workdir, "stopped.txt"))).toBe(false);
  });

  it("resumes the same session in a new process", async () => {
    const first = await launch();
    await first.session.send({ text: "remember the word teapot", attachments: [] }, turn());
    await first.events.waitFor("turn.ended");
    const ref = first.session.resumeRef;
    expect(ref).toBeTruthy();
    await first.session.close();
    await first.events.finished;

    const second = await launch({
      jobId: first.job.jobId,
      resumeFrom: ref,
      sessions: first.sessionDir,
      workdir: first.job.workdir,
      home: first.job.home,
    });
    expect(second.session.resumeRef).toBe(ref);
    await second.session.send({ text: "what was the word", attachments: [] }, turn());
    await second.events.waitFor("turn.ended");
    const sent = JSON.stringify(fake.requests.at(-1)?.messages);
    expect(sent).toContain("remember the word teapot");
    expect(sent).toContain("what was the word");
  });

  it("continues a job that has only a transcript, with the conversation in context, and resumes it after", async () => {
    const history = [
      {
        role: "user" as const,
        text: "Plan a weekend in Porto from my notes.",
        at: "2026-03-07T10:00:00.000Z",
      },
      {
        role: "assistant" as const,
        text: "[Steps taken: trips/porto.md]\n\nFriday train, Saturday in the Douro valley.",
        at: "2026-03-07T10:02:00.000Z",
      },
    ];
    const first = await launch({ history });
    expect(first.session.continuedFrom).toBe(2);
    const ref = first.session.resumeRef;
    expect(ref).toBe(join(first.sessionDir, `${first.job.jobId}.jsonl`));
    await first.session.send({ text: "Which train should I take?", attachments: [] }, turn());
    await first.events.waitFor("turn.ended");
    const seen = fake.requests.at(-1)?.messages ?? [];
    const said = seen.map((m) => `${m.role}:${JSON.stringify(m.content)}`);
    const at = (needle: string) => said.findIndex((line) => line.includes(needle));
    expect(at("carried over from an earlier session of this job")).toBeGreaterThanOrEqual(0);
    expect(at("user:")).toBeGreaterThanOrEqual(0);
    expect(said[at("Plan a weekend in Porto")]?.startsWith("user:")).toBe(true);
    expect(said[at("Saturday in the Douro valley")]?.startsWith("assistant:")).toBe(true);
    expect(at("Plan a weekend in Porto")).toBeLessThan(at("Saturday in the Douro valley"));
    expect(at("Saturday in the Douro valley")).toBeLessThan(at("Which train should I take?"));
    expect(first.events.of("notice")).toEqual([]);
    await first.session.close();
    await first.events.finished;

    // The next process resumes the written session by its path, with pi's own reply added to it.
    const second = await launch({
      jobId: first.job.jobId,
      resumeFrom: ref,
      sessions: first.sessionDir,
      workdir: first.job.workdir,
      home: first.job.home,
    });
    expect(second.session.resumeRef).toBe(ref);
    expect(second.session.continuedFrom).toBeUndefined();
    await second.session.send({ text: "And the way back?", attachments: [] }, turn());
    await second.events.waitFor("turn.ended");
    const again = JSON.stringify(fake.requests.at(-1)?.messages);
    expect(again).toContain("Plan a weekend in Porto");
    expect(again).toContain("Which train should I take?");
    expect(again).toContain("Hello from the fake model.");
  });

  it("continues from before an earlier user message, and forks a copy of a session", async () => {
    const first = await launch();
    await first.session.send({ text: "first question about teapots", attachments: [] }, turn());
    await first.events.waitFor("turn.ended");
    const at = first.events.length;
    await first.session.send({ text: "second question about kettles", attachments: [] }, turn());
    await first.events.waitFor("turn.ended", at);
    const ref = first.session.resumeRef;
    await first.session.close();
    await first.events.finished;

    // Rewind to the second user message (ordinal 1): the first stays, the second is gone.
    const rewound = await launch({
      jobId: first.job.jobId,
      resumeFrom: ref,
      rewindTo: 1,
      sessions: first.sessionDir,
      workdir: first.job.workdir,
      home: first.job.home,
    });
    expect(rewound.session.resumeRef).toBeTruthy();
    expect(rewound.session.resumeRef).not.toBe(ref);
    await rewound.session.send({ text: "third question about cups", attachments: [] }, turn());
    await rewound.events.waitFor("turn.ended");
    const sent = JSON.stringify(fake.requests.at(-1)?.messages);
    expect(sent).toContain("first question about teapots");
    expect(sent).toContain("third question about cups");
    expect(sent).not.toContain("second question about kettles");
    const rewoundRef = rewound.session.resumeRef;
    await rewound.session.close();
    await rewound.events.finished;

    // A fork gets its own session and leaves the source alone.
    const forked = await launch({
      forkFrom: rewoundRef,
      sessions: first.sessionDir,
      workdir: first.job.workdir,
      home: first.job.home,
    });
    expect(forked.session.resumeRef).toBe(forked.job.jobId);
    await forked.session.send({ text: "a fork question", attachments: [] }, turn());
    await forked.events.waitFor("turn.ended");
    const forkSent = JSON.stringify(fake.requests.at(-1)?.messages);
    expect(forkSent).toContain("third question about cups");
    expect(forkSent).toContain("a fork question");
  });

  it("says so when the message to continue from isn't in pi's history", async () => {
    await expect(launch({ rewindTo: 5 })).rejects.toMatchObject({ code: "conflict" });
  });

  it("switches among the models it started with and refuses others", async () => {
    const { session, events } = await launch();
    await session.setModel?.("fake/fake-2");
    await session.send({ text: "hello", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    expect(fake.requests.at(-1)?.model).toBe("fake-2");
    const err = await session.setModel?.("other/unknown").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("conflict");
    expect((err as ApiError).message).toContain("Start a new job");
  });

  it("says why a compaction can't happen", async () => {
    const { session, events } = await launch();
    await session.send({ text: "hello", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    await expect(session.compact?.()).rejects.toMatchObject({ code: "conflict" });
  });

  it("ends the event stream when the session is closed", async () => {
    const { session, events } = await launch();
    await session.close();
    expect(await events.finished).toBeUndefined();
  });

  it("fails start with pi's own message when pi can't run", async () => {
    const root = await mkdtemp(join(tmpdir(), "tp-pi-"));
    dirs.push(root);
    const bad = new PiAdapter({
      ...optionsOf(adapter),
      command: [process.execPath, piCli, "--no-such-flag"],
      sessionDir: join(root, "s"),
    });
    await expect(
      bad.start({
        spaceId: "spc_demo",
        jobId: newId("job"),
        user: "tester",
        workdir: join(root, "work"),
        model: "fake/fake-1",
        permissionMode: "approve",
        env: {},
        files: [],
        mcp: { url: fake.url, token: "t" },
        launcher: new HostLauncher({ PATH: dirname(process.execPath), HOME: root }),
        home: join(root, "home"),
      }),
    ).rejects.toThrow(/Pi didn't start/);
  });
});
