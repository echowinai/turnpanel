import { describe, expect, it } from "vitest";
import { Playback, type PlaybackContext, type PlaybackNode } from "./playback";

class FakeNode implements PlaybackNode {
  buffer: unknown;
  onended: (() => void) | null = null;
  startedAt: number | undefined;
  stopped = false;
  start(when: number) {
    this.startedAt = when;
  }
  stop() {
    this.stopped = true;
  }
  connections: unknown[][] = [];
  connect(...args: unknown[]) {
    this.connections.push(args);
  }
}

function fakeContext() {
  const nodes: FakeNode[] = [];
  const ctx = {
    currentTime: 10,
    destination: {},
    createBuffer: (_c: number, length: number, rate: number) => {
      const data = new Float32Array(length);
      return { getChannelData: () => data, length, rate };
    },
    createBufferSource: () => {
      const n = new FakeNode();
      nodes.push(n);
      return n;
    },
  };
  return { ctx: ctx as PlaybackContext & { currentTime: number }, nodes, ctxRaw: ctx };
}

describe("Playback", () => {
  it("schedules frames back to back, a little ahead of now", () => {
    const { ctx, nodes } = fakeContext();
    const idle: boolean[] = [];
    const playback = new Playback(ctx, (p) => idle.push(p));
    playback.enqueue(new Int16Array(2400), 24_000);
    playback.enqueue(new Int16Array(2400), 24_000);
    expect(nodes[0]?.startedAt).toBeCloseTo(10.12);
    expect(nodes[1]?.startedAt).toBeCloseTo(10.22);
    expect(playback.playing).toBe(true);
    expect(idle).toEqual([true]);
  });

  it("starts again ahead of now after the queue ran dry", () => {
    const { ctxRaw, ctx, nodes } = fakeContext();
    const idle: boolean[] = [];
    const playback = new Playback(ctx, (p) => idle.push(p));
    playback.enqueue(new Int16Array(2400), 24_000);
    nodes[0]?.onended?.();
    expect(playback.playing).toBe(false);
    ctxRaw.currentTime = 20;
    playback.enqueue(new Int16Array(2400), 24_000);
    expect(nodes[1]?.startedAt).toBeCloseTo(20.12);
    expect(idle).toEqual([true, false, true]);
  });

  it("drops everything on flush, whether playing or queued", () => {
    const { ctx, nodes } = fakeContext();
    const idle: boolean[] = [];
    const playback = new Playback(ctx, (p) => idle.push(p));
    playback.enqueue(new Int16Array(2400), 24_000);
    playback.enqueue(new Int16Array(2400), 24_000);
    playback.flush();
    expect(nodes.every((n) => n.stopped)).toBe(true);
    expect(playback.playing).toBe(false);
    expect(idle).toEqual([true, false]);
    // A late frame after the flush starts a fresh queue.
    playback.enqueue(new Int16Array(2400), 24_000);
    expect(nodes[2]?.startedAt).toBeCloseTo(10.12);
  });

  it("ignores empty frames", () => {
    const { ctx, nodes } = fakeContext();
    new Playback(ctx).enqueue(new Int16Array(0), 24_000);
    expect(nodes).toHaveLength(0);
  });
});

it("taps the scheduled source itself, so flushing also cancels future reference samples", () => {
  const { ctx, nodes } = fakeContext();
  const tap = {} as AudioWorkletNode;
  const playback = new Playback(ctx, undefined, tap);
  playback.enqueue(new Int16Array(1920), 24000);
  playback.enqueue(new Int16Array(1920), 24000);
  expect(nodes[0]?.startedAt).toBeCloseTo(10.12);
  expect(nodes[1]?.startedAt).toBeCloseTo(10.2);
  for (const node of nodes) expect(node.connections).toEqual([[ctx.destination], [tap, 0, 1]]);
  playback.flush();
  expect(nodes.every((node) => node.stopped)).toBe(true);
});

it("uses scheduled output time across prebuffer, underrun and flush", () => {
  const { ctx } = fakeContext();
  const playback = new Playback(ctx);
  const frame = new Int16Array(1920);
  playback.enqueue(frame, 24000);
  expect(playback.duringOutput()).toBe(false);
  ctx.currentTime = 10.13;
  expect(playback.duringOutput()).toBe(true);
  ctx.currentTime = 11;
  expect(playback.duringOutput()).toBe(false);
  playback.enqueue(frame, 24000);
  expect(playback.duringOutput()).toBe(false);
  ctx.currentTime = 11.13;
  expect(playback.duringOutput()).toBe(true);
  playback.flush();
  expect(playback.duringOutput()).toBe(false);
});
