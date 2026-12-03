import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { JobEventDraft } from "@turnpanel/api";
import type { HarnessEvent, HarnessSession } from "./types.js";

// What the real-binary tests of Claude Code and Codex run against, through their own protocols and through ACP: just
// enough of the Anthropic Messages API and the OpenAI Responses API, scripted by words in the person's message, so no
// credentials are needed and nothing is spent. And an MCP server with one tool, as TurnPanel's own.

/** Where an executable is on PATH, or undefined. */
export function findBinary(binary: string): string | undefined {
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

/** Why an executable's real-binary tests are skipped (it isn't installed, or doesn't run), or undefined. */
export function binaryProblem(
  path: string | undefined,
  name: string,
  versionArgs = ["--version"],
): string | undefined {
  if (!path) return `${name} isn't installed (the catalogue installs it per space)`;
  try {
    execFileSync(path, versionArgs, { encoding: "utf8", timeout: 20_000, stdio: "pipe" });
    return undefined;
  } catch {
    return `${name} at ${path} won't run`;
  }
}

abstract class FakeServer {
  server!: Server;
  url = "";

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}${this.path}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  protected path = "";

  protected abstract handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

type AnthropicBlock = {
  type: string;
  text?: string;
  content?: unknown;
  id?: string;
  name?: string;
  input?: unknown;
};

/**
 * A scripted Anthropic Messages API. The last of these words in what the person (or a tool) said since the model last
 * spoke picks what it does: `RUN: <command>` runs a Bash command, `BG: <command>` runs one in the background,
 * `AGENT: <task>` has a sub-agent (the Agent tool) do the task, `ASK` asks a question (AskUserQuestion), `PLAN` asks
 * to leave plan mode with a plan (ExitPlanMode), `SLOW` starts an answer that never ends. A tool's
 * result is answered with what it said, a sub-agent's task with "Child finished its work.", anything else with "Hello
 * from the fake model.".
 */
export class FakeAnthropic extends FakeServer {
  /** The conversation of each main request (not Claude Code's own title and suggestion requests). */
  readonly requests: { model: string; messages: { role: string; content: unknown }[]; system: string }[] = [];
  private n = 0;

  protected async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!req.url?.startsWith("/v1/messages") || req.method !== "POST") {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ type: "error", error: { type: "not_found_error", message: "no such route" } }),
      );
      return;
    }
    const body = JSON.parse(raw) as {
      model: string;
      stream?: boolean;
      messages: { role: string; content: unknown }[];
      system?: unknown;
    };
    const blocksOf = (m: { content: unknown } | undefined): AnthropicBlock[] =>
      !m
        ? []
        : typeof m.content === "string"
          ? [{ type: "text", text: m.content }]
          : (m.content as AnthropicBlock[]);
    // Everything the person and tools said since the model last spoke. (Some Claude Code builds append their own
    // context messages after the person's, so the last message alone isn't the prompt.)
    let from = body.messages.length;
    while (from > 0 && body.messages[from - 1]?.role !== "assistant") from--;
    const lastText = body.messages
      .slice(from)
      .flatMap(blocksOf)
      .map((b) => b.text ?? "")
      .join("\n");
    // A tool's result is what is answered when nothing the person said comes after it.
    const last = blocksOf(body.messages.at(-1));
    const resultAt = last.map((b) => b.type).lastIndexOf("tool_result");
    const toolResult =
      resultAt >= 0 && !last.slice(resultAt + 1).some((b) => /\S/.test(b.text ?? ""))
        ? last[resultAt]
        : undefined;
    const isMain = body.messages.length > 0 && !/^\s*(\{|Summarize|Generate)/.test(lastText);
    if (isMain)
      this.requests.push({
        model: body.model,
        messages: body.messages,
        system: JSON.stringify(body.system ?? ""),
      });
    const all = JSON.stringify(body.messages);
    const isChild = all.includes("CHILD-TASK") && !all.includes("AGENT:");
    const marker = [...lastText.matchAll(/(?:^|\n)\s*(RUN|BG|AGENT|SLOW|ASK|PLAN)\b:?([^\n]*)/g)].at(-1);
    const said = (word: string) => (marker?.[1] === word ? (marker[2] ?? "").trim() : undefined);
    const id = () => `toolu_fake${++this.n}`;
    let content: AnthropicBlock[];
    let stop = "end_turn";
    if (toolResult) {
      const text = JSON.stringify(toolResult.content);
      content = [{ type: "text", text: `The command said: ${text.slice(0, 300)}` }];
    } else if (isChild) {
      content = [{ type: "text", text: "Child finished its work." }];
    } else if (said("ASK") !== undefined) {
      content = [
        {
          type: "tool_use",
          id: id(),
          name: "AskUserQuestion",
          input: {
            questions: [
              {
                question: "Which format?",
                header: "Format",
                options: [
                  { label: "PDF", description: "Print ready" },
                  { label: "HTML", description: "Opens in a browser" },
                ],
                multiSelect: false,
              },
            ],
          },
        },
      ];
      stop = "tool_use";
    } else if (said("PLAN") !== undefined) {
      content = [
        {
          type: "tool_use",
          id: id(),
          name: "ExitPlanMode",
          input: { plan: "1. Write the notes\n2. Check them" },
        },
      ];
      stop = "tool_use";
    } else if (said("AGENT") !== undefined) {
      content = [
        {
          type: "tool_use",
          id: id(),
          name: "Agent",
          input: {
            description: "Helper",
            prompt: `CHILD-TASK ${said("AGENT")}`,
            subagent_type: "general-purpose",
          },
        },
      ];
      stop = "tool_use";
    } else if (said("BG") !== undefined) {
      content = [
        {
          type: "tool_use",
          id: id(),
          name: "Bash",
          input: { command: said("BG"), description: "Background it", run_in_background: true },
        },
      ];
      stop = "tool_use";
    } else if (said("RUN") !== undefined) {
      content = [
        {
          type: "tool_use",
          id: "toolu_fake1",
          name: "Bash",
          input: { command: said("RUN"), description: "Run it" },
        },
      ];
      stop = "tool_use";
    } else if (marker?.[1] === "SLOW") {
      res.setHeader("content-type", "text/event-stream");
      res.write(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: this.message(body.model, []) })}\n\n`,
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Thinking" } })}\n\n`,
      );
      return; // never finishes: the test stops the turn
    } else {
      content = [{ type: "text", text: "Hello from the fake model." }];
    }
    if (body.stream === false) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ...this.message(body.model, content), stop_reason: stop }));
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    const send = (event: string, data: unknown) =>
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("message_start", { type: "message_start", message: this.message(body.model, []) });
    content.forEach((b, index) => {
      if (b.type === "text") {
        send("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: b.text },
        });
      } else {
        send("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { ...b, input: {} },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) },
        });
      }
      send("content_block_stop", { type: "content_block_stop", index });
    });
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 9 },
    });
    send("message_stop", { type: "message_stop" });
    res.end();
  }

  private message(model: string, content: unknown[]) {
    return {
      // Claude Code joins replies that share an id into one message, so each has its own.
      id: `msg_fake${++this.n}`,
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 25,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 7,
      },
    };
  }
}

type ResponsesItem = { type: string; role?: string; content?: unknown; output?: unknown; name?: string };

/**
 * A scripted OpenAI Responses API. Words in the person's last message pick what the model does: `RUN: <command>` runs
 * one command, `ESCALATE: <command>` runs one outside Codex's sandbox (which asks first), `ASK` asks two questions, `CALL_MCP` (or `CALL_MCP:<tool>`) calls one of TurnPanel's tools (`apps_test`), `SPAWN: <task>` has a
 * sub-agent (Codex's multi-agent `spawn_agent`, then `wait_agent`) do the task, `SLOW` starts an answer that never
 * ends. A sub-agent answers "Child finished its work.", a finished call "All finished.", the rest "Hello from the
 * fake model.".
 */
export class FakeResponses extends FakeServer {
  readonly models: string[] = [];
  /** The input of each request. */
  readonly inputs: ResponsesItem[][] = [];
  /** The instructions of each request. */
  readonly instructions: string[] = [];
  protected override path = "/v1";

  protected async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!req.url?.includes("/responses")) {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    const body = JSON.parse(raw) as { model: string; input: ResponsesItem[]; instructions?: string };
    this.models.push(body.model);
    this.inputs.push(body.input);
    this.instructions.push(body.instructions ?? "");
    const text = JSON.stringify(body.input);
    const answered = body.input.at(-1)?.type === "function_call_output";
    const lastUser = JSON.stringify(
      body.input.filter((i) => i.type === "message" && i.role === "user").at(-1)?.content ?? "",
    );
    const isChild = lastUser.includes("CHILD-TASK") && !lastUser.includes("SPAWN:");
    const lastCall = body.input.filter((i) => i.type === "function_call").at(-1);
    const run = /RUN:([^"\\]*)/.exec(text)?.[1]?.trim();
    const escalate = /ESCALATE:([^"\\]*)/.exec(text)?.[1]?.trim();
    const spawn = /SPAWN:([^"\\]*)/.exec(lastUser)?.[1]?.trim();
    res.setHeader("content-type", "text/event-stream");
    const send = (type: string, data: unknown) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`);
    const n = this.inputs.length;
    const call = (name: string, args: unknown, namespace?: string) => {
      const item = {
        type: "function_call",
        id: `fc_${n}`,
        ...(namespace ? { namespace } : {}),
        name,
        arguments: JSON.stringify(args),
        call_id: `call_${n}`,
      };
      send("response.output_item.added", { output_index: 0, item });
      send("response.output_item.done", { output_index: 0, item });
    };
    send("response.created", { response: { id: `resp_${n}` } });
    if (!answered && text.includes("SLOW")) {
      send("response.output_item.added", {
        output_index: 0,
        item: { type: "message", role: "assistant", id: "msg_slow", content: [] },
      });
      send("response.output_text.delta", {
        item_id: "msg_slow",
        output_index: 0,
        content_index: 0,
        delta: "Thinking",
      });
      return; // never finishes: the test stops the turn
    }
    if (isChild) {
      this.reply(send, n, "Child finished its work.");
    } else if (!answered && spawn) {
      call("spawn_agent", { message: `CHILD-TASK ${spawn}` }, "multi_agent_v1");
    } else if (answered && lastCall?.name === "spawn_agent") {
      const out = body.input.filter((i) => i.type === "function_call_output").at(-1)?.output;
      let agent: string | undefined;
      try {
        agent = (JSON.parse(String(out)) as { agent_id?: string }).agent_id;
      } catch {
        agent = undefined;
      }
      call("wait_agent", { targets: agent ? [agent] : [], timeout_ms: 30_000 }, "multi_agent_v1");
    } else if (!answered && /\bASK\b/.test(text)) {
      call("request_user_input", {
        questions: [
          {
            id: "format",
            header: "Format",
            question: "Which format?",
            options: [
              { label: "PDF (Recommended)", description: "Print ready" },
              { label: "HTML", description: "Opens in a browser" },
            ],
          },
          {
            id: "title",
            header: "Title",
            question: "What should it be called?",
            options: [
              { label: "Weekly report", description: "The usual name" },
              { label: "Summary", description: "Shorter" },
            ],
          },
        ],
      });
    } else if (!answered && text.includes("CALL_MCP")) {
      call(/CALL_MCP:(\w+)/.exec(text)?.[1] ?? "apps_test", { appId: "app_demo" }, "mcp__turnpanel");
    } else if (!answered && escalate) {
      call("exec_command", {
        cmd: escalate,
        sandbox_permissions: "require_escalated",
        justification: "The test needs it.",
      });
    } else if (!answered && run) {
      call("exec_command", { cmd: run });
    } else {
      this.reply(send, n, answered ? "All finished." : "Hello from the fake model.");
    }
    send("response.completed", {
      response: {
        id: `resp_${n}`,
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 10 },
          output_tokens: 10,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 110,
        },
      },
    });
    res.end();
  }

  private reply(send: (type: string, data: unknown) => void, n: number, text: string): void {
    send("response.output_item.added", {
      output_index: 0,
      item: { type: "message", role: "assistant", id: `msg_${n}`, content: [] },
    });
    send("response.output_text.delta", {
      item_id: `msg_${n}`,
      output_index: 0,
      content_index: 0,
      delta: text,
    });
    send("response.output_item.done", {
      output_index: 0,
      item: { type: "message", role: "assistant", id: `msg_${n}`, content: [{ type: "output_text", text }] },
    });
  }
}

/** A just-enough MCP server over streamable HTTP, with one tool that changes something, as TurnPanel's write tools do. */
export class FakeMcp extends FakeServer {
  readonly calls: unknown[] = [];
  /** The methods asked for, in order. */
  readonly methods: string[] = [];
  /** Answers every request with a 502, as a proxy does while the server behind it isn't there. */
  down = false;
  protected override path = "/mcp";

  protected async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (this.down) {
      res.statusCode = 502;
      res.end("bad gateway");
      return;
    }
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.end();
      return;
    }
    const msg = JSON.parse(raw) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: unknown };
    };
    this.methods.push(msg.method);
    if (msg.id === undefined) {
      res.statusCode = 202;
      res.end();
      return;
    }
    const reply = (result: unknown) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    if (msg.method === "initialize")
      return reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "turnpanel", version: "0.0.0" },
      });
    if (msg.method === "tools/list")
      return reply({
        tools: [
          ...["jobs_list", "apps_demo_list_tickets", "jobs_setTitle", "files_write"].map((name) => ({
            name,
            description: "A fixture tool.",
            inputSchema: { type: "object", properties: { appId: { type: "string" } } },
            annotations: { readOnlyHint: name.endsWith("list") || name.endsWith("tickets") },
          })),
          {
            name: "apps_test",
            title: "apps.test",
            description: "Test an app.",
            inputSchema: { type: "object", properties: { appId: { type: "string" } } },
            annotations: { readOnlyHint: false, openWorldHint: false },
          },
        ],
      });
    if (msg.method === "tools/call") {
      this.calls.push(msg.params?.arguments);
      return reply({ content: [{ type: "text", text: "tp-mcp-ok" }] });
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method" } }),
    );
  }
}

/** Gathers a session's events as they come, for tests to wait on. */
export class Collector {
  readonly events: HarnessEvent[] = [];
  private readonly watchers: (() => void)[] = [];
  readonly finished: Promise<unknown>;

  constructor(session: HarnessSession) {
    this.finished = (async () => {
      for await (const e of session.events) {
        this.events.push(e);
        for (const w of this.watchers.splice(0)) w();
      }
    })().catch((err: unknown) => err);
  }

  /** The first event from `from` on that `test` accepts, waiting for it up to `ms`. */
  async waitUntil(test: (e: HarnessEvent) => boolean, from = 0, ms = 60_000): Promise<HarnessEvent> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.events.slice(from).find(test);
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0)
        throw new Error(
          `Timed out waiting. Saw: ${JSON.stringify(this.events.map((e) => `${e.kind}${e.subagent ? "*" : ""}`))}`,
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

  /** The first event of `kind` (the job's own, not a sub-agent's) from `from` on. */
  async waitFor<K extends JobEventDraft["kind"]>(
    kind: K,
    from = 0,
    ms = 60_000,
  ): Promise<Extract<JobEventDraft, { kind: K }>> {
    return (await this.waitUntil((e) => e.kind === kind && !e.subagent, from, ms)) as Extract<
      JobEventDraft,
      { kind: K }
    >;
  }

  get length(): number {
    return this.events.length;
  }

  /** The job's own events of `kind`. */
  of<K extends JobEventDraft["kind"]>(kind: K): Extract<JobEventDraft, { kind: K }>[] {
    return this.events.filter(
      (e): e is Extract<JobEventDraft, { kind: K }> & { subagent: undefined } =>
        e.kind === kind && !e.subagent,
    );
  }

  /** A sub-agent's events. */
  ofSubagents(): HarnessEvent[] {
    return this.events.filter((e) => e.subagent);
  }
}
