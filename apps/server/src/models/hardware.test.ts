import { describe, expect, it } from "vitest";
import {
  CpuSampler,
  detectGpus,
  measureMemoryBandwidth,
  parseLspci,
  parseNvidiaSmi,
  parseSystemProfiler,
  parseVideoControllers,
  speedFromResponse,
} from "./hardware.js";

describe("hardware detection", () => {
  it("reads NVIDIA GPUs with their memory", () => {
    expect(parseNvidiaSmi("NVIDIA GeForce RTX 4090, 24564\nNVIDIA GeForce RTX 3060, 12288\n")).toEqual([
      { name: "NVIDIA GeForce RTX 4090", memoryBytes: 24564 * 1024 ** 2 },
      { name: "NVIDIA GeForce RTX 3060", memoryBytes: 12288 * 1024 ** 2 },
    ]);
  });

  it("reads the Mac's GPU", () => {
    const json = JSON.stringify({
      SPDisplaysDataType: [
        { _name: "Apple M3 Max", sppci_model: "Apple M3 Max", spdisplays_vendor: "sppci_vendor_Apple" },
      ],
    });
    expect(parseSystemProfiler(json)).toEqual([{ name: "Apple M3 Max" }]);
    expect(parseSystemProfiler("not json")).toEqual([]);
  });

  it("reads Windows video controllers, one or several", () => {
    expect(parseVideoControllers('{"Name":"AMD Radeon RX 7800 XT","AdapterRAM":17163091968}')).toEqual([
      { name: "AMD Radeon RX 7800 XT", memoryBytes: 17163091968 },
    ]);
    expect(
      parseVideoControllers('[{"Name":"Intel UHD"},{"Name":"NVIDIA T400","AdapterRAM":4293918720}]'),
    ).toHaveLength(2);
  });

  it("falls back to lspci on Linux without NVIDIA tools", async () => {
    const run = async (command: string) => {
      if (command === "nvidia-smi") throw new Error("not found");
      return "00:02.0 VGA compatible controller: Intel Corporation Iris Xe Graphics\n00:1f.3 Audio device: Intel Corporation\n";
    };
    expect(await detectGpus(run, "linux")).toEqual([{ name: "Intel Corporation Iris Xe Graphics" }]);
    expect(parseLspci("")).toEqual([]);
  });

  it("reports no GPU rather than failing when the tools are missing", async () => {
    expect(await detectGpus(async () => Promise.reject(new Error("nope")), "darwin")).toEqual([]);
  });

  it("samples CPU load as a percentage", async () => {
    const sampler = new CpuSampler();
    await new Promise((r) => setTimeout(r, 30));
    const load = sampler.sample();
    expect(load).toBeGreaterThanOrEqual(0);
    expect(load).toBeLessThanOrEqual(100);
  });

  it("measures memory bandwidth in GB/s", () => {
    const gbps = measureMemoryBandwidth({ bytes: 8 * 1024 ** 2, durationMs: 20 });
    expect(gbps).toBeGreaterThan(0.1);
  });
});

describe("model speed", () => {
  it("takes llama-server's own timings when present", () => {
    expect(
      speedFromResponse({ timings: { predicted_per_second: 41.26, prompt_per_second: 380.04 } }, 3000),
    ).toEqual({
      generationTokensPerSecond: 41.3,
      promptTokensPerSecond: 380,
    });
  });

  it("falls back to tokens over wall-clock time", () => {
    expect(speedFromResponse({ usage: { completion_tokens: 100 } }, 2000)).toEqual({
      generationTokensPerSecond: 50,
    });
  });

  it("gives nothing when there is nothing to measure", () => {
    expect(speedFromResponse({}, 1000)).toBeUndefined();
  });
});
