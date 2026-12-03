import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseIoregUtilisation,
  parseNvidiaVitals,
  parseVmStatAvailable,
  VitalsSampler,
  withHostCpuCount,
} from "./vitals.js";

const dataDir = () => mkdtempSync(join(tmpdir(), "vitals-"));

describe("vitals parsers", () => {
  it("reads utilisation, video memory and temperature from nvidia-smi", () => {
    expect(parseNvidiaVitals("NVIDIA GeForce RTX 4090, 37, 2048, 24564, 51\n")).toEqual({
      name: "NVIDIA GeForce RTX 4090",
      usagePct: 37,
      vramUsedBytes: 2048 * 1024 ** 2,
      vramTotalBytes: 24564 * 1024 ** 2,
      temperatureC: 51,
    });
  });

  it("treats fields the driver cannot report as unknown", () => {
    expect(parseNvidiaVitals("Tesla T4, [N/A], [N/A], 15360, [Not Supported]")).toMatchObject({
      usagePct: null,
      vramUsedBytes: null,
      vramTotalBytes: 15360 * 1024 ** 2,
      temperatureC: null,
    });
    expect(parseNvidiaVitals("")).toBeUndefined();
  });

  it("reads the Apple GPU's device utilisation from ioreg", () => {
    const text =
      '"PerformanceStatistics" = {"Renderer Utilization %"=12,"Device Utilization %"=23,"Tiler Utilization %"=9}';
    expect(parseIoregUtilisation(text)).toMatchObject({ usagePct: 23, vramTotalBytes: null });
    expect(parseIoregUtilisation("nothing here")).toBeUndefined();
  });

  it("counts free, inactive, speculative and purgeable pages as available on macOS", () => {
    const text = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               100.",
      "Pages active:                             900.",
      "Pages inactive:                           200.",
      "Pages speculative:                         50.",
      "Pages purgeable:                           10.",
    ].join("\n");
    expect(parseVmStatAvailable(text)).toBe(360 * 16384);
    expect(parseVmStatAvailable("garbage")).toBeUndefined();
  });
});

describe("VitalsSampler", () => {
  const nvidia = async (command: string) => {
    if (command === "nvidia-smi") return "NVIDIA RTX A2000, 80, 4000, 6000, 60";
    throw new Error("not found");
  };

  it("reports CPU, memory, disk and the GPU's readings", async () => {
    const sampler = new VitalsSampler({
      dataDir: dataDir(),
      gpuName: async () => "NVIDIA RTX A2000",
      platform: "linux",
      run: nvidia,
      cpu: { sample: () => 42.5 },
    });
    const v = await sampler.read();
    expect(v.cpu.usagePct).toBe(42.5);
    expect(v.cpu.cores).toBeGreaterThan(0);
    expect(v.specs).toMatchObject({ hostCores: v.cpu.cores });
    expect(v.specs?.processor).toBeTruthy();
    expect(v.specs?.architecture).toBeTruthy();
    expect(v.specs?.kernel).toBeTruthy();
    expect(v.ram.totalBytes).toBeGreaterThan(0);
    expect(v.ram.usedBytes).toBeLessThanOrEqual(v.ram.totalBytes);
    expect(v.disk.totalBytes).toBeGreaterThan(0);
    expect(v.gpu).toEqual({
      name: "NVIDIA RTX A2000",
      usagePct: 80,
      vramUsedBytes: 4000 * 1024 ** 2,
      vramTotalBytes: 6000 * 1024 ** 2,
      temperatureC: 60,
    });
  });

  it("has no GPU when none is detected, and no utilisation when the machine cannot measure it", async () => {
    const none = new VitalsSampler({
      dataDir: dataDir(),
      gpuName: async () => null,
      platform: "linux",
      run: async () => {
        throw new Error("no nvidia-smi");
      },
      cpu: { sample: () => 1 },
    });
    expect((await none.read()).gpu).toBeNull();
    const blind = new VitalsSampler({
      dataDir: dataDir(),
      gpuName: async () => "Basic Display Adapter",
      platform: "win32",
      run: async () => {
        throw new Error("no nvidia-smi");
      },
      cpu: { sample: () => 1 },
    });
    expect((await blind.read()).gpu).toMatchObject({ name: "Basic Display Adapter", usagePct: null });
  });

  it("uses ioreg and vm_stat on macOS", async () => {
    const sampler = new VitalsSampler({
      dataDir: dataDir(),
      gpuName: async () => "Apple M3 Max",
      platform: "darwin",
      cpu: { sample: () => 5 },
      run: async (command) => {
        if (command === "ioreg") return '"Device Utilization %"=61';
        if (command === "vm_stat")
          return "page size of 16384 bytes\nPages free: 1000.\nPages inactive: 1000.";
        throw new Error("unexpected");
      },
    });
    const v = await sampler.read();
    expect(v.gpu).toMatchObject({ name: "Apple M3 Max", usagePct: 61, vramTotalBytes: null });
  });

  it("reuses a reading for the cache window so many windows cost one sample", async () => {
    let samples = 0;
    let t = 1_000_000;
    const sampler = new VitalsSampler({
      dataDir: dataDir(),
      gpuName: async () => null,
      platform: "linux",
      run: async () => {
        throw new Error("none");
      },
      cpu: { sample: () => ++samples },
      now: () => t,
    });
    const [a, b] = await Promise.all([sampler.read(), sampler.read()]);
    expect(a).toBe(b);
    await sampler.read();
    expect(samples).toBe(1);
    t += 1500;
    const refreshed = await sampler.read();
    expect(refreshed.cpu.usagePct).toBe(2);
    expect(refreshed.specs?.processor).toBe(a.specs?.processor);
    expect(refreshed.specs?.kernel).toBe(a.specs?.kernel);
  });
});

it("uses the node's host core count for VM specifications while preserving guest identity", () => {
  const guest = {
    processor: "Fixture CPU",
    architecture: "arm64",
    hostCores: 4,
    os: "Fixture Linux",
    kernel: "6.8",
    gpus: [],
  };
  expect(withHostCpuCount(guest, 12)).toEqual({ ...guest, hostCores: 12 });
  expect(guest.hostCores).toBe(4);
  expect(withHostCpuCount(undefined, 12)).toBeUndefined();
});
