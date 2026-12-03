import { execFile } from "node:child_process";
import { arch, cpus, freemem, platform, totalmem } from "node:os";
import { promisify } from "node:util";
import { ApiError } from "@turnpanel/api";
import type { ModelManager } from "./manager.js";
import type { BenchmarkResult, ModelStore } from "./store.js";
import type { LocalEngine, ModelRow } from "./types.js";

const execFileAsync = promisify(execFile);

export interface GpuInfo {
  name: string;
  memoryBytes?: number;
}

export interface HardwareInfo {
  platform: NodeJS.Platform;
  arch: string;
  cpu: { model: string; cores: number };
  gpu: GpuInfo[];
  memory: { totalBytes: number; freeBytes: number };
  /** Apple silicon shares one pool between CPU and GPU. */
  unifiedMemory: boolean;
}

export type RunCommand = (command: string, args: string[]) => Promise<string>;

const defaultRun: RunCommand = async (command, args) => {
  const { stdout } = await execFileAsync(command, args, { timeout: 8000, windowsHide: true });
  return stdout;
};

/** `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`: one `name, MiB` line per GPU. */
export function parseNvidiaSmi(text: string): GpuInfo[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((line) => {
      const i = line.lastIndexOf(",");
      if (i < 0) return [{ name: line }];
      const mib = Number(line.slice(i + 1).trim());
      return [
        { name: line.slice(0, i).trim(), ...(Number.isFinite(mib) ? { memoryBytes: mib * 1024 ** 2 } : {}) },
      ];
    });
}

/** `system_profiler SPDisplaysDataType -json` on macOS. */
export function parseSystemProfiler(text: string): GpuInfo[] {
  try {
    const json = JSON.parse(text) as { SPDisplaysDataType?: Record<string, unknown>[] };
    return (json.SPDisplaysDataType ?? []).flatMap((d) => {
      const name = d.sppci_model ?? d._name;
      return typeof name === "string" ? [{ name }] : [];
    });
  } catch {
    return [];
  }
}

/** `Get-CimInstance Win32_VideoController | Select Name,AdapterRAM | ConvertTo-Json` on Windows. */
export function parseVideoControllers(text: string): GpuInfo[] {
  try {
    const json = JSON.parse(text) as unknown;
    const list = (Array.isArray(json) ? json : [json]) as { Name?: string; AdapterRAM?: number }[];
    return list.flatMap((g) =>
      g?.Name
        ? [
            {
              name: g.Name,
              ...(typeof g.AdapterRAM === "number" && g.AdapterRAM > 0 ? { memoryBytes: g.AdapterRAM } : {}),
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

/** `lspci` lines for VGA and 3D controllers on Linux when there is no NVIDIA tool. */
export function parseLspci(text: string): GpuInfo[] {
  return text
    .split("\n")
    .filter((l) => /VGA compatible controller|3D controller|Display controller/.test(l))
    .map((l) => ({
      name: l.replace(/^.*?(VGA compatible controller|3D controller|Display controller):\s*/, "").trim(),
    }));
}

export async function detectGpus(
  run: RunCommand = defaultRun,
  os: NodeJS.Platform = platform(),
): Promise<GpuInfo[]> {
  const attempt = async (command: string, args: string[], parse: (t: string) => GpuInfo[]) => {
    try {
      return parse(await run(command, args));
    } catch {
      return [];
    }
  };
  if (os === "darwin")
    return attempt("system_profiler", ["SPDisplaysDataType", "-json"], parseSystemProfiler);
  if (os === "win32") {
    return attempt(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json",
      ],
      parseVideoControllers,
    );
  }
  const nvidia = await attempt(
    "nvidia-smi",
    ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
    parseNvidiaSmi,
  );
  return nvidia.length > 0 ? nvidia : attempt("lspci", [], parseLspci);
}

export async function detectHardware(run?: RunCommand): Promise<HardwareInfo> {
  const cores = cpus();
  const apple = platform() === "darwin" && arch() === "arm64";
  const gpu = await detectGpus(run);
  return {
    platform: platform(),
    arch: arch(),
    cpu: { model: cores[0]?.model.trim() ?? "unknown", cores: cores.length },
    gpu: apple ? gpu.map((g) => ({ ...g, memoryBytes: g.memoryBytes ?? totalmem() })) : gpu,
    memory: { totalBytes: totalmem(), freeBytes: freemem() },
    unifiedMemory: apple,
  };
}

/** CPU load between two samples, as a percentage across all cores. */
export class CpuSampler {
  private last = CpuSampler.read();

  private static read() {
    return cpus().reduce(
      (acc, c) => {
        const t = c.times;
        acc.idle += t.idle;
        acc.total += t.user + t.nice + t.sys + t.idle + t.irq;
        return acc;
      },
      { idle: 0, total: 0 },
    );
  }

  /** Percent busy since the previous call (0 on the first call after construction with no time passed). */
  sample(): number {
    const now = CpuSampler.read();
    const idle = now.idle - this.last.idle;
    const total = now.total - this.last.total;
    this.last = now;
    return total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : 0;
  }
}

/** Memory bandwidth in GB/s from copying a large buffer: what generation speed is bound by on most machines. */
export function measureMemoryBandwidth(opts: { bytes?: number; durationMs?: number } = {}): number {
  const size = opts.bytes ?? 256 * 1024 ** 2;
  const from = Buffer.alloc(size, 1);
  const to = Buffer.alloc(size);
  const end = performance.now() + (opts.durationMs ?? 400);
  let copied = 0;
  const start = performance.now();
  while (performance.now() < end) {
    from.copy(to);
    copied += size;
  }
  const seconds = (performance.now() - start) / 1000;
  // A copy reads and writes every byte.
  return Math.round(((copied * 2) / seconds / 1e9) * 10) / 10;
}

/** About 300 tokens of plain text, so prompt processing has something to chew on. */
const BENCH_PROMPT = `${"The quick brown fox jumps over the lazy dog near the quiet river bank. ".repeat(22)}Summarise the passage above in one long paragraph, repeating its details.`;

export interface TokenSpeed {
  generationTokensPerSecond: number;
  promptTokensPerSecond?: number;
}

/** Speed from llama-server's own `timings` when present, else from wall-clock and the token counts. */
export function speedFromResponse(body: unknown, elapsedMs: number): TokenSpeed | undefined {
  const b = body as {
    timings?: { predicted_per_second?: number; prompt_per_second?: number };
    usage?: { completion_tokens?: number };
  };
  const gen = b.timings?.predicted_per_second;
  if (typeof gen === "number" && gen > 0) {
    return {
      generationTokensPerSecond: Math.round(gen * 10) / 10,
      ...(typeof b.timings?.prompt_per_second === "number"
        ? { promptTokensPerSecond: Math.round(b.timings.prompt_per_second * 10) / 10 }
        : {}),
    };
  }
  const n = b.usage?.completion_tokens;
  if (typeof n === "number" && n > 0 && elapsedMs > 0) {
    return { generationTokensPerSecond: Math.round((n / (elapsedMs / 1000)) * 10) / 10 };
  }
  return undefined;
}

export interface HardwareServiceOptions {
  engine: LocalEngine;
  manager: ModelManager;
  store: ModelStore;
  nodeId: string;
  run?: RunCommand;
  clock?: () => Date;
  bandwidth?: () => number;
}

/** Hardware facts and the benchmark the planner and placement suggestions use (models.md §9). */
export class HardwareService {
  private cached: HardwareInfo | undefined;
  readonly cpu = new CpuSampler();

  constructor(private readonly o: HardwareServiceOptions) {}

  /** Static facts are detected once; free memory is refreshed on every call. */
  async info(): Promise<HardwareInfo> {
    this.cached ??= await detectHardware(this.o.run);
    return { ...this.cached, memory: { totalBytes: totalmem(), freeBytes: freemem() } };
  }

  lastBenchmark(): BenchmarkResult | undefined {
    return this.o.store.getBenchmark(this.o.nodeId);
  }

  /**
   * Measures memory bandwidth, then loads each local chat model in turn and measures tokens per second.
   * Models that don't fit are skipped. The previous measurements of models not run are kept.
   */
  async run(modelIds?: string[]): Promise<BenchmarkResult> {
    const previous = this.lastBenchmark();
    const rows = this.o.store
      .listModels()
      .filter((r) => r.nodeId === this.o.nodeId && r.state === "ready" && !r.capabilities.embedding)
      .filter((r) => !modelIds || modelIds.includes(r.id));
    const models: BenchmarkResult["models"] = { ...(previous?.models ?? {}) };
    for (const row of rows) {
      if (this.o.manager.fit(row).verdict === "too_big") continue;
      try {
        const speed = await this.measure(row);
        if (speed) models[row.name] = speed;
      } catch {
        // A model that won't load now (no room beside what is pinned) is left out; the rest are still measured.
      }
    }
    const result: BenchmarkResult = {
      measuredAt: (this.o.clock ?? (() => new Date()))().toISOString(),
      memoryBandwidthGBps: (this.o.bandwidth ?? measureMemoryBandwidth)(),
      models,
    };
    this.o.store.setBenchmark(this.o.nodeId, result);
    return result;
  }

  private async measure(row: ModelRow): Promise<TokenSpeed | undefined> {
    const release = await this.o.manager.acquire(row, { spaceId: "system" });
    try {
      const started = performance.now();
      const res = await this.o.engine.request(
        "/v1/chat/completions",
        JSON.stringify({
          model: row.name,
          messages: [{ role: "user", content: BENCH_PROMPT }],
          max_tokens: 128,
          temperature: 0,
          stream: false,
          // Keep generating past an early end of text so the sample is long enough.
          ignore_eos: true,
        }),
      );
      if (!res.ok)
        throw new ApiError("unavailable", `${row.name} didn't answer the benchmark (${res.status}).`);
      return speedFromResponse(await res.json(), performance.now() - started);
    } finally {
      release();
    }
  }
}
