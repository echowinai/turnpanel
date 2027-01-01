import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { type JobEventDraft, newId } from "@turnpanel/api";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HostLauncher } from "../host-launcher.js";
import type { HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter } from "./acp-adapter.js";

// These tests drive the real `opencode acp` when OpenCode is installed, against a fake
// OpenAI-compatible endpoint served from this file, so no credentials are needed and nothing is
// spent. They cover what the fake agent tests can't: that OpenCode really speaks the protocol the
// adapter expects. Each test starts OpenCode in an empty home folder. Cursor and other ACP harnesses
// need a sign-in to answer anything, so they have no real-binary test here.

function find(binary: string): string | undefined {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [binary], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split(/\r?\n/)[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

const openCodePath = find("opencode");
let version: string | undefined;
if (openCodePath) {
  try {
    version = execFileSync(openCodePath, ["--version"], {
      encoding: "utf8",
      timeout: 20_000,
      stdio: "pipe",
    }).trim();
  } catch {
    version = undefined;
  }
}
const problem = openCodePath
  ? version
    ? undefined
    : `opencode at ${openCodePath} won't run`
  : "opencode isn't installed (the catalogue installs it per space)";
if (problem) console.warn(`Skipping the OpenCode integration tests: ${problem}`);

/** A just-enough chat completions API: a scripted model that runs one bash command when asked. */
class FakeChat {
  server!: Server;
  url = "";
  readonly requests: { role: string; content: unknown }[][] = [];

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!req.url?.endsWith("/chat/completions")) {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    const body = JSON.parse(raw) as { model: string; messages: { role: string; content: unknown }[] };
    const last = body.messages.at(-1);
    const text = JSON.stringify(body.messages);
    // OpenCode also asks the model for a title; only real turns are kept.
    if (!/Generate a (short )?title/i.test(text)) this.requests.push(body.messages);
    const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: body.model };
    res.setHeader("content-type", "text/event-stream");
    const chunk = (delta: unknown, finish?: string, usage?: unknown) =>
      res.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish ?? null }], ...(usage ? { usage } : {}) })}\n\n`,
      );
    const run = /RUN:([^"\\]*)/.exec(text)?.[1]?.trim();
    if (last?.role === "tool") {
      chunk({ role: "assistant", content: "All " });
      chunk({ content: "finished." });
      chunk({}, "stop", { prompt_tokens: 60, completion_tokens: 5, total_tokens: 65 });
    } else if (text.includes("SLOW") && !/Generate a (short )?title/i.test(text)) {
      chunk({ role: "assistant", content: "Thinking" });
      return; // never finishes: the test stops the turn
    } else if (run && !/Generate a (short )?title/i.test(text)) {
      chunk({
        role: "assistant",
        content: null,
        tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: "" } }],
      });
      chunk({
        tool_calls: [
          { index: 0, function: { arguments: JSON.stringify({ command: run, description: "Run it" }) } },
        ],
      });
      chunk({}, "tool_calls", { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 });
    } else {
      chunk({ role: "assistant", content: "Hello " });
      chunk({ content: "from the fake model." });
      chunk({}, "stop", { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 });
    }
    res.end("data: [DONE]\n\n");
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
    ms = 60_000,
  ): Promise<Extract<JobEventDraft, { kind: K }>> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.events
        .slice(from)
        .find((e): e is Extract<JobEventDraft, { kind: K }> => e.kind === kind);
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0)
        throw new Error(
          `Timed out waiting for ${kind}. Saw: ${JSON.stringify(this.events.map((e) => e.kind))}`,
        );
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.watchers.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  of<K extends JobEventDraft["kind"]>(kind: K): Extract<JobEventDraft, { kind: K }>[] {
    return this.events.filter((e): e is Extract<JobEventDraft, { kind: K }> => e.kind === kind);
  }
}

describe.skipIf(problem)("AcpAdapter with the real opencode", { timeout: 90_000 }, () => {
  const fake = new FakeChat();
  const dirs: string[] = [];
  const open: HarnessSession[] = [];
  const entry = findHarness("opencode") as HarnessCatalogueEntry;

  beforeAll(async () => {
    await fake.start();
  });
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
  });
  afterAll(async () => {
    await fake.stop();
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  async function launch(over: Partial<JobLaunch> = {}) {
    const root = await mkdtemp(join(tmpdir(), "tp-opencode-"));
    dirs.push(root);
    await mkdir(join(root, "home", ".config", "opencode"), { recursive: true });
    await mkdir(join(root, "work"), { recursive: true });
    // The fake model is the person's own provider, since a project's config is kept out; the permission mode comes
    // from the adapter's own launch config.
    await writeFile(
      join(root, "home", ".config", "opencode", "opencode.json"),
      JSON.stringify({
        provider: {
          fake: {
            npm: "@ai-sdk/openai-compatible",
            name: "Fake",
            options: { baseURL: fake.url, apiKey: "k" },
            models: { "fake-1": { name: "Fake 1", tool_call: true } },
          },
        },
        model: "fake/fake-1",
        autoupdate: false,
      }),
    );
    const adapter = new AcpAdapter({ entry, command: [openCodePath ?? "opencode"], killAfterMs: 3000 });
    const job: JobLaunch = {
      spaceId: "spc_demo",
      jobId: newId("job"),
      user: "tester",
      workdir: join(root, "work"),
      permissionMode: "ask",
      env: {},
      files: [],
      mcp: { url: "http://127.0.0.1:9/mcp", token: "tok_demo_secret" },
      launcher: new HostLauncher({
        PATH: [dirname(process.execPath), dirname(openCodePath ?? ""), "/usr/bin", "/bin"].join(delimiter),
        HOME: join(root, "home"),
      }),
      home: join(root, "home"),
      ...over,
    };
    const session = await adapter.start(job);
    open.push(session);
    return { job, session, events: new Collector(session), root, adapter };
  }

  const turn = () => ({ turnId: newId("turn"), messageId: newId("message") });

  it("answers a plain message and reports the tokens OpenCode gives", async () => {
    const { session, events } = await launch({ model: "fake/fake-1" });
    expect(session.resumeRef).toMatch(/^ses_/);
    await session.send({ text: "say hi", attachments: [] }, turn());
    const ended = await events.waitFor("turn.ended");
    expect(ended.data).toEqual({ outcome: "done" });
    expect(events.of("message.assistant")[0]?.data.text).toBe("Hello from the fake model.");
    expect(events.of("usage")[0]?.data).toEqual({ inputTokens: 40, outputTokens: 8, source: "harness" });
  });

  it("asks before running a command, runs it once allowed, and reports the result", async () => {
    const { session, events, root } = await launch();
    const marker = join(root, "work", "allowed.txt");
    await session.send({ text: `RUN: touch ${marker}`, attachments: [] }, turn());
    const asked = await events.waitFor("approval.requested");
    // OpenCode can ask for directory access first. Both requests carry the exact command.
    expect(asked.data.command).toBe(`touch ${marker}`);
    expect(asked.data.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
    expect(existsSync(marker)).toBe(false);
    // OpenCode may ask again for the same call (for the folder as well as the command): allow each ask once.
    let answered = 0;
    while (!events.events.some((e) => e.kind === "turn.ended")) {
      const asks = events.of("approval.requested");
      const next = asks[answered];
      if (next) {
        answered++;
        await session.respond(next.data.approvalId, {
          kind: "approval",
          optionId: next.data.options.find((o) => o.kind === "allow_once")?.id ?? "",
        });
      } else {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const ended = events.of("turn.ended")[0];
    expect(ended?.data.outcome).toBe("done");
    expect(existsSync(marker)).toBe(true);
    expect(events.of("tool.ended")[0]?.data.status).toBe("ok");
    expect(events.of("approval.resolved")).toEqual([]);
    console.log(
      "ASKS",
      JSON.stringify(events.of("approval.requested").map((a) => [a.data.title, a.data.detail])),
    );
  });

  it("does not run a rejected command, and the call ends cancelled", async () => {
    const { session, events, root } = await launch();
    const marker = join(root, "work", "rejected.txt");
    await session.send({ text: `RUN: touch ${marker}`, attachments: [] }, turn());
    const asked = await events.waitFor("approval.requested");
    const reject = asked.data.options.find((o) => o.kind === "reject_once");
    await session.respond(asked.data.approvalId, { kind: "approval", optionId: reject?.id ?? "" });
    await events.waitFor("turn.ended");
    expect(events.of("tool.ended")[0]?.data.status).toBe("cancelled");
    expect(existsSync(marker)).toBe(false);
  });

  it("stops a turn that is waiting for an approval", async () => {
    const { session, events, root } = await launch();
    const marker = join(root, "work", "never.txt");
    await session.send({ text: `RUN: touch ${marker}`, attachments: [] }, turn());
    await events.waitFor("approval.requested");
    await session.stop();
    const ended = await events.waitFor("turn.ended");
    expect(ended.data).toEqual({ outcome: "stopped" });
    expect(events.of("tool.ended")[0]?.data.status).toBe("cancelled");
    expect(existsSync(marker)).toBe(false);
  });

  it("stops a turn that is still streaming", async () => {
    const { session, events } = await launch();
    await session.send({ text: "SLOW", attachments: [] }, turn());
    await events.waitFor("message.delta");
    await session.stop();
    const ended = await events.waitFor("turn.ended");
    expect(ended.data).toEqual({ outcome: "stopped" });
  });

  it("resumes a session by its id in a new process", async () => {
    const first = await launch();
    await first.session.send({ text: "remember the word teal", attachments: [] }, turn());
    await first.events.waitFor("turn.ended");
    const ref = first.session.resumeRef;
    expect(ref).toBeDefined();
    await first.session.close();
    const second = await first.adapter.start({ ...first.job, resumeFrom: ref });
    open.push(second);
    expect(second.resumeRef).toBe(ref);
    const events = new Collector(second);
    await second.send({ text: "what word?", attachments: [] }, turn());
    await events.waitFor("turn.ended");
    expect(JSON.stringify(fake.requests.at(-1))).toContain("remember the word teal");
  });
});
