import { describe, expect, it } from "vitest";
import {
  estimateFit,
  footprintBytes,
  formatBytes,
  hostReserveBytes,
  type LoadedModel,
  planLoad,
} from "./planner.js";

const GiB = 1024 ** 3;
const node = { name: "studio-mac", physicalBytes: 64 * GiB, vmReservedBytes: 8 * GiB };
// Budget: 64 GiB, less the 6.4 GiB host reserve, less 8 GiB of VMs = 49.6 GiB.

const loaded = (id: string, gib: number, lastUsed: number, o: Partial<LoadedModel> = {}): LoadedModel => ({
  id,
  name: id,
  footprint: gib * GiB,
  keepLoaded: false,
  lastUsed,
  busy: 0,
  ...o,
});
const want = (gib: number, name = "qwen-35b") => ({ id: "new", name, footprint: gib * GiB });

describe("the memory planner", () => {
  it("reserves 4 GiB or 10% for the host, whichever is larger", () => {
    expect(hostReserveBytes(16 * GiB)).toBe(4 * GiB);
    expect(hostReserveBytes(64 * GiB)).toBe(Math.ceil(6.4 * GiB));
  });

  it("uses the file's own cache geometry when it has it", () => {
    const withGeometry = footprintBytes({
      bytes: 4 * GiB,
      contextLength: 8192,
      kvBytesPerToken: 131072,
      loadContext: 8192,
    });
    // 4 GiB of weights plus 1 GiB of cache, with overhead.
    expect(withGeometry).toBe(Math.ceil((4 * GiB + 131072 * 8192) * 1.08));
    expect(
      footprintBytes({ bytes: 4 * GiB, contextLength: 4096, kvBytesPerToken: 131072, loadContext: 16384 }),
    ).toBeLessThan(withGeometry);
  });

  it("loads straight away when there is room", () => {
    expect(planLoad(node, [loaded("a", 10, 1)], want(20))).toEqual({ ok: true, evict: [] });
  });

  it("unloads the least recently used model first", () => {
    const plan = planLoad(node, [loaded("old", 20, 1), loaded("recent", 20, 9)], want(25));
    expect(plan).toEqual({ ok: true, evict: ["old"] });
  });

  it("takes more than one when one isn't enough", () => {
    const plan = planLoad(node, [loaded("a", 15, 1), loaded("b", 15, 2), loaded("c", 15, 3)], want(30));
    expect(plan).toEqual({ ok: true, evict: ["a", "b"] });
  });

  it("never unloads a pinned model", () => {
    const plan = planLoad(
      node,
      [loaded("pinned", 30, 1, { keepLoaded: true }), loaded("other", 10, 5)],
      want(15),
    );
    expect(plan).toEqual({ ok: true, evict: ["other"] });
    const refused = planLoad(node, [loaded("pinned", 40, 1, { keepLoaded: true })], want(15));
    expect(refused).toMatchObject({ ok: false, why: "never_fits" });
    expect((refused as { message: string }).message).toMatch(/pinned/);
  });

  it("refuses with the numbers when it can't fit", () => {
    const plan = planLoad(node, [], want(70));
    expect(plan).toMatchObject({ ok: false, why: "never_fits" });
    expect((plan as { message: string }).message).toContain(
      "qwen-35b needs 70 GB; 49.6 GB is free on studio-mac",
    );
  });

  it("waits for a busy model rather than failing when finishing would make room", () => {
    const plan = planLoad(node, [loaded("busy", 40, 1, { busy: 1 })], want(30));
    expect(plan).toMatchObject({ ok: false, why: "in_use", waitFor: ["busy"] });
  });

  it("counts what space VMs reserve", () => {
    const small = { ...node, vmReservedBytes: 40 * GiB };
    expect(planLoad(small, [], want(20))).toMatchObject({ ok: false });
    expect(planLoad({ ...small, vmReservedBytes: 0 }, [], want(20))).toMatchObject({ ok: true });
  });
});

describe("the fit estimate", () => {
  it("says fits, tight or too big", () => {
    const input = (gib: number) => ({
      name: "m",
      bytes: gib * GiB,
      contextLength: 4096,
      kvBytesPerToken: 0,
      loadContext: 4096,
    });
    expect(estimateFit(node, 0, input(8)).verdict).toBe("fits");
    expect(estimateFit(node, 0, input(44)).verdict).toBe("tight");
    const big = estimateFit(node, 0, input(60));
    expect(big.verdict).toBe("too_big");
    expect(big.message).toContain("is available on studio-mac");
  });

  it("subtracts models pinned to stay loaded", () => {
    const m = { name: "m", bytes: 30 * GiB, contextLength: 4096, kvBytesPerToken: 0, loadContext: 4096 };
    expect(estimateFit(node, 0, m).verdict).not.toBe("too_big");
    expect(estimateFit(node, 25 * GiB, m).verdict).toBe("too_big");
  });

  it("formats sizes plainly", () => {
    expect(formatBytes(38 * GiB)).toBe("38 GB");
    expect(formatBytes(300 * 1024 ** 2)).toBe("300 MB");
  });
});
