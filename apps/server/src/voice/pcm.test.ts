import { describe, expect, it } from "vitest";
import { chunk, floatToInt16, int16ToFloat, resampleLinear, rms } from "./pcm.js";

describe("pcm", () => {
  it("converts both ways without drifting and clips out of range samples", () => {
    const pcm = Int16Array.from([0, 16384, -16384, 32767, -32768]);
    expect([...floatToInt16(int16ToFloat(pcm))]).toEqual([...pcm]);
    expect([...floatToInt16(Float32Array.from([2, -2]))]).toEqual([32767, -32768]);
  });

  it("resamples to the length the rates imply", () => {
    const out = resampleLinear(new Float32Array(441).fill(0.5), 44_100, 24_000);
    expect(out.length).toBe(240);
    expect(out[100]).toBeCloseTo(0.5);
    const same = new Float32Array(3);
    expect(resampleLinear(same, 16_000, 16_000)).toBe(same);
  });

  it("measures level and chunks without copying", () => {
    expect(rms(new Float32Array(4).fill(0.5))).toBeCloseTo(0.5);
    expect([...chunk(Int16Array.from([1, 2, 3, 4, 5]), 2)].map((c) => [...c])).toEqual([[1, 2], [3, 4], [5]]);
  });
});
