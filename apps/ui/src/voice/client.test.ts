import { ApiError } from "@turnpanel/api";
import { decodeVoiceFrame, encodeVoiceFrame } from "@turnpanel/api/voice-live";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "../api/stream";
import { type ChannelHandlers, VoiceClient } from "./client";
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

function setup(opts: { micError?: Error; startError?: ApiError } = {}) {
  const sent: Uint8Array[] = [];
  const inputs: unknown[] = [];
  let handlers: ChannelHandlers | undefined;
  let closed = false;
  const nodes: FakePlaybackNode[] = [];
  const order: string[] = [];
  let onBlock: ((b: Float32Array) => void) | undefined;
  let micStopped = false;
  const ctx: PlaybackContext = {
    currentTime: 0,
    destination: {},
    createBuffer: (_c, length) => ({ getChannelData: () => new Float32Array(length) }),
    createBufferSource: () => {
      const n = new FakePlaybackNode();
      nodes.push(n);
      return n;
    },
  };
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
        context: {} as AudioContext,
        sampleRate: 16_000,
        stop: () => (micStopped = true),
      } satisfies Mic;
    },
    playbackFor: () => ctx,
  });
  return {
    client,
    sent,
    inputs,
    nodes,
    order,
    stopped,
    server: (e: unknown) => handlers?.onEvent(e),
    speech: (sub = "s1") =>
      handlers?.onBinary(
        encodeVoiceFrame({ sub, seq: 1, sampleRate: 24_000, pcm: Int16Array.from([1, 2, 3]) }),
        sub,
      ),
    mic: (block: Float32Array) => onBlock?.(block),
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
    await t.client.start({ mode: "agent", spaceId: "spc_alpha" });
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
