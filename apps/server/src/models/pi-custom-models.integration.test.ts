import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { type JobEventDraft, newId } from "@turnpanel/api";
import { loadHostEnvironment } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { PiAdapter } from "../harnesses/pi/pi-adapter.js";
import type { JobLaunch } from "../harnesses/types.js";
import { mapFetch } from "./testing/fakes.js";
import { type Harness, harness } from "./testing/harness.js";

/**
 * The real pi on a custom model (models.md §1.1): an OpenAI-compatible provider added with a key and a secret
 * header, reached through TurnPanel's model endpoint. The provider streams tool calls without an `index` and
 * thinks in `<think>` tags, and pi still streams the answer, calls a TurnPanel tool and finishes the task.
 */

const piCli = fileURLToPath(
  new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url),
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
if (problem) console.warn(`Skipping the pi custom model test: ${problem}`);

const KEY = "sk-example-office-key-4242";
const HEADER = "org-secret-header-9191";

describe.skipIf(problem)("pi on a custom OpenAI-compatible model", { timeout: 90_000 }, () => {
  let provider: Server;
  let providerUrl = "";
  let endpoint: ReturnType<typeof serve>;
  let endpointUrl = "";
  let h: Harness;
  let root = "";
  const seen: { auth?: string; header?: string; body: Record<string, unknown> }[] = [];
  const toolCalls: string[] = [];

  beforeAll(async () => {
    provider = createServer(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      const url = req.url ?? "";
      res.setHeader("content-type", "application/json");
      // The extension's TurnPanel tools, served from the same fake.
      if (url.startsWith("/api/v1/tools/")) {
        const name = url.slice("/api/v1/tools/".length);
        toolCalls.push(name);
        if (name === "context.get") {
          return res.end(
            JSON.stringify({
              space: { id: "spc_alpha", name: "Alpha" },
              person: { id: "usr_sam", name: "Sam Rivera" },
              job: null,
              instructions: [],
              pinnedMemories: [],
              tools: [],
            }),
          );
        }
        if (name === "tools.search") {
          return res.end(JSON.stringify({ items: [{ name: "jobs.list", description: "List jobs" }] }));
        }
        res.statusCode = 404;
        return res.end(JSON.stringify({ code: "not_found", message: `No tool ${name}` }));
      }
      if (!url.endsWith("/chat/completions")) return res.end('{"data":[]}');
      const body = JSON.parse(raw) as Record<string, unknown> & {
        messages: { role: string; content: unknown }[];
      };
      seen.push({
        auth: req.headers.authorization,
        header: req.headers["x-org-token"] as string | undefined,
        body,
      });
      const last = body.messages.at(-1);
      const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
      const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: body.model };
      const chunks: unknown[] = [];
      if (last?.role === "user" && lastText.includes("SEARCH")) {
        // No `index` on the tool-call deltas, as some servers send them, and no usage.
        chunks.push({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "tools_search", arguments: "" } },
                ],
              },
            },
          ],
        });
        chunks.push({
          ...base,
          choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '{"query":"jobs"}' } }] } }],
        });
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else if (last?.role === "user" && body.messages.every((m) => m.role !== "tool")) {
        chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Hello " } }] });
        chunks.push({ ...base, choices: [{ index: 0, delta: { content: "there." } }] });
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      } else {
        chunks.push({
          ...base,
          choices: [{ index: 0, delta: { role: "assistant", content: "<think>it lis" } }],
        });
        chunks.push({
          ...base,
          choices: [{ index: 0, delta: { content: "ted jobs</think>Found jobs.list." } }],
        });
        chunks.push({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 60, completion_tokens: 9 },
        });
      }
      res.setHeader("content-type", "text/event-stream");
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
    providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;

    h = await harness({ fetch: mapFetch({ "https://office.example.org": providerUrl }) });
    await h.models.providers.set(
      {
        name: "office",
        label: "Office vLLM",
        kind: "openai_compatible",
        baseUrl: "https://office.example.org/v1",
        apiKey: KEY,
        headers: [{ name: "X-Org-Token", value: HEADER, secret: true }],
        models: [
          {
            id: "qwen3-32b",
            name: "Qwen3 32B",
            contextLength: 32768,
            maxOutputTokens: 4096,
            reasoning: true,
            reasoningFormat: "think_tags",
          },
        ],
      },
      "usr_sam",
    );
    endpoint = serve({ fetch: h.app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => endpoint.once("listening", () => r()));
    endpointUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`;
    root = await mkdtemp(join(tmpdir(), "tp-pi-custom-"));
  });

  afterAll(async () => {
    await new Promise<void>((r) => endpoint?.close(() => r()));
    provider?.closeAllConnections();
    await new Promise<void>((r) => provider?.close(() => r()));
    await h?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("streams, calls a TurnPanel tool and finishes, with the key never reaching pi", async () => {
    const adapter = new PiAdapter({
      command: [process.execPath, piCli],
      extension,
      sessionDir: join(root, "sessions"),
      models: h.models.piModels({ baseUrl: `${endpointUrl}/v1` }),
      killAfterMs: 3000,
    });
    const job: JobLaunch = {
      spaceId: "spc_alpha",
      jobId: newId("job"),
      user: "tester",
      workdir: join(root, "work"),
      model: "office/qwen3-32b",
      permissionMode: "auto",
      env: {},
      files: [],
      mcp: { url: providerUrl, token: "job:spc_alpha" },
      launcher: new HostLauncher({
        ...loadHostEnvironment(),
        PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        HOME: join(root, "home"),
      }),
      home: join(root, "home"),
    };
    const session = await adapter.start(job);
    const events: JobEventDraft[] = [];
    const reading = (async () => {
      for await (const e of session.events) events.push(e as JobEventDraft);
    })().catch(() => {});
    const waitForTurns = async (n: number) => {
      const deadline = Date.now() + 60_000;
      while (events.filter((e) => e.kind === "turn.ended").length < n) {
        if (Date.now() > deadline) throw new Error(`Timed out. Saw: ${events.map((e) => e.kind).join(", ")}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    try {
      await session.send(
        { text: "Say hello", attachments: [] },
        { turnId: newId("turn"), messageId: newId("message") },
      );
      await waitForTurns(1);
      await session.send(
        { text: "SEARCH for a tool that lists jobs", attachments: [] },
        { turnId: newId("turn"), messageId: newId("message") },
      );
      await waitForTurns(2);

      const texts = events
        .filter(
          (e): e is Extract<JobEventDraft, { kind: "message.assistant" }> => e.kind === "message.assistant",
        )
        .map((e) => e.data.text);
      expect(texts[0]).toContain("Hello there.");
      expect(texts.at(-1)).toContain("Found jobs.list.");
      expect(texts.join("\n")).not.toContain("<think>");
      expect(toolCalls).toContain("tools.search");
      expect(
        events.filter((e) => e.kind === "turn.ended").map((e) => (e.data as { outcome: string }).outcome),
      ).toEqual(["done", "done"]);

      // The provider got the key and the secret header from the server, and the model by its own id.
      expect(seen.every((s) => s.auth === `Bearer ${KEY}` && s.header === HEADER)).toBe(true);
      expect(seen[0]?.body.model).toBe("qwen3-32b");
      // pi sent the tool result back on the next request: a multi-step task.
      expect(seen.at(-1)?.body.messages).toEqual(
        expect.arrayContaining([expect.objectContaining({ role: "tool" })]),
      );

      // pi's files and events hold no key: its models.json names the job token's variable only.
      const modelsJson = await readFile(
        join(root, "home", ".pi-turnpanel", job.jobId, "models.json"),
        "utf8",
      );
      expect(modelsJson).toContain('"contextWindow": 32768');
      expect(modelsJson).toContain('"reasoning": true');
      const everything = modelsJson + JSON.stringify(events);
      expect(everything).not.toContain(KEY);
      expect(everything).not.toContain(HEADER);
    } finally {
      await session.close();
      await reading;
    }
  });
});
