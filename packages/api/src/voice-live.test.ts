import { describe, expect, it } from "vitest";
import { decodeVoiceFrame, encodeVoiceFrame, isVoiceAudioOut, voiceInput } from "./voice-live.js";

describe("voice audio frames", () => {
  it("round trips samples, sequence, rate and subscription id", () => {
    const pcm = Int16Array.from([0, 1, -1, 32767, -32768, 1234]);
    const frame = decodeVoiceFrame(encodeVoiceFrame({ sub: "s7", seq: 42, sampleRate: 24_000, pcm }));
    expect(frame).toEqual({ sub: "s7", seq: 42, sampleRate: 24_000, pcm });
  });

  it("writes samples little endian whatever the host", () => {
    const bytes = encodeVoiceFrame({ sub: "a", seq: 1, sampleRate: 16_000, pcm: Int16Array.from([0x0102]) });
    expect([...bytes.subarray(bytes.length - 2)]).toEqual([0x02, 0x01]);
  });

  it("decodes frames that sit at an odd offset in a larger buffer", () => {
    const encoded = encodeVoiceFrame({ sub: "x", seq: 3, sampleRate: 16_000, pcm: Int16Array.from([5, -5]) });
    const padded = new Uint8Array(encoded.length + 3);
    padded.set(encoded, 3);
    expect(decodeVoiceFrame(padded.subarray(3))?.pcm).toEqual(Int16Array.from([5, -5]));
  });

  it("ignores what it does not know instead of throwing", () => {
    expect(decodeVoiceFrame(new Uint8Array(3))).toBeUndefined();
    const future = encodeVoiceFrame({ sub: "a", seq: 1, sampleRate: 16_000, pcm: new Int16Array(2) });
    future[0] = 2;
    expect(decodeVoiceFrame(future)).toBeUndefined();
    const odd = encodeVoiceFrame({ sub: "a", seq: 1, sampleRate: 16_000, pcm: new Int16Array(2) }).subarray(
      0,
      14,
    );
    expect(decodeVoiceFrame(odd)).toBeUndefined();
  });

  it("refuses a subscription id too long for its length byte", () => {
    expect(() =>
      encodeVoiceFrame({ sub: "x".repeat(256), seq: 1, sampleRate: 16_000, pcm: new Int16Array(0) }),
    ).toThrow(RangeError);
  });

  it("tells audio events from JSON ones, and checks what the client sends", () => {
    expect(isVoiceAudioOut({ voiceAudio: true, seq: 1, sampleRate: 24_000, pcm: new Int16Array(0) })).toBe(
      true,
    );
    expect(isVoiceAudioOut({ type: "state" })).toBe(false);
    expect(voiceInput.safeParse({ type: "mute", muted: true }).success).toBe(true);
    expect(voiceInput.safeParse({ type: "dance" }).success).toBe(false);
  });
});
