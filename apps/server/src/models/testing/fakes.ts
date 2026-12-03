import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { loadServerConfig, type ServerConfig } from "@turnpanel/config";
import type { Database } from "../../storage/database.js";
import type { AccountConnection } from "../hosted.js";
import type { ProviderSecretStore, SecretScope } from "../providers.js";
import type { ModelStore } from "../store.js";
import type { EngineModelSpec, EngineModelStatus, LocalEngine } from "../types.js";

/** Fictional everything: example.org addresses and made-up repositories. */

export function testConfig(env: Record<string, string> = {}): ServerConfig {
  return loadServerConfig({ platform: "linux", home: "/home/sam", env, readFile: () => "" });
}

// A GGUF file with just enough metadata for the reader.

function str(s: string): Buffer {
  const b = Buffer.from(s, "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length));
  return Buffer.concat([len, b]);
}
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

export interface TinyGguf {
  arch?: string;
  context?: number;
  layers?: number;
  heads?: number;
  kvHeads?: number;
  embedding?: number;
  template?: string;
  pooling?: boolean;
  /** Extra bytes appended after the header, so the file has a size to talk about. */
  padBytes?: number;
}

export function ggufBytes(o: TinyGguf = {}): Buffer {
  const arch = o.arch ?? "llama";
  const kvs: Buffer[] = [];
  const add = (key: string, type: number, value: Buffer) =>
    kvs.push(Buffer.concat([str(key), u32(type), value]));
  add("general.architecture", 8, str(arch));
  add("general.name", 8, str("Example Model"));
  add("general.file_type", 4, u32(15));
  add(`${arch}.context_length`, 4, u32(o.context ?? 8192));
  add(`${arch}.block_count`, 4, u32(o.layers ?? 32));
  add(`${arch}.embedding_length`, 4, u32(o.embedding ?? 4096));
  add(`${arch}.attention.head_count`, 4, u32(o.heads ?? 32));
  add(`${arch}.attention.head_count_kv`, 4, u32(o.kvHeads ?? 8));
  if (o.pooling) add(`${arch}.pooling_type`, 4, u32(1));
  // An array of strings, like a tokenizer's vocabulary, which the reader must skip.
  add("tokenizer.ggml.tokens", 9, Buffer.concat([u32(8), u64(3), str("a"), str("bb"), str("ccc")]));
  if (o.template) add("tokenizer.chat_template", 8, str(o.template));
  const header = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0), u64(kvs.length), ...kvs]);
  return Buffer.concat([header, Buffer.alloc(o.padBytes ?? 0, 7)]);
}

export function writeTinyGguf(path: string, o: TinyGguf = {}): void {
  writeFileSync(path, ggufBytes(o));
}

// A fake Hugging Face: search, file listing and ranged downloads.

export interface FakeRepoFile {
  path: string;
  content: Buffer;
  /** Pretend the repository gives a wrong checksum. */
  wrongSha?: boolean;
  /** No checksum at all (a small file stored without LFS). */
  noSha?: boolean;
}

export interface FakeHub {
  url: string;
  server: Server;
  requests: { url: string; range?: string }[];
  /** The next ranged download of this path is cut after this many bytes, once. */
  breakOnce: Map<string, number>;
  close(): Promise<void>;
}

export async function fakeHuggingFace(repos: Record<string, FakeRepoFile[]>): Promise<FakeHub> {
  const requests: FakeHub["requests"] = [];
  const breakOnce = new Map<string, number>();
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push({ url: url.pathname, range: req.headers.range });
    const json = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/api/models") {
      const q = (url.searchParams.get("search") ?? "").toLowerCase();
      return json(
        Object.keys(repos)
          .filter((r) => r.toLowerCase().includes(q))
          .map((id) => ({
            id,
            downloads: 1200,
            likes: 30,
            lastModified: "2026-09-01T00:00:00Z",
            tags: ["gguf"],
          })),
      );
    }
    const tree = /^\/api\/models\/(.+)\/tree\/main$/.exec(url.pathname);
    if (tree) {
      const files = repos[tree[1] as string];
      if (!files) {
        res.writeHead(404);
        return res.end("{}");
      }
      return json(
        files.map((f) => ({
          type: "file",
          path: f.path,
          size: f.content.length,
          ...(f.noSha
            ? {}
            : { lfs: { oid: f.wrongSha ? "0".repeat(64) : sha(f.content), size: f.content.length } }),
        })),
      );
    }
    const resolve = /^\/([^/]+\/[^/]+)\/resolve\/main\/(.+)$/.exec(url.pathname);
    if (resolve) {
      const file = repos[resolve[1] as string]?.find(
        (f) => f.path === decodeURIComponent(resolve[2] as string),
      );
      if (!file) {
        res.writeHead(404);
        return res.end();
      }
      const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const body = file.content.subarray(start);
      res.writeHead(range ? 206 : 200, {
        "content-type": "application/octet-stream",
        "content-length": body.length,
        ...(range
          ? { "content-range": `bytes ${start}-${file.content.length - 1}/${file.content.length}` }
          : {}),
      });
      const cut = breakOnce.get(file.path);
      if (cut !== undefined && start === 0) {
        breakOnce.delete(file.path);
        res.write(body.subarray(0, cut));
        // Hang up mid-body, as a dropped connection would.
        setTimeout(() => res.destroy(), 10);
        return;
      }
      return res.end(body);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    requests,
    breakOnce,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** A catalogue config whose Hugging Face address is the fake. The endpoint list has one default, so tests swap fetch. */
export function redirectFetch(hubUrl: string, real: typeof fetch = fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const text = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return real(text.replace("https://huggingface.co", hubUrl), init);
  }) as typeof fetch;
}

// An in-memory engine for tests of the manager that don't need a process.

export class FakeEngine implements LocalEngine {
  readonly id = "fake";
  ready = false;
  specs: EngineModelSpec[] = [];
  state = new Map<string, EngineModelStatus["state"]>();
  log: string[] = [];
  loadMs = 0;
  failLoad = new Set<string>();
  private exits = new Set<(r: string) => void>();

  async start() {
    this.ready = true;
  }
  async stop() {
    this.ready = false;
  }
  async configure(models: readonly EngineModelSpec[]) {
    this.specs = [...models];
  }
  async status(): Promise<EngineModelStatus[]> {
    return this.specs.map((s) => ({ name: s.name, state: this.state.get(s.name) ?? "unloaded" }));
  }
  async load(name: string) {
    this.log.push(`load ${name}`);
    this.state.set(name, "loading");
    setTimeout(() => this.state.set(name, this.failLoad.has(name) ? "failed" : "loaded"), this.loadMs);
  }
  async unload(name: string) {
    this.log.push(`unload ${name}`);
    this.state.set(name, "unloaded");
  }
  async request(_path: string, body: string): Promise<Response> {
    const { model } = JSON.parse(body) as { model: string };
    this.log.push(`request ${model}`);
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: `hi from ${model}` } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  }
  onExit(listener: (r: string) => void) {
    this.exits.add(listener);
    return () => this.exits.delete(listener);
  }
  crash() {
    this.ready = false;
    this.state.clear();
    for (const l of this.exits) l("llama-server exited with code 3");
  }
}

export class FakeSecrets implements ProviderSecretStore {
  values = new Map<string, string>();
  private key = (name: string, scope: SecretScope) =>
    `${scope.kind === "space" ? scope.spaceId : "workspace"}:${name}`;
  async get(name: string, scope: SecretScope) {
    return this.values.get(this.key(name, scope));
  }
  async set(name: string, scope: SecretScope, value: string) {
    this.values.set(this.key(name, scope), value);
  }
  async delete(name: string, scope: SecretScope) {
    this.values.delete(this.key(name, scope));
  }
  async has(name: string, scope: SecretScope) {
    return this.values.has(this.key(name, scope));
  }
}

export class FakeAccount implements AccountConnection {
  hosted: { available: boolean; reason?: string } = {
    available: false,
    reason: "not_connected",
  };
  token: string | undefined;
  async hostedModels() {
    return this.hosted;
  }
  async deviceToken() {
    return this.token;
  }
}

/**
 * A fake OpenAI-compatible server for providers. It records what it was sent. The model `ghost` doesn't exist,
 * the key `sk-wrong` is refused (and echoed back, as some servers do), a request with tools gets a tool call, and
 * `/responses` answers in the Responses API's shape.
 */
export async function fakeUpstream(): Promise<{
  url: string;
  requests: {
    path: string;
    authorization?: string;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
  }[];
  close(): Promise<void>;
}> {
  const requests: {
    path: string;
    authorization?: string;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
  }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    requests.push({
      path: req.url ?? "",
      authorization: req.headers.authorization,
      headers: req.headers,
      body,
    });
    if (req.headers.authorization === "Bearer sk-wrong") {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Invalid key sk-wrong" } }));
    }
    if (body.model === "ghost") {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "The model ghost does not exist" } }));
    }
    if (req.url?.endsWith("/responses")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          id: "resp_1",
          output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }],
          usage: { input_tokens: 5, output_tokens: 2 },
        }),
      );
    }
    if (Array.isArray(body.tools) && !body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "c1", type: "function", function: { name: "get_time", arguments: "{}" } }],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 5 },
        }),
      );
    }
    if (req.url === "/models" || req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          data: [
            { id: "tp-large", name: "TurnPanel Large", context_length: 65536, capabilities: { tools: true } },
          ],
        }),
      );
    }
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello " } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "hello" } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

// A cluster database with nodes in it, and model rows.

export function seedNode(db: Database, id: string, name: string): void {
  db.run(
    "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values (?, ?, ?, 'fp', 'darwin', 'arm64', '2026-01-01T00:00:00Z')",
    [id, name, `key-${id}`],
  );
}

export const GiB = 1024 ** 3;

export function readyModel(
  store: ModelStore,
  nodeId: string,
  name: string,
  gib: number,
  o: { embedding?: boolean; keepLoaded?: boolean; vision?: boolean; tools?: boolean; context?: number } = {},
) {
  return store.insertModel({
    nodeId,
    name,
    source: `file:/models/${name}.gguf`,
    bytes: gib * GiB,
    contextLength: o.context ?? 8192,
    capabilities: {
      vision: o.vision ?? false,
      tools: o.tools ?? false,
      reasoning: false,
      ...(o.embedding ? { embedding: true } : {}),
    },
    state: "ready",
    keepLoaded: o.keepLoaded ?? false,
    addedBy: "usr_sam",
    // A small cache so footprints are about the file size.
    details: { files: [`${name}.gguf`], kvBytesPerToken: 1024 },
  });
}

/** Sends requests for fictional hosts to local fake servers: `{ "https://llm.example.org": "http://127.0.0.1:4000" }`. */
export function mapFetch(map: Record<string, string>, real: typeof fetch = fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    for (const [from, to] of Object.entries(map)) if (url.startsWith(from)) url = to + url.slice(from.length);
    return real(url, init);
  }) as typeof fetch;
}
