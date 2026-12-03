import { decodeVoiceFrame, encodeVoiceFrame, VOICE_UP_SAMPLE_RATE } from "@turnpanel/api/voice-live";
import { describe, expect, it } from "vitest";
import { MicEncoder, speechFor } from "./frames";
import { FRAME_SAMPLES } from "./pcm";

describe("MicEncoder", () => {
  it("sends 20 ms frames at 16 kHz addressed to the subscription, numbered from 1", () => {
    const encoder = new MicEncoder("s3", VOICE_UP_SAMPLE_RATE);
    // 1000 samples: three whole frames and a remainder.
    const frames = encoder.encode(new Float32Array(1000).fill(0.5));
    expect(frames).toHaveLength(3);
    const decoded = frames.map((f) => decodeVoiceFrame(f));
    expect(decoded.map((f) => f?.seq)).toEqual([1, 2, 3]);
    expect(
      decoded.every((f) => f?.sub === "s3" && f.sampleRate === 16_000 && f.pcm.length === FRAME_SAMPLES),
    ).toBe(true);
    expect(decoded[0]?.pcm[0]).toBe(16384);
    // The remainder joins the next block.
    expect(encoder.encode(new Float32Array(1000)).length).toBe(3);
    expect(decodeVoiceFrame(encoder.encode(new Float32Array(1000))[0] as Uint8Array)?.seq).toBeGreaterThan(6);
  });

  it("resamples a 48 kHz context down to 16 kHz first", () => {
    const encoder = new MicEncoder("s1", 48_000);
    const frames = encoder.encode(new Float32Array(960 * 3));
    expect(frames).toHaveLength(3);
    expect(decodeVoiceFrame(frames[0] as Uint8Array)?.sampleRate).toBe(16_000);
  });
});

describe("speechFor", () => {
  const speech = (sub: string) =>
    encodeVoiceFrame({ sub, seq: 1, sampleRate: 24_000, pcm: Int16Array.from([1, 2]) });

  it("picks out frames for its own subscription and ignores the rest", () => {
    expect(speechFor("s1", speech("s1"))?.pcm).toEqual(Int16Array.from([1, 2]));
    expect(speechFor("s1", speech("s2"))).toBeUndefined();
    expect(speechFor("s1", new Uint8Array([1, 2, 3]))).toBeUndefined();
  });
});
