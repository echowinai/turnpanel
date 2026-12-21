import { ApiError } from "@turnpanel/api";
import { decodeVoiceFrame, encodeVoiceFrame } from "@turnpanel/api/voice-live";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "../api/stream";
import { type ChannelHandlers, VoiceClient } from "./client";
import { EchoFilter } from "./echo";
import type { Mic } from "./mic";
import type { PlaybackContext, PlaybackNode } from "./playback";

class FakePlaybackNode implements PlaybackNode {
  buffer: unknown;
  onended: (() => void) | null = null;
  stopped = false;
  start() {}
  stop() {
    this.stopped = true;
  }
  connect() {}
}

function setup(
  opts: { micError?: Error; startError?: ApiError; echo?: EchoFilter; automaticInterruption?: boolean } = {},
) {
  const sent: Uint8Array[] = [];
  const inputs: unknown[] = [];
  let handlers: ChannelHandlers | undefined;
  let closed = false;
  const nodes: FakePlaybackNode[] = [];
  const order: string[] = [];
  let onBlock: ((b: Float32Array, capturedAt?: number) => void) | undefined;
  let micStopped = false;
  const ctx = {
    currentTime: 0,
    destination: {},
    createBuffer: (_c, length) => ({ getChannelData: () => new Float32Array(length) }),
    createBufferSource: () => {
      const n = new FakePlaybackNode();
      nodes.push(n);
      return n;
    },
  } satisfies PlaybackContext;
  const channel: Channel = {
    id: "s1",
    input: (i) => void inputs.push(i),
    sendBinary: (d) => void sent.push(d),
    close: () => {
      closed = true;
    },
  };
  const stopped: string[] = [];
  const client = new VoiceClient({
    automaticInterruption: opts.automaticInterruption,
    open: (_topic, h) => {
      handlers = h;
      order.push("open");
      return channel;
    },
    startSession: async (input) => {
      order.push(`start:${input.mode}`);
      if (opts.startError) throw opts.startError;
      return { sessionId: "vsn_1", topic: "voice:vsn_1" };
    },
    stopSession: async (id) => void stopped.push(id),
    openMic: async (cb) => {
      order.push("mic");
      if (opts.micError) throw opts.micError;
      onBlock = cb;
      return {
        context: ctx as unknown as AudioContext,
        echo: opts.echo,
        sampleRate: 16_000,
        stop: () => (micStopped = true),
      } satisfies Mic;
    },
    playbackFor: () => ctx,
  });
  return {
    client,
    ctx,
    sent,
    inputs,
    nodes,
    order,
    stopped,
    server: (e: unknown) => handlers?.onEvent(e),
    frame: (seq: number, pcm: Int16Array, sampleRate = 24000) =>
      handlers?.onBinary(encodeVoiceFrame({ sub: "s1", seq, sampleRate, pcm }), "s1"),
    speech: (sub = "s1") =>
      handlers?.onBinary(
        encodeVoiceFrame({ sub, seq: 1, sampleRate: 24_000, pcm: Int16Array.from([1, 2, 3]) }),
        sub,
      ),
    mic: (block: Float32Array, capturedAt?: number) => onBlock?.(block, capturedAt),
    isClosed: () => closed,
    micStopped: () => micStopped,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("VoiceClient", () => {
  it("starts the session first, subscribes, and only then opens the microphone", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", jobId: "job_1" });
    expect(t.order).toEqual(["start:agent", "open", "mic"]);
    expect(t.client.getSnapshot()).toMatchObject({ phase: "live", recording: true });
  });

  it("sends the microphone as binary frames addressed to its subscription", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha" });
    t.mic(new Float32Array(960).fill(0.25));
    expect(t.sent).toHaveLength(3);
    const frame = decodeVoiceFrame(t.sent[0] as Uint8Array);
    expect(frame).toMatchObject({ sub: "s1", sampleRate: 16_000 });
    expect(frame?.pcm.length).toBe(320);
  });

  it("shows partial and final transcripts and the server's state", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", jobId: "job_1" });
    t.server({ type: "state", state: "thinking" });
    t.server({ type: "transcript", role: "user", text: "run the", final: false });
    expect(t.client.getSnapshot()).toMatchObject({
      state: "thinking",
      partial: { role: "user", text: "run the" },
    });
    t.server({ type: "transcript", role: "user", text: "run the tests", final: true });
    t.server({ type: "transcript", role: "assistant", text: "Done.", final: true });
    expect(t.client.getSnapshot().lines).toEqual([
      { role: "user", text: "run the tests" },
      { role: "assistant", text: "Done." },
    ]);
    expect(t.client.getSnapshot().partial).toBeNull();
    t.server({ type: "bogus" });
  });

  it("plays the speech addressed to it and drops it on a flush", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", jobId: "job_1" });
    t.speech("other");
    expect(t.nodes).toHaveLength(0);
    t.speech();
    expect(t.nodes).toHaveLength(1);
    t.server({ type: "flush" });
    expect(t.nodes[0]?.stopped).toBe(true);
  });

  it("keeps speaker bleed, short noises and their tail out of the Gemini stream", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha" });
    t.speech();
    for (let i = 0; i < 25; i++) t.mic(new Float32Array(320).fill(0.04));
    for (let i = 0; i < 6; i++) t.mic(new Float32Array(320).fill(0.3));
    expect(t.nodes[0]?.stopped).toBe(false);
    t.nodes[0]?.onended?.();
    for (let i = 0; i < 15; i++) t.mic(new Float32Array(320).fill(0.04));
    expect(t.sent.every((frame) => decodeVoiceFrame(frame)?.pcm.every((x) => x === 0))).toBe(true);
    expect(t.inputs).toHaveLength(0);
    t.mic(new Float32Array(320).fill(0.04));
    expect(decodeVoiceFrame(t.sent.at(-1) as Uint8Array)?.pcm[0]).toBeGreaterThan(0);
  });

  it("blocks even sustained loud feedback until the person explicitly interrupts", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", jobId: "job_1" });
    t.speech();
    // The server can be idle while the speaker is still playing. 260 ms of loud speaker
    // bleed used to stop playback and send the buffered reply back as another utterance.
    t.server({ type: "state", state: "listening" });
    for (let i = 0; i < 13; i++) t.mic(new Float32Array(320).fill(0.5));
    expect(t.inputs).toEqual([]);
    expect(t.nodes[0]?.stopped).toBe(false);
    expect(t.client.getSnapshot().playing).toBe(true);
    expect(t.sent.filter((frame) => decodeVoiceFrame(frame)?.pcm[0])).toHaveLength(0);
    t.client.interrupt();
    expect(t.nodes[0]?.stopped).toBe(true);
    expect(t.client.getSnapshot().playing).toBe(false);
    expect(t.inputs.filter((i) => (i as { type: string }).type === "barge_in")).toHaveLength(1);
  });

  it("mutes: nothing goes up, and the server is told", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", jobId: "job_1" });
    t.client.setMuted(true);
    t.mic(new Float32Array(960).fill(0.5));
    expect(t.sent).toHaveLength(0);
    expect(t.inputs).toContainEqual({ type: "mute", muted: true });
    expect(t.client.getSnapshot().muted).toBe(true);
  });

  it("ends everything on stop: microphone, subscription, playback, and the server's session", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", jobId: "job_1" });
    t.speech();
    await t.client.stop();
    expect(t.micStopped()).toBe(true);
    expect(t.isClosed()).toBe(true);
    expect(t.nodes[0]?.stopped).toBe(true);
    expect(t.stopped).toEqual(["vsn_1"]);
    expect(t.client.getSnapshot()).toMatchObject({
      phase: "ended",
      recording: false,
      endedReason: "stopped",
    });
    await t.client.stop();
    expect(t.stopped).toEqual(["vsn_1"]);
  });

  it("lets the goodbye finish before closing the microphone's audio context", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha" });
    t.speech();
    t.speech();
    t.server({ type: "ended", reason: "idle" });
    expect(t.isClosed()).toBe(true);
    expect(t.nodes[0]?.stopped).toBe(false);
    t.nodes[0]?.onended?.();
    expect(t.micStopped()).toBe(false);
    t.nodes[1]?.onended?.();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.micStopped()).toBe(true);
    expect(t.client.getSnapshot()).toMatchObject({ phase: "ended", endedReason: "idle", recording: false });
  });

  it("releases the microphone even when the last audio node never finishes", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha" });
    t.speech();
    t.server({ type: "ended", reason: "idle" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.micStopped()).toBe(true);
    expect(t.client.getSnapshot().phase).toBe("ended");
  });

  it("follows the server when it ends the session", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", jobId: "job_1" });
    t.server({ type: "ended", reason: "idle" });
    await vi.advanceTimersByTimeAsync(1);
    expect(t.client.getSnapshot()).toMatchObject({ phase: "ended", endedReason: "idle", recording: false });
    expect(t.micStopped()).toBe(true);
  });

  it("says why the microphone didn't open and ends the session it had started", async () => {
    const denied = new DOMException("no", "NotAllowedError");
    const t = setup({ micError: denied });
    await t.client.start({
      mode: "agent",
      engine: "local",
      director: true,
      spaceId: "spc_alpha",
      jobId: "job_d",
    });
    const snap = t.client.getSnapshot();
    expect(snap.phase).toBe("ended");
    expect(snap.error).toContain("blocked the microphone");
    expect(t.stopped).toEqual(["vsn_1"]);
    expect(snap.recording).toBe(false);
  });

  it("shows the server's refusal as it is worded", async () => {
    const t = setup({
      startError: new ApiError("unavailable", "The voice provider isn't available."),
    });
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", jobId: "job_1" });
    expect(t.client.getSnapshot()).toMatchObject({
      phase: "ended",
      error: "The voice provider isn't available.",
    });
    expect(t.order).toEqual(["start:agent"]);
  });

  it("reports the microphone's level per block to whoever listens, and stops when they leave", async () => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha" });
    const levels: number[] = [];
    const off = t.client.onLevel((l) => levels.push(l));
    t.mic(new Float32Array(320).fill(0.25));
    t.mic(new Float32Array(320));
    off();
    t.mic(new Float32Array(320).fill(0.25));
    expect(levels).toHaveLength(2);
    expect(levels[0]).toBeCloseTo(0.25, 2);
    expect(levels[1]).toBe(0);
  });
});

it("keeps the same Director through navigation and drops disconnected audio", async () => {
  const t = setup();
  await t.client.start({
    mode: "agent",
    director: true,
    engine: "local",
    spaceId: "spc_alpha",
    jobId: "job_1",
  });
  const view = { spaceId: "spc_beta", jobId: "job_2" };
  t.client.directorOptions(view, true);
  t.client.directorOptions(null, false);
  expect(t.inputs).toEqual([
    { type: "view", view },
    { type: "alerts", enabled: true },
    { type: "view", view: null },
    { type: "alerts", enabled: false },
  ]);
  t.server({ type: "review", route: "/inbox" });
  expect(t.client.getSnapshot().review).toBe("/inbox");
  t.speech();
  t.client.connection(true);
  t.speech();
  t.mic(new Float32Array(960));
  expect(t.nodes).toHaveLength(1);
  expect(t.nodes[0]?.stopped).toBe(true);
  expect(t.sent).toHaveLength(0);
  t.client.connection(false);
  expect(t.order).toEqual(["start:agent", "open", "mic"]);
  await t.client.stop();
  expect(t.micStopped()).toBe(true);
});

it("clears the unfinished Director transcript when playback is interrupted", async () => {
  const t = setup();
  await t.client.start({
    mode: "agent",
    director: true,
    engine: "local",
    spaceId: "spc_alpha",
    jobId: "job_1",
  });
  t.server({ type: "transcript", role: "assistant", text: "The build is", final: false });
  expect(t.client.getSnapshot().partial?.text).toBe("The build is");
  t.server({ type: "flush" });
  expect(t.client.getSnapshot().partial).toBeNull();
  await t.client.stop();
});

it("rejects hazardous Director audio, duplicates and out-of-order chunks before scheduling", async () => {
  const t = setup();
  await t.client.start({ mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" });
  t.server({ type: "voice_debug" });
  t.speech();
  t.speech();
  expect(t.nodes).toHaveLength(1);
  expect(t.inputs).toContainEqual(expect.objectContaining({ stage: "play.drop", reason: "order" }));
});
it("bars hazardous alerts and replies and cuts the queued alert and reply on sustained speech", async () => {
  const t = setup({ automaticInterruption: true });
  await t.client.start({ mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" });
  t.server({ type: "voice_debug" });
  t.server({ type: "review", route: "/inbox" });
  const tone = Int16Array.from({ length: 1920 }, (_, i) => 12000 * Math.sin((i * Math.PI) / 3));
  t.frame(1, tone);
  t.frame(2, new Int16Array(1920).fill(32767));
  t.frame(3, new Int16Array(320), 16000);
  expect(t.nodes).toHaveLength(0);
  const ok = new Int16Array(1920).fill(100);
  t.frame(4, ok);
  t.server({ type: "transcript", role: "assistant", text: "The reply.", final: true });
  t.frame(5, tone);
  t.frame(6, ok);
  t.ctx.currentTime += 0.13;
  expect(t.nodes).toHaveLength(2);
  for (let i = 0; i < 12; i++) t.mic(Float32Array.from({ length: 320 }, (_, j) => 0.12 * Math.sin(j / 10)));
  expect(t.nodes.every((n) => n.stopped)).toBe(true);
  expect(t.inputs).toContainEqual({ type: "barge_in", provisional: true });
  t.frame(7, ok);
  expect(t.nodes).toHaveLength(2);
  t.server({ type: "flush" });
  t.frame(8, ok);
  expect(t.nodes).toHaveLength(3);
  await t.client.stop();
});

it.each([100, 200, 300, 400, 500])(
  "guards delayed playback at %i ms without extending the mute",
  async (delay) => {
    const t = setup();
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" });
    // One second of simulated playback and a quiet delayed copy. Drive the
    // actual end callback so the tail starts at playback end, not enqueue.
    const signal = (i: number) => 0.08 * Math.sin((2 * Math.PI * 180 * i) / 16000);
    for (let frame = 0; frame < 20; frame++)
      t.frame(
        frame + 1,
        Int16Array.from({ length: 1200 }, (_, j) => 32767 * signal(((frame * 1200 + j) * 2) / 3)),
      );
    expect(t.nodes).toHaveLength(20);
    for (let frame = 0; frame < 75; frame++) {
      if (frame === 50) for (const node of t.nodes) node.onended?.();
      t.mic(
        Float32Array.from({ length: 320 }, (_, j) => {
          const i = frame * 320 + j - delay * 16;
          return i >= 0 && i < 16000 ? signal(i) * 0.2 : 0;
        }),
      );
    }
    expect(t.inputs.some((i) => (i as { type: string }).type === "barge_in")).toBe(false);
    const audible = t.sent.map((frame) => decodeVoiceFrame(frame)?.pcm.some(Boolean));
    expect(audible.slice(0, 65).some(Boolean)).toBe(false);
    // A delay beyond the tail can reach the server. The first genuine
    // answer should also get through immediately after the tail.
    t.mic(new Float32Array(320).fill(0.01));
    expect(decodeVoiceFrame(t.sent.at(-1) as Uint8Array)?.pcm.some(Boolean)).toBe(true);
    await t.client.stop();
  },
);

it("keeps many overlapping Director turns separate through six minutes of synthetic microphone input", async () => {
  const t = setup({ automaticInterruption: true });
  await t.client.start({ mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" });
  const block = Float32Array.from({ length: 320 }, (_, i) => 0.15 * Math.sin(i / 14));
  const frame = new Int16Array(1920).fill(50);
  for (let turn = 0; turn < 10; turn++) {
    t.server({ type: "review", route: "/inbox" });
    for (let i = 0; i < 12; i++) t.frame(turn * 12 + i + 1, frame);
    t.ctx.currentTime += 0.13;
    for (let i = 0; i < 1800; i++) t.mic(block);
    expect(t.nodes.every((n) => n.stopped)).toBe(true);
    t.server({ type: "flush" });
    expect(t.client.getSnapshot().playing).toBe(false);
  }
  expect(t.inputs.filter((x) => (x as { type: string }).type === "barge_in")).toHaveLength(10);
  expect(t.sent.filter((f) => decodeVoiceFrame(f)?.pcm[5])).toHaveLength(18000);
  await t.client.stop();
});

it("flushes all speaker nodes, keeps input, and replaces written replies without replay", async () => {
  const t = setup();
  const input = { mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" } as const;
  await t.client.start(input);
  const frame = (seq: number) => t.frame(seq, new Int16Array(320).fill(100));
  frame(1);
  frame(2);
  t.client.setSpeakerMuted(true);
  expect(t.nodes.map((n) => n.stopped)).toEqual([true, true]);
  expect(t.inputs).toContainEqual({ type: "speaker", muted: true });
  t.server({ type: "flush" });
  frame(3);
  t.mic(new Float32Array(6400).fill(0.2));
  expect(t.sent.length).toBeGreaterThan(0);
  expect(t.client.getSnapshot()).toMatchObject({ muted: false, recording: true, playing: false });
  for (const text of ["A", "A full reply", "A full reply"])
    t.server({ type: "director.reply", messageId: "a", text });
  t.server({
    type: "director.reply",
    messageId: "a",
    text: 'A full reply <action id="files.open" file="/work/plan.md" label="Review" />',
  });
  t.server({ type: "transcript", role: "assistant", text: "Spoken cue", final: true });
  expect(t.client.getSnapshot().replies).toEqual([{ messageId: "a", text: "A full reply" }]);
  t.client.setSpeakerMuted(false);
  expect(t.nodes).toHaveLength(2);
  frame(4);
  expect(t.nodes).toHaveLength(3);
  await t.client.stop();
  await t.client.start(input);
  expect(t.client.getSnapshot().replies).toBeUndefined();
  expect(t.client.getSnapshot().speakerMuted).toBeFalsy();
  await t.client.stop();
});

it("keeps a delayed copy from cutting Director and forwards the independent interruption onset", async () => {
  const t = setup({ automaticInterruption: true });
  await t.client.start({ mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" });
  const echo = new EchoFilter(16000);
  const zero = new Float32Array(320);
  const render = Float32Array.from({ length: 320 }, (_, i) => 0.15 * Math.sin(i / 12));
  const near = Float32Array.from({ length: 320 }, (_, i) => 0.06 * Math.cos(i / 4));
  for (let seq = 1; seq <= 20; seq++) t.frame(seq, new Int16Array(1920).fill(100));
  t.ctx.currentTime += 0.13;
  for (let i = 0; i < 50; i++) t.mic(echo.process(zero, render));
  for (let i = 0; i < 12; i++) t.mic(echo.process(render, zero));
  expect(t.nodes).toHaveLength(20);
  expect(t.nodes.every((node) => !node.stopped)).toBe(true);
  const mixture = render.map((v, i) => v + (near[i] ?? 0));
  for (let i = 0; i < 9; i++) t.mic(echo.process(mixture, zero));
  expect(t.inputs).toContainEqual({ type: "barge_in", provisional: true });
  expect(t.nodes.every((node) => node.stopped)).toBe(true);
  for (const frame of t.sent.slice(-9)) {
    const pcm = decodeVoiceFrame(frame)?.pcm;
    expect(pcm?.[0]).toBeCloseTo(1966, -1);
  }
  await t.client.stop();
});

it("forwards a soft first word once while counting only the last twelve blocks for interruption", async () => {
  const t = setup({ automaticInterruption: true, echo: new EchoFilter(16000) });
  await t.client.start({ mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" });
  t.frame(1, new Int16Array(1920).fill(100));
  t.ctx.currentTime += 0.13;
  const loud = new Float32Array(320).fill(0.09);
  for (let i = 0; i < 8; i++) t.mic(loud);
  for (let i = 0; i < 18; i++) t.mic(new Float32Array(320).fill((i + 1) / 1000));
  for (let i = 0; i < 8; i++) t.mic(loud);
  expect(t.nodes[0]?.stopped).toBe(false);
  expect(t.sent.every((frame) => decodeVoiceFrame(frame)?.pcm[0] === 0)).toBe(true);
  const before = t.sent.length;
  t.mic(loud);
  expect(t.nodes[0]?.stopped).toBe(true);
  const onset = t.sent.slice(before).map((frame) => decodeVoiceFrame(frame)?.pcm[0]);
  expect(onset).toEqual([
    ...Array.from({ length: 18 }, (_, i) => Math.round(((i + 1) / 1000) * 32768)),
    ...Array(9).fill(Math.round(0.09 * 32768)),
  ]);
  await t.client.stop();
});

it.each(["finish", "interrupt"])(
  "blocks loud feedback through playback and its tail after %s",
  async (action) => {
    const t = setup({ echo: new EchoFilter(16000) });
    await t.client.start({ mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" });
    for (let i = 1; i <= 20; i++) t.frame(i, new Int16Array(1920).fill(100));
    const loud = Float32Array.from({ length: 320 }, (_, i) => 0.2 * Math.sin(i / 9));
    vi.advanceTimersByTime(1000);
    t.ctx.currentTime = 1;
    for (let i = 0; i < 40; i++) t.mic(loud, 0.2 + i * 0.02);
    expect(t.nodes.every((node) => !node.stopped)).toBe(true);
    expect(t.inputs).not.toContainEqual({ type: "barge_in", provisional: true });
    if (action === "interrupt") {
      t.client.interrupt();
      expect(t.inputs).toContainEqual({ type: "barge_in" });
      expect(t.nodes.every((node) => node.stopped)).toBe(true);
    } else {
      t.ctx.currentTime = 1.72;
      for (const node of t.nodes) node.onended?.();
    }
    for (let i = -10; i < 15; i++) t.mic(loud, t.ctx.currentTime + i * 0.02);
    expect(t.sent.every((frame) => !decodeVoiceFrame(frame)?.pcm.some(Boolean))).toBe(true);
    t.mic(loud, t.ctx.currentTime + 0.3);
    expect(decodeVoiceFrame(t.sent.at(-1) as Uint8Array)?.pcm.some(Boolean)).toBe(true);
    await t.client.stop();
  },
);

describe("Director prebuffer", () => {
  const session = { mode: "agent", spaceId: "spc_alpha", director: true, engine: "local" } as const;
  const pcm = new Int16Array(1920).fill(100);
  const blocks = (t: ReturnType<typeof setup>, n: number, value: number) => {
    for (let i = 0; i < n; i++) t.mic(new Float32Array(320).fill(value));
  };
  const voiced = (t: ReturnType<typeof setup>) =>
    t.sent.map((frame) => decodeVoiceFrame(frame)?.pcm[0]).filter(Boolean);
  const provisional = { type: "barge_in", provisional: true };

  it("keeps the reply when the audio clock jumps ahead 96 ms after enqueue", async () => {
    const t = setup({ automaticInterruption: true });
    await t.client.start(session);
    for (let seq = 1; seq <= 57; seq++) t.frame(seq, pcm);
    vi.advanceTimersByTime(96);
    t.ctx.currentTime = 0.32;
    for (let i = 0; i < 9; i++) t.mic(new Float32Array(320).fill(0.09), (120 + i * 20) / 1000);
    expect(t.inputs).not.toContainEqual(provisional);
    expect(t.nodes.every((n) => !n.stopped)).toBe(true);
    vi.advanceTimersByTime(300);
    t.ctx.currentTime = 0.5;
    for (let i = 0; i < 9; i++) t.mic(new Float32Array(320).fill(0.09), (320 + i * 20) / 1000);
    expect(t.inputs).toContainEqual(provisional);
    await t.client.stop();
  });

  it("ignores a backlog captured before playback even when delivered during output", async () => {
    const t = setup({ automaticInterruption: true });
    await t.client.start(session);
    t.ctx.currentTime = 1;
    for (let seq = 1; seq <= 57; seq++) t.frame(seq, pcm);
    vi.advanceTimersByTime(500);
    t.ctx.currentTime = 1.5;
    const loud = new Float32Array(320).fill(0.09);
    for (let i = 0; i < 12; i++) t.mic(loud, (880 + i * 20) / 1000);
    expect(t.nodes).toHaveLength(57);
    expect(t.nodes.every((n) => !n.stopped)).toBe(true);
    expect(t.inputs).not.toContainEqual(provisional);
    for (let i = 0; i < 8; i++) t.mic(loud, (1120 + i * 20) / 1000);
    expect(t.inputs).not.toContainEqual(provisional);
    t.mic(loud, 1.28);
    expect(t.inputs).toContainEqual(provisional);
    expect(t.nodes.every((n) => n.stopped)).toBe(true);
    await t.client.stop();
  });

  it("keeps all 33 + 20 frames when nine loud blocks precede output and fall silent", async () => {
    const t = setup({ automaticInterruption: true });
    await t.client.start(session);
    for (let seq = 64; seq <= 96; seq++) t.frame(seq, pcm);
    expect(t.nodes).toHaveLength(33);
    blocks(t, 9, 0.08);
    for (let seq = 97; seq <= 116; seq++) t.frame(seq, pcm);
    t.ctx.currentTime = 0.13;
    blocks(t, 30, 0);
    expect(t.inputs).not.toContainEqual(provisional);
    expect(voiced(t)).toEqual([]);
    expect(t.nodes).toHaveLength(53);
    expect(t.nodes.every((node) => !node.stopped)).toBe(true);
    for (const node of t.nodes) node.onended?.();
    expect(t.client.getSnapshot().playing).toBe(false);
    await t.client.stop();
  });

  it("keeps crossing speech once, counting only output blocks even with a delayed device", async () => {
    const t = setup({ automaticInterruption: true });
    await t.client.start(session);
    let output = 0.11;
    Object.assign(t.ctx, { getOutputTimestamp: () => ({ contextTime: output }) });
    for (let seq = 1; seq <= 10; seq++) t.frame(seq, pcm);
    t.ctx.currentTime = 0.4;
    // A changing vowel with a second harmonic, as in the server speech gate tests.
    const vowel = Float32Array.from(
      { length: 18 * 320 },
      (_, i) => 0.22 * (0.7 + 0.3 * Math.sin(i * 0.002)) * (Math.sin(i * 0.075) + 0.3 * Math.sin(i * 0.15)),
    );
    for (let i = 0; i < 18; i++) {
      if (i === 9) output = 0.12;
      expect(t.nodes.every((node) => !node.stopped)).toBe(true);
      t.mic(vowel.slice(i * 320, (i + 1) * 320));
    }
    expect(t.nodes.every((node) => node.stopped)).toBe(true);
    expect(t.inputs).toContainEqual(provisional);
    const forwarded = t.sent
      .map((frame) => decodeVoiceFrame(frame)?.pcm)
      .filter((part) => part?.some(Boolean));
    expect(forwarded).toHaveLength(18);
    expect(forwarded.flatMap((part) => Array.from(part ?? []))).toEqual(
      Array.from(vowel, (v) => Math.round(v * 32768)),
    );
    t.frame(11, pcm);
    expect(t.nodes).toHaveLength(10);
    t.server({ type: "flush" });
    t.frame(12, pcm);
    expect(t.nodes).toHaveLength(11);
    await t.client.stop();
  });

  it("ages the lead one block at a time through the 540 ms boundary", async () => {
    const t = setup({ automaticInterruption: true });
    await t.client.start(session);
    for (let seq = 1; seq <= 10; seq++) t.frame(seq, pcm);
    blocks(t, 15, 0.06);
    blocks(t, 1, 0.07);
    t.ctx.currentTime = 0.13;
    blocks(t, 17, 0);
    blocks(t, 9, 0.09);
    expect(voiced(t)).toEqual([Math.round(0.07 * 32768), ...Array(9).fill(Math.round(0.09 * 32768))]);
    await t.client.stop();
  });

  it.each(["silence", "mute", "flush", "stop", "disconnect"])("forgets the lead after %s", async (action) => {
    const t = setup({ automaticInterruption: true });
    await t.client.start(session);
    t.frame(1, pcm);
    blocks(t, 40, 0.07);
    if (action === "mute") {
      t.client.setMuted(true);
      blocks(t, 12, 0.06);
      t.client.setMuted(false);
    } else if (action === "flush") t.server({ type: "flush" });
    else if (action === "stop") {
      await t.client.stop();
      await t.client.start(session);
    } else if (action === "disconnect") {
      t.client.connection(true);
      t.client.connection(false);
    }
    for (let seq = 2; seq <= 40; seq++) t.frame(seq, pcm);
    t.ctx.currentTime = 0.13;
    if (action === "silence") {
      blocks(t, 100, 0);
      t.ctx.currentTime += 2;
    }
    blocks(t, 9, 0.09);
    expect(voiced(t)).toEqual(Array(9).fill(Math.round(0.09 * 32768)));
    await t.client.stop();
  });

  it("honors explicit cancel before output and waits for flush before accepting a new turn", async () => {
    const t = setup({ automaticInterruption: true });
    await t.client.start(session);
    t.frame(1, pcm);
    t.client.interrupt();
    expect(t.inputs).toContainEqual({ type: "barge_in" });
    expect(t.nodes[0]?.stopped).toBe(true);
    t.frame(2, pcm);
    expect(t.nodes).toHaveLength(1);
    t.server({ type: "flush" });
    t.frame(3, pcm);
    expect(t.nodes[1]?.stopped).toBe(false);
    await t.client.stop();
    expect(t.nodes[1]?.stopped).toBe(true);
  });
});
