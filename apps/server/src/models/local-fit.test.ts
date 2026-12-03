import { describe, expect, it } from "vitest";
import { localModelFit, parseVmStat } from "./local-fit.js";

const mac = (availableMiB: number) => ({
  platform: "darwin" as const,
  arch: "arm64",
  availableMiB,
  gpu: { name: "Apple M2", memoryMiB: 16384 },
});
const pc = (name: string | null, memoryMiB: number | null) => ({
  platform: "linux" as const,
  arch: "x64",
  availableMiB: 32000,
  gpu: { name, memoryMiB },
});

describe("local model eligibility", () => {
  it("accepts Apple silicon with at least 5 GB free", () => {
    expect(localModelFit(mac(5 * 1024)).eligible).toBe(true);
    expect(localModelFit(mac(5 * 1024 - 1)).eligible).toBe(false);
  });

  it("accepts a dedicated GPU with at least 6 GB of video memory", () => {
    expect(localModelFit(pc("NVIDIA GeForce RTX 3060", 6144)).eligible).toBe(true);
    expect(localModelFit(pc("NVIDIA GeForce GTX 1650", 4096)).eligible).toBe(false);
  });

  it("does not count integrated graphics, a missing GPU or an unknown memory size", () => {
    expect(localModelFit(pc("Intel UHD Graphics 630", 8192)).eligible).toBe(false);
    expect(localModelFit(pc(null, null)).eligible).toBe(false);
    expect(localModelFit(pc("AMD Radeon RX 6700", null)).eligible).toBe(false);
  });

  it("does not treat an Intel Mac as Apple silicon", () => {
    const intel = { ...mac(20000), arch: "x64", gpu: { name: "AMD Radeon Pro", memoryMiB: null } };
    expect(localModelFit(intel).eligible).toBe(false);
  });

  it("recommends a model sized to the memory it will run in", () => {
    expect(localModelFit(mac(5 * 1024)).recommended?.name).toContain("3B");
    expect(localModelFit(mac(10 * 1024)).recommended?.name).toContain("7B");
    expect(localModelFit(mac(24 * 1024)).recommended?.name).toContain("14B");
    expect(localModelFit(pc("NVIDIA GeForce RTX 4090", 24576)).recommended?.name).toContain("14B");
    expect(localModelFit(mac(1024)).recommended).toBeNull();
  });
});

describe("vm_stat", () => {
  it("adds the pages macOS can hand back", () => {
    const text = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               1000.
Pages inactive:                           2000.
Pages speculative:                         500.
Pages purgeable:                           500.
`;
    expect(parseVmStat(text)).toBe(Math.round((4000 * 16384) / 1024 ** 2));
    expect(parseVmStat("nothing")).toBeUndefined();
  });
});
