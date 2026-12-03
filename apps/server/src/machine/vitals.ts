import { execFile } from "node:child_process";
import { stat, statfs } from "node:fs/promises";
import { arch, cpus, freemem, type as osType, release, totalmem } from "node:os";
import { promisify } from "node:util";
import type { MachineSpecs, settingsTools } from "@turnpanel/api";
import { CpuSampler } from "../models/hardware.js";

const execFileAsync = promisify(execFile);
const MIB = 1024 * 1024;
const HOST_CORES = cpus().length;

/** A VM sees only its own cores. Its node supplies the actual host total. */
export function withHostCpuCount(
  specs: MachineSpecs | undefined,
  cores = HOST_CORES,
): MachineSpecs | undefined {
  return specs ? { ...specs, hostCores: cores > 0 ? cores : specs.hostCores } : undefined;
}

export type Run = (command: string, args: string[]) => Promise<string>;

const defaultRun: Run = async (command, args) => {
  const { stdout } = await execFileAsync(command, args, { timeout: 4000, windowsHide: true });
  return stdout;
};

type Gpu = NonNullable<settingsTools.VitalsView["gpu"]>;
type GpuReading = Omit<Gpu, "name"> & { name?: string };

const num = (text: string | undefined): number | null => {
  if (text === undefined) return null;
  const n = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(n) ? n : null;
};

/**
 * `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`.
 * The first GPU; a field the driver cannot report (`[N/A]`, `[Not Supported]`) is null.
 */
export function parseNvidiaVitals(text: string): GpuReading | undefined {
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return undefined;
  const [name, util, used, total, temp] = line.split(",").map((f) => f.trim());
  if (!name) return undefined;
  return {
    name,
    usagePct: num(util),
    vramUsedBytes: (() => {
      const n = num(used);
      return n === null ? null : n * MIB;
    })(),
    vramTotalBytes: (() => {
      const n = num(total);
      return n === null ? null : n * MIB;
    })(),
    temperatureC: num(temp),
  };
}

/**
 * `ioreg -r -d 1 -w0 -c IOAccelerator` on macOS: the GPU's `Device Utilization %` from its performance
 * statistics. Apple silicon shares memory with the CPU, so there is no video memory figure.
 */
export function parseIoregUtilisation(text: string): GpuReading | undefined {
  const m = /"Device Utilization %"\s*=\s*(\d+(?:\.\d+)?)/.exec(text);
  if (!m) return undefined;
  return { usagePct: Number(m[1]), vramUsedBytes: null, vramTotalBytes: null, temperatureC: null };
}

/** `vm_stat` on macOS: bytes the system can hand out without swapping (free, inactive, speculative, purgeable). */
export function parseVmStatAvailable(text: string): number | undefined {
  const size = /page size of (\d+) bytes/.exec(text)?.[1];
  if (!size) return undefined;
  const pages = (label: string) => Number(new RegExp(`Pages ${label}:\\s+(\\d+)`).exec(text)?.[1] ?? 0);
  const count = pages("free") + pages("inactive") + pages("speculative") + pages("purgeable");
  return count > 0 ? count * Number(size) : undefined;
}

export interface VitalsDeps {
  /** The folder whose disk is reported. */
  dataDir: string;
  /** The GPU's name from hardware detection, or null when the machine has none. */
  gpuName(): Promise<string | null>;
  platform?: NodeJS.Platform;
  run?: Run;
  cpu?: { sample(): number };
  now?: () => number;
  /** How long a reading is reused, so many open windows cost one sample (default 1000 ms). */
  cacheMs?: number;
}

/** Live host readings (CPU, memory, GPU, data disk), sampled on demand and cached for about a second. */
export class VitalsSampler {
  private readonly specs = {
    processor: cpus()[0]?.model ?? "Unknown processor",
    architecture: arch() === "x64" ? "x64" : arch(),
    hostCores: Math.max(1, cpus().length),
    os: osType(),
    kernel: release(),
    gpus: [],
  };
  private readonly cpu: { sample(): number };
  private cached: { at: number; value: settingsTools.VitalsView } | undefined;
  private inflight: Promise<settingsTools.VitalsView> | undefined;

  constructor(private readonly d: VitalsDeps) {
    this.cpu = d.cpu ?? new CpuSampler();
  }

  read(): Promise<settingsTools.VitalsView> {
    const now = (this.d.now ?? Date.now)();
    if (this.cached && now - this.cached.at < (this.d.cacheMs ?? 1000))
      return Promise.resolve(this.cached.value);
    this.inflight ??= this.sample(now).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async sample(at: number): Promise<settingsTools.VitalsView> {
    const platform = this.d.platform ?? process.platform;
    const run = this.d.run ?? defaultRun;
    const attempt = async <T>(command: string, args: string[], parse: (t: string) => T | undefined) => {
      try {
        return parse(await run(command, args));
      } catch {
        return undefined;
      }
    };

    const total = totalmem();
    const [available, gpuName, reading, fs] = await Promise.all([
      platform === "darwin" ? attempt("vm_stat", [], parseVmStatAvailable) : Promise.resolve(undefined),
      this.d.gpuName().catch(() => null),
      platform === "darwin"
        ? attempt("ioreg", ["-r", "-d", "1", "-w0", "-c", "IOAccelerator"], parseIoregUtilisation)
        : attempt(
            "nvidia-smi",
            [
              "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
              "--format=csv,noheader,nounits",
            ],
            parseNvidiaVitals,
          ),
      statfs(this.d.dataDir).catch(() => undefined),
    ]);

    let workDisk: settingsTools.VitalsView["workDisk"];
    try {
      const [data, work] = await Promise.all([stat(this.d.dataDir), stat("/work")]);
      if (data.dev !== work.dev) {
        const volume = await statfs("/work");
        const totalBytes = volume.blocks * volume.bsize;
        workDisk = { usedBytes: Math.max(0, totalBytes - volume.bavail * volume.bsize), totalBytes };
      }
    } catch {
      /* /work is optional on the host. */
    }
    const free = Math.min(total, available ?? freemem());
    const name = reading?.name ?? gpuName;
    const mhz = cpus()[0]?.speed ?? 0;
    const diskTotal = fs ? fs.blocks * fs.bsize : 0;
    const diskFree = fs ? fs.bavail * fs.bsize : 0;
    const value: settingsTools.VitalsView = {
      specs: {
        ...this.specs,
        gpus: name
          ? [{ name, ...(reading?.vramTotalBytes != null ? { memoryBytes: reading.vramTotalBytes } : {}) }]
          : [],
      },
      cpu: {
        usagePct: this.cpu.sample(),
        cores: cpus().length,
        speedGHz: mhz > 0 ? Math.round(mhz / 100) / 10 : null,
      },
      ram: { usedBytes: Math.max(0, total - free), totalBytes: total },
      gpu: name
        ? {
            name,
            usagePct: reading?.usagePct ?? null,
            vramUsedBytes: reading?.vramUsedBytes ?? null,
            vramTotalBytes: reading?.vramTotalBytes ?? null,
            temperatureC: reading?.temperatureC ?? null,
          }
        : null,
      disk: { usedBytes: Math.max(0, diskTotal - diskFree), totalBytes: diskTotal },
      ...(workDisk ? { workDisk } : {}),
      sampledAt: new Date(at).toISOString(),
    };
    this.cached = { at, value };
    return value;
  }
}
