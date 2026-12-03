import { describe, expect, it } from "vitest";
import { FrameCutter, floatToInt16, int16ToFloat, level, StreamResampler } from "./pcm";

describe("microphone samples to 16 bit", () => {
  it("scales, rounds and clips", () => {
    expect([...floatToInt16(Float32Array.from([0, 0.5, -0.5, 1, -1, 2, -2]))]).toEqual([
      0, 16384, -16384, 32767, -32768, 32767, -32768,
    ]);
  });

  it("round trips what 16 bit can hold", () => {
    const pcm = Int16Array.from([0, 1, -1, 12345, -32768, 32767]);
    expect([...floatToInt16(int16ToFloat(pcm))]).toEqual([...pcm]);
  });

  it("measures level", () => {
    expect(level(new Float32Array(10).fill(0.5))).toBeCloseTo(0.5);
    expect(level(new Float32Array(0))).toBe(0);
  });
});

describe("StreamResampler", () => {
  const ramp = (n: number) => Float32Array.from({ length: n }, (_, i) => i / n);

  it("passes audio through untouched when the rates match", () => {
    const input = ramp(10);
    expect(new StreamResampler(16_000, 16_000).process(input)).toBe(input);
  });

  it("gives about a third of the samples going from 48 kHz to 16 kHz", () => {
    expect(new StreamResampler(48_000, 16_000).process(ramp(960)).length).toBe(320);
    expect(new StreamResampler(44_100, 16_000).process(ramp(441)).length).toBeGreaterThanOrEqual(159);
  });

  it("gives the same result in blocks as in one go, so block edges don't click", () => {
    const input = Float32Array.from({ length: 4410 }, (_, i) => Math.sin(i / 20));
    const whole = new StreamResampler(44_100, 16_000).process(input);
    const parts = new StreamResampler(44_100, 16_000);
    const pieces: number[] = [];
    for (let at = 0; at < input.length; at += 441)
      pieces.push(...parts.process(input.subarray(at, at + 441)));
    // The very last sample can fall either side of the edge by floating point rounding; every other one matches.
    expect(Math.abs(pieces.length - whole.length)).toBeLessThanOrEqual(1);
    for (let i = 0; i < Math.min(whole.length, pieces.length); i++)
      expect(pieces[i]).toBeCloseTo(whole[i] as number, 5);
  });

  it("keeps a constant signal constant", () => {
    const out = new StreamResampler(48_000, 16_000).process(new Float32Array(480).fill(0.25));
    expect([...out.subarray(1)].every((v) => Math.abs(v - 0.25) < 1e-6)).toBe(true);
  });
});

describe("FrameCutter", () => {
  it("cuts frames of exactly the size and carries the rest to the next push", () => {
    const cutter = new FrameCutter(4);
    expect(cutter.push(Int16Array.from([1, 2, 3])).length).toBe(0);
    const frames = cutter.push(Int16Array.from([4, 5, 6, 7, 8, 9]));
    expect(frames.map((f) => [...f])).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ]);
    expect([...cutter.flush()]).toEqual([9]);
    expect(cutter.flush().length).toBe(0);
  });
});
