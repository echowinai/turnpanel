import type { LiveFrame } from "@turnpanel/api/browser-live";
import { describe, expect, it } from "vitest";
import {
  canvasSizeFor,
  codecFromSps,
  type DecodedPicture,
  type DecoderLike,
  LiveDecoder,
  parseAccessUnit,
} from "./frames";

const AUD = [0, 0, 0, 1, 0x09, 0xf0];
const SPS = [0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x87];
const PPS = [0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80];
const IDR = [0, 0, 1, 0x65, 0x88, 0x84];
const P = [0, 0, 0, 1, 0x41, 0x9a, 0x02];

const bytes = (...parts: number[][]) => Uint8Array.from(parts.flat());

describe("parseAccessUnit", () => {
  it("finds the NAL unit types, the keyframe and the SPS", () => {
    const unit = parseAccessUnit(bytes(AUD, SPS, PPS, IDR));
    expect(unit.nalTypes).toEqual([9, 7, 8, 5]);
    expect(unit.keyframe).toBe(true);
    expect(Array.from(unit.sps ?? [])).toEqual([0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x87]);
  });

  it("calls a frame with only a slice a delta frame", () => {
    const unit = parseAccessUnit(bytes(AUD, P));
    expect(unit.keyframe).toBe(false);
    expect(unit.sps).toBeNull();
  });

  it("copes with three and four byte start codes and an empty payload", () => {
    expect(parseAccessUnit(bytes([0, 0, 1, 0x65, 1])).nalTypes).toEqual([5]);
    expect(parseAccessUnit(new Uint8Array()).nalTypes).toEqual([]);
  });
});

describe("codecFromSps", () => {
  it("builds the avc1 string from profile, constraints and level", () => {
    expect(codecFromSps(Uint8Array.from([0x67, 0x42, 0xc0, 0x1f]))).toBe("avc1.42c01f");
    expect(codecFromSps(Uint8Array.from([0x67, 0x64, 0x00, 0x28]))).toBe("avc1.640028");
    expect(codecFromSps(Uint8Array.from([0x67]))).toBeNull();
  });
});

class FakeDecoder implements DecoderLike {
  state: DecoderLike["state"] = "unconfigured";
  decodeQueueSize = 0;
  configured: string[] = [];
  decoded: { type: string; timestamp: number }[] = [];
  resets = 0;
  constructor(
    readonly output: (p: DecodedPicture) => void,
    readonly error: (e: unknown) => void,
  ) {}
  configure(c: { codec: string }) {
    this.state = "configured";
    this.configured.push(c.codec);
  }
  /** A real decoder works on another thread: what it was given waits in its queue until then. */
  holds = false;
  decode(chunk: unknown) {
    if (this.holds) this.decodeQueueSize++;
    this.decoded.push(chunk as { type: string; timestamp: number });
  }
  reset() {
    // A real decoder needs configuring again after a reset.
    this.resets++;
    this.state = "unconfigured";
  }
  close() {
    this.state = "closed";
  }
}

function setup() {
  const decoders: FakeDecoder[] = [];
  let keyRequests = 0;
  let clock = 0;
  const pictures: { width: number; height: number }[] = [];
  const seqs: number[] = [];
  const ld = new LiveDecoder({
    now: () => clock,
    create: (output, error) => {
      const d = new FakeDecoder(output, error);
      decoders.push(d);
      return d;
    },
    chunk: (init) => init,
    onPicture: (_p, size, seq) => {
      pictures.push({ ...size });
      seqs.push(seq);
    },
    needKeyframe: () => keyRequests++,
  });
  const frame = (seq: number, keyframe: boolean, payload: Uint8Array): LiveFrame => ({
    seq,
    keyframe,
    codec: "h264",
    captureTime: 1000 + seq,
    width: 390,
    height: 844,
    payload,
  });
  return {
    ld,
    decoders,
    keys: () => keyRequests,
    frame,
    advance: (ms: number) => (clock += ms),
    pictures,
    seqs,
  };
}

describe("LiveDecoder", () => {
  it("starts afresh at a keyframe of a new size and drops frames of the old one that arrive after it", () => {
    const { ld, decoders, keys, frame, pictures } = setup();
    const desktop = (f: LiveFrame): LiveFrame => ({ ...f, width: 1280, height: 800 });
    ld.push(frame(1, true, bytes(AUD, SPS, PPS, IDR)));
    ld.push(frame(2, false, bytes(AUD, P)));
    const decoder = decoders[0] as FakeDecoder;
    decoder.output({ displayWidth: 390, displayHeight: 844, close: () => undefined });
    // The switch to desktop: the encoder starts again at the new size, with the same profile and level.
    ld.push(desktop(frame(3, true, bytes(AUD, SPS, PPS, IDR))));
    expect(decoder.resets).toBe(1);
    expect(decoder.configured).toEqual(["avc1.42c01f", "avc1.42c01f"]);
    decoder.output({ displayWidth: 1280, displayHeight: 800, close: () => undefined });
    ld.push(desktop(frame(4, false, bytes(AUD, P))));
    expect(decoder.decoded.map((c) => c.type)).toEqual(["key", "delta", "key", "delta"]);
    // A delta of the old size can't follow the new keyframe: it waits for the next one.
    const before = keys();
    ld.push(frame(5, false, bytes(AUD, P)));
    expect(decoder.decoded).toHaveLength(4);
    expect(keys()).toBe(before + 1);
    // Each picture comes with the size its frames carry, for the canvas.
    expect(pictures).toEqual([
      { width: 390, height: 844 },
      { width: 1280, height: 800 },
    ]);
  });

  it("says which frame each picture came from, in the order the decoder gives them back", () => {
    const { ld, decoders, frame, seqs } = setup();
    ld.push(frame(7, true, bytes(AUD, SPS, PPS, IDR)));
    ld.push(frame(8, false, bytes(AUD, P)));
    ld.push(frame(9, false, bytes(AUD, P)));
    const decoder = decoders[0] as FakeDecoder;
    for (let i = 0; i < 3; i++)
      decoder.output({ displayWidth: 390, displayHeight: 844, close: () => undefined });
    expect(seqs).toEqual([7, 8, 9]);
  });

  it("does not credit a picture to a frame the decoder was reset out of", () => {
    const { ld, decoders, frame, seqs } = setup();
    ld.push(frame(1, true, bytes(AUD, SPS, PPS, IDR)));
    ld.push(frame(2, false, bytes(AUD, P)));
    // Frame 3 never arrives: the decoder is reset and its two queued frames are discarded.
    ld.push(frame(4, false, bytes(AUD, P)));
    ld.push(frame(5, true, bytes(AUD, SPS, PPS, IDR)));
    (decoders[0] as FakeDecoder).output({ displayWidth: 390, displayHeight: 844, close: () => undefined });
    expect(seqs).toEqual([5]);
  });

  it("waits for a keyframe, asking for one, then configures from its SPS and decodes", () => {
    const { ld, decoders, keys, frame } = setup();
    ld.push(frame(1, false, bytes(AUD, P)));
    expect(decoders).toHaveLength(0);
    expect(keys()).toBe(1);
    ld.push(frame(2, true, bytes(AUD, SPS, PPS, IDR)));
    expect(decoders[0]?.configured).toEqual(["avc1.42c01f"]);
    expect(decoders[0]?.decoded[0]).toMatchObject({ type: "key", timestamp: 1_002_000 });
    ld.push(frame(3, false, bytes(AUD, P)));
    expect(decoders[0]?.decoded.map((c) => c.type)).toEqual(["key", "delta"]);
  });

  it("stops decoding across a gap and resumes at the next keyframe", () => {
    const { ld, decoders, keys, frame } = setup();
    ld.push(frame(1, true, bytes(AUD, SPS, PPS, IDR)));
    ld.push(frame(2, false, bytes(AUD, P)));
    ld.push(frame(4, false, bytes(AUD, P)));
    ld.push(frame(5, false, bytes(AUD, P)));
    expect(decoders[0]?.decoded).toHaveLength(2);
    expect(keys()).toBeGreaterThanOrEqual(1);
    ld.push(frame(6, true, bytes(AUD, SPS, PPS, IDR)));
    ld.push(frame(7, false, bytes(AUD, P)));
    expect(decoders[0]?.decoded.map((c) => c.type)).toEqual(["key", "delta", "key", "delta"]);
    expect(decoders[0]?.configured).toHaveLength(2);
  });

  it("configures again when the picture's profile or level changes", () => {
    const { ld, decoders, frame } = setup();
    ld.push(frame(1, true, bytes(AUD, SPS, PPS, IDR)));
    const sps2 = [0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x28, 0xda];
    ld.push(frame(2, true, bytes(AUD, sps2, PPS, IDR)));
    expect(decoders).toHaveLength(1);
    expect(decoders[0]?.configured).toEqual(["avc1.42c01f", "avc1.42c028"]);
  });

  it("does not decode while the decoder is far behind, and asks for a keyframe", () => {
    const { ld, decoders, keys, frame } = setup();
    ld.push(frame(1, true, bytes(AUD, SPS, PPS, IDR)));
    (decoders[0] as FakeDecoder).decodeQueueSize = 20;
    const before = keys();
    ld.push(frame(2, false, bytes(AUD, P)));
    expect(decoders[0]?.decoded).toHaveLength(1);
    expect(keys()).toBe(before + 1);
  });

  it("decodes the whole catch-up a new viewer is sent at once, without losing the keyframe to a reset", () => {
    const { ld, decoders, keys, frame } = setup();
    // The newest keyframe and four seconds of the frames since, captured 33 ms apart, all arriving now.
    const at = (seq: number, keyframe: boolean, payload: Uint8Array) => ({
      ...frame(seq, keyframe, payload),
      captureTime: 50_000 + seq * 33,
    });
    ld.push(at(1, true, bytes(AUD, SPS, PPS, IDR)));
    const decoder = decoders[0] as FakeDecoder;
    decoder.holds = true;
    for (let seq = 2; seq <= 120; seq++) ld.push(at(seq, false, bytes(AUD, P)));
    expect(decoder.decoded).toHaveLength(120);
    expect(decoder.resets).toBe(0);
    expect(keys()).toBe(0);
  });

  it("still gives up on live video the decoder can't keep up with", () => {
    const { ld, decoders, keys, frame, advance } = setup();
    const at = (seq: number) => ({
      ...frame(seq, seq === 1, bytes(AUD, ...(seq === 1 ? [SPS, PPS, IDR] : [P]))),
      captureTime: 50_000 + seq * 33,
    });
    ld.push(at(1));
    const decoder = decoders[0] as FakeDecoder;
    decoder.holds = true;
    // Frames arriving as fast as they were captured, while the queue only grows.
    for (let seq = 2; seq <= 12; seq++) {
      advance(33);
      ld.push(at(seq));
    }
    expect(decoder.resets).toBe(1);
    expect(keys()).toBeGreaterThan(0);
  });

  it("opens a fresh decoder after an error, at the next keyframe", () => {
    const { ld, decoders, keys, frame } = setup();
    ld.push(frame(1, true, bytes(AUD, SPS, PPS, IDR)));
    (decoders[0] as FakeDecoder).error(new Error("broken stream"));
    expect(keys()).toBe(1);
    ld.push(frame(2, false, bytes(AUD, P)));
    expect(decoders).toHaveLength(1);
    ld.push(frame(3, true, bytes(AUD, SPS, PPS, IDR)));
    expect(decoders).toHaveLength(2);
    expect(decoders[1]?.decoded[0]?.type).toBe("key");
  });

  it("ignores JPEG frames and anything after close", () => {
    const { ld, decoders, frame } = setup();
    ld.push({ ...frame(1, true, bytes(AUD, SPS, PPS, IDR)), codec: "jpeg" });
    expect(decoders).toHaveLength(0);
    ld.close();
    ld.push(frame(2, true, bytes(AUD, SPS, PPS, IDR)));
    expect(decoders).toHaveLength(0);
  });

  it("asks again for a keyframe when a keyframe has no SPS", () => {
    const { ld, keys, frame } = setup();
    ld.push(frame(1, true, bytes(AUD, IDR)));
    expect(keys()).toBe(1);
  });
});

describe("canvasSizeFor", () => {
  it("sizes the canvas in the page's pixels, as the frame says, whatever size the image came in", () => {
    expect(canvasSizeFor({ width: 1280, height: 800 }, { width: 370, height: 800 })).toEqual({
      width: 1280,
      height: 800,
    });
    expect(canvasSizeFor({ width: 0, height: 0 }, { width: 640, height: 400 })).toEqual({
      width: 640,
      height: 400,
    });
  });
});
