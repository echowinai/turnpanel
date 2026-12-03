import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname } from "node:path";
import { ApiError } from "@turnpanel/api";
import type { EngineLoadState, EngineModelSpec, EngineModelStatus, LocalEngine } from "./types.js";

/**
 * llama.cpp's `llama-server` in router mode (models.md §2): one process per engine that serves every model
 * in the models folder and starts a child per loaded model, on demand.
 *
 * Flags used, checked against llama.cpp build 11765, the one TurnPanel ships (see docs/specs/models.md §2):
 * - no `-m`: without a model file `llama-server` starts as a router;
 * - `--models-dir <dir>`: the router finds models there; each model is a folder holding its `.gguf` file
 *   (the first shard for a split model) and optionally a `mmproj-*.gguf` vision projector, and the folder
 *   name is the model's id;
 * - `--models-preset <file.ini>`: per-model settings. `[*]` applies to all, `[<id>]` to one (`ctx-size`,
 *   `embeddings`, `n-gpu-layers`). The router re-reads the file on a reload;
 * - `--models-max 0`: no cap on loaded models, because the memory planner decides what stays loaded;
 * - `--no-models-autoload`: a request for an unloaded model fails instead of loading it behind the
 *   planner's back; TurnPanel always loads first through `POST /models/load`;
 * - `--host 127.0.0.1 --port <free port>` and the key in the `LLAMA_API_KEY` environment variable, so
 *   nothing else on the machine can use the router (it warns not to expose it);
 * - control: `GET /models` (ids and `status.value` of `unloaded`, `loading`, `loaded` or `failed`),
 *   `GET /models?reload=1` (re-scan the folder and preset), `POST /models/load` and `POST /models/unload`
 *   with `{"model": "<id>"}`; chat and embeddings are routed by the `model` field of the usual
 *   `/v1/chat/completions` and `/v1/embeddings` requests.
 */

export interface LlamaEngineOptions {
  /** The `llama-server` binary the artifact ships. */
  binary: string;
  /** Arguments before the router flags; tests run a fake engine through `node`. */
  binaryArgs?: string[];
  modelsDir: string;
  /** Where the preset file is written. */
  presetPath: string;
  /** The environment the process gets (from the config module's host environment); the key is added. */
  env?: Record<string, string>;
  /** Layers offloaded to the GPU; 999 means all of them. */
  gpuLayers?: number;
  readyTimeoutMs?: number;
  /** Delays before each restart after a crash. After as many crashes as entries within `crashWindowMs` it stops trying. */
  restartDelaysMs?: number[];
  crashWindowMs?: number;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

const LOAD_STATES: readonly EngineLoadState[] = ["unloaded", "loading", "loaded", "failed"];

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** The router's preset file for the models it should know. */
export function presetText(models: readonly EngineModelSpec[], gpuLayers: number): string {
  const lines = ["version = 1", "", "[*]", `n-gpu-layers = ${gpuLayers}`, ""];
  for (const m of models) {
    lines.push(`[${m.name}]`, `ctx-size = ${m.contextLength}`);
    if (m.embedding) lines.push("embeddings = true");
    lines.push("");
  }
  return lines.join("\n");
}

export class LlamaServerEngine implements LocalEngine {
  readonly id = "llama.cpp";
  private child: ChildProcess | undefined;
  private port = 0;
  private apiKey = randomBytes(24).toString("base64url");
  private models: EngineModelSpec[] = [];
  private stopping = false;
  private isReady = false;
  private crashes: number[] = [];
  private restartTimer: NodeJS.Timeout | undefined;
  private readonly exitListeners = new Set<(reason: string) => void>();
  private readonly stderrTail: string[] = [];
  private readonly fetcher: typeof fetch;
  private starting: Promise<void> | undefined;

  constructor(private readonly options: LlamaEngineOptions) {
    this.fetcher = options.fetch ?? fetch;
  }

  get ready(): boolean {
    return this.isReady;
  }

  async start(): Promise<void> {
    if (this.starting) return this.starting;
    this.stopping = false;
    this.starting = this.launch().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async launch(): Promise<void> {
    if (this.isReady) return;
    const { options } = this;
    await mkdir(options.modelsDir, { recursive: true });
    await this.writePreset();
    this.port = await freePort();
    this.apiKey = randomBytes(24).toString("base64url");
    const args = [
      ...(options.binaryArgs ?? []),
      "--models-dir",
      options.modelsDir,
      "--models-preset",
      options.presetPath,
      "--models-max",
      "0",
      "--no-models-autoload",
      "--host",
      "127.0.0.1",
      "--port",
      String(this.port),
    ];
    const spawnFn = options.spawn ?? nodeSpawn;
    const child = spawnFn(options.binary, args, {
      env: { ...options.env, LLAMA_API_KEY: this.apiKey },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.stderrTail.length = 0;
    const keepTail = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
        options.log?.(line);
      }
    };
    child.stdout?.on("data", keepTail);
    child.stderr?.on("data", keepTail);

    const exited = new Promise<string>((resolve) => {
      child.once("exit", (code, signal) => resolve(`exited with ${signal ?? `code ${code}`}`));
      child.once("error", (err) => resolve(`couldn't start: ${err.message}`));
    });
    void exited.then((reason) => this.handleExit(child, reason));

    const deadline = Date.now() + (options.readyTimeoutMs ?? 60_000);
    let exitedEarly: string | undefined;
    void exited.then((r) => {
      exitedEarly = r;
    });
    while (Date.now() < deadline) {
      if (exitedEarly) throw this.startError(exitedEarly);
      if (await this.healthy()) {
        this.isReady = true;
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    child.kill();
    throw this.startError("didn't answer in time");
  }

  private startError(reason: string): ApiError {
    const tail = this.stderrTail.slice(-5).join(" | ");
    return new ApiError(
      "unavailable",
      `The model engine (llama-server) ${reason}${tail ? `: ${tail}` : ""}. Check that the binary at ${this.options.binary} runs on this machine.`,
    );
  }

  private async healthy(): Promise<boolean> {
    try {
      const res = await this.fetcher(`http://127.0.0.1:${this.port}/health`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(2000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private handleExit(child: ChildProcess, reason: string): void {
    if (this.child !== child) return;
    this.child = undefined;
    const wasReady = this.isReady;
    this.isReady = false;
    if (this.stopping) return;
    const message = `llama-server ${reason}`;
    for (const listener of [...this.exitListeners]) listener(message);
    if (!wasReady) return; // a failed start is reported to the caller of start()
    const now = Date.now();
    const window = this.options.crashWindowMs ?? 10 * 60_000;
    this.crashes = this.crashes.filter((t) => now - t < window);
    this.crashes.push(now);
    const delays = this.options.restartDelaysMs ?? [500, 2_000, 10_000, 30_000, 60_000];
    const delay = delays[this.crashes.length - 1];
    if (delay === undefined) {
      this.options.log?.(
        "llama-server crashed too often; not restarting. Restart TurnPanel after checking the logs.",
      );
      return;
    }
    this.restartTimer = setTimeout(() => {
      this.start().catch((err) =>
        this.options.log?.(`llama-server restart failed: ${(err as Error).message}`),
      );
    }, delay);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    const child = this.child;
    this.isReady = false;
    if (!child) return;
    this.child = undefined;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      child.once("exit", () => {
        clearTimeout(kill);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  private async writePreset(): Promise<void> {
    const text = presetText(this.models, this.options.gpuLayers ?? 999);
    await mkdir(dirname(this.options.presetPath), { recursive: true });
    const tmp = `${this.options.presetPath}.${process.pid}.tmp`;
    await writeFile(tmp, text, "utf8");
    await rename(tmp, this.options.presetPath);
  }

  async configure(models: readonly EngineModelSpec[]): Promise<void> {
    this.models = [...models];
    await this.writePreset();
    if (this.isReady) await this.call("GET", "/models?reload=1");
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" };
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    if (!this.isReady) {
      throw new ApiError(
        "unavailable",
        "The model engine isn't running. It restarts by itself after a crash; try again shortly.",
      );
    }
    let res: Response;
    try {
      res = await this.fetcher(`http://127.0.0.1:${this.port}${path}`, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new ApiError("unavailable", `The model engine didn't answer: ${(err as Error).message}.`);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new ApiError(
        "unavailable",
        `The model engine refused ${method} ${path} (${res.status}): ${text.slice(0, 300)}`,
      );
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return {};
    }
  }

  async status(): Promise<EngineModelStatus[]> {
    const json = (await this.call("GET", "/models")) as {
      data?: { id: string; status?: { value?: string; exit_code?: number } }[];
    };
    return (json.data ?? []).map((m) => {
      const value = m.status?.value as EngineLoadState | undefined;
      const state: EngineLoadState = value && LOAD_STATES.includes(value) ? value : "unloaded";
      return {
        name: m.id,
        state,
        ...(state === "failed"
          ? { error: `The engine couldn't load it (exit code ${m.status?.exit_code ?? "unknown"}).` }
          : {}),
      };
    });
  }

  async load(name: string): Promise<void> {
    await this.call("POST", "/models/load", { model: name });
  }

  async unload(name: string): Promise<void> {
    await this.call("POST", "/models/unload", { model: name });
  }

  async request(
    path: "/v1/chat/completions" | "/v1/embeddings",
    body: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (!this.isReady) {
      throw new ApiError(
        "unavailable",
        "The model engine isn't running. It restarts by itself after a crash; try again shortly.",
      );
    }
    return this.fetcher(`http://127.0.0.1:${this.port}${path}`, {
      method: "POST",
      headers: this.headers(),
      body,
      signal,
    });
  }

  onExit(listener: (reason: string) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }
}
