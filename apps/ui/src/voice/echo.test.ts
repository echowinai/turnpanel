import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import worklet from "./capture.worklet.js?raw";
import { EchoFilter } from "./echo";
import { level } from "./pcm";

function signal(n: number, hz = 1) {
  return Float32Array.from({ length: n }, (_, i) => 0.1 * Math.sin(hz * (0.07 * i + 0.00019 * i * i)));
}

describe("Director render reference", () => {
  it.each([16000, 44100, 48000])("rejects scaled delayed copies through one second at %i Hz", (rate) => {
    const n = rate / 50;
    const ref = signal(n);
    const zero = new Float32Array(n);
    for (const ms of [100, 250, 400, 600, 900, 1000]) {
      for (const gain of [0.05, 0.2, 1, 2]) {
        const filter = new EchoFilter(rate);
        const capture = new Float32Array(rate + 2 * n);
        capture.set(
          ref.map((v) => gain * v),
          (rate * ms) / 1000,
        );
        for (let i = 0; i < capture.length; i += n) {
          const block = capture.subarray(i, i + n);
          expect(level(filter.process(block, i ? zero : ref))).toBeLessThan(1e-6);
        }
      }
    }
  });

  it("keeps quiet independent speech over a tracked reflection and resets on route changes", () => {
    const filter = new EchoFilter(16000);
    const ref = signal(320);
    const quiet = signal(320, 3).map((x) => x * 0.05);
    const zero = new Float32Array(320);
    expect(filter.process(quiet, zero)).toBe(quiet);
    filter.process(zero, ref);
    filter.process(ref, ref);
    const mixture = ref.map((v, i) => v + (quiet[i] ?? 0));
    const result = filter.process(mixture, zero);
    expect(level(result.map((v, i) => v - (quiet[i] ?? 0)))).toBeLessThan(level(quiet) * 0.1);
    filter.reset();
    expect(filter.process(ref, zero)).toBe(ref);
  });

  it("passes unrelated near speech unchanged, expires history and ignores missing references", () => {
    const filter = new EchoFilter(16000);
    const ref = signal(320);
    const near = signal(320, 3);
    const zero = new Float32Array(320);
    expect(filter.process(near, ref)).toBe(near);
    for (let i = 0; i < 50; i++) filter.process(zero, zero);
    expect(filter.process(ref, zero)).toBe(ref);
    expect(filter.process(near, new Float32Array())).toBe(near);
  });

  it("pairs render and capture across 128-sample boundaries with silence before start and after stop", () => {
    type CaptureBlock = [Float32Array, Float32Array, number];
    const messages: CaptureBlock[] = [];
    let frame = 0;
    type Processor = { process(inputs: Float32Array[][]): boolean };
    let processor: Processor | undefined;
    runInNewContext(worklet, {
      sampleRate: 16000,
      get currentFrame() {
        return frame;
      },
      AudioWorkletProcessor: class {
        port = { postMessage: (data: CaptureBlock) => messages.push(data) };
      },
      registerProcessor(_name: string, Capture: new (options: unknown) => Processor) {
        processor = new Capture({ processorOptions: { reference: true } });
      },
    });
    for (let i = 0; i < 5; i++) {
      const input = new Float32Array(128).fill(i + 1);
      processor?.process([[input], i === 2 ? [input] : []]);
      frame += 128;
    }
    expect(messages.map((m) => m[2])).toEqual([0, 0.02]);
    expect(messages.flatMap((pair) => Array.from(pair[1] ?? []))).toEqual(
      Array.from({ length: 640 }, (_, i) => (i >= 256 && i < 384 ? 3 : 0)),
    );
    expect(messages[1]?.[0]?.[0]).toBe(3);
  });
});

it("recovers a mixed onset when a clean delay match arrives at the end of the window", () => {
  const filter = new EchoFilter(16000);
  const zero = new Float32Array(320);
  // Orthogonal signals at equal power. The mixed part alone cannot establish a delay.
  const echo = Float32Array.from({ length: 320 }, (_, i) => (i % 2 ? -0.08 : 0.08));
  const near = Float32Array.from({ length: 320 }, (_, i) => (i % 4 < 2 ? -0.08 : 0.08));
  const mixed = near.map((v, i) => v + (echo[i] ?? 0));
  for (let i = 0; i < 50; i++) filter.process(zero, i < 12 ? echo : zero);
  const blocks = Array.from({ length: 12 }, (_, i) => filter.process(i < 10 ? mixed : echo, zero));
  expect(blocks[0]).toBe(mixed);
  const cleaned = filter.cleanOnset(blocks);
  for (const block of cleaned.slice(0, 10)) expect(block).toEqual(near);
  for (const block of cleaned.slice(10)) expect(level(block)).toBe(0);
  expect(filter.cleanOnset(cleaned)).toEqual(cleaned);
  filter.reset();
  expect(filter.cleanOnset(blocks)).toBe(blocks);
});

it("passes a quiet mixture at low echo gain but still removes an exact copy", () => {
  const filter = new EchoFilter(16000);
  const ref = signal(320);
  const copy = ref.map((v) => v * 0.05);
  const quiet = signal(320, 3);
  const mixed = copy.map((v, i) => v + (quiet[i] ?? 0) * 0.005);
  expect(level(filter.process(copy, ref))).toBeLessThan(1e-6);
  expect(filter.process(mixed, ref)).toBe(mixed);
});
