import { describe, expect, it } from "vitest";
import {
  browserInput,
  browserLiveEvent,
  decodeLiveFrame,
  encodeLiveFrame,
  FRAME_VERSION,
  type LiveFrame,
  liveFrameSub,
} from "./browser-live.js";

const frame = (over: Partial<LiveFrame> = {}): LiveFrame => ({
  seq: 7,
  keyframe: true,
  codec: "h264",
  captureTime: 1_761_400_000_123.5,
  width: 390,
  height: 844,
  payload: Uint8Array.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 0, 1, 0x65, 1, 2, 3]),
  ...over,
});

describe("live frames", () => {
  it("round trips every field and the payload", () => {
    const bytes = encodeLiveFrame("s12", frame());
    expect(bytes[0]).toBe(FRAME_VERSION);
    const back = decodeLiveFrame(bytes);
    expect(back).toEqual({ ...frame(), sub: "s12" });
  });

  it("carries the keyframe flag and the codec separately", () => {
    for (const keyframe of [true, false]) {
      for (const codec of ["h264", "jpeg"] as const) {
        const back = decodeLiveFrame(encodeLiveFrame("a", frame({ keyframe, codec })));
        expect(back).toMatchObject({ keyframe, codec });
      }
    }
  });

  it("has the documented byte layout", () => {
    const bytes = encodeLiveFrame(
      "ab",
      frame({ seq: 0x01020304, width: 0x0506, height: 0x0708, payload: Uint8Array.from([9]) }),
    );
    expect(Array.from(bytes.subarray(0, 4))).toEqual([1, 1, 1, 0]);
    expect(Array.from(bytes.subarray(4, 8))).toEqual([1, 2, 3, 4]);
    expect(Array.from(bytes.subarray(16, 20))).toEqual([5, 6, 7, 8]);
    expect(bytes[20]).toBe(2);
    expect(new TextDecoder().decode(bytes.subarray(21, 23))).toBe("ab");
    expect(bytes[23]).toBe(9);
    expect(bytes).toHaveLength(24);
  });

  it("reads the subscription id alone, so a client can route before decoding", () => {
    expect(liveFrameSub(encodeLiveFrame("sub-42", frame()))).toBe("sub-42");
  });

  it("decodes a view into a larger buffer (a WebSocket message with an offset)", () => {
    const bytes = encodeLiveFrame("s1", frame());
    const padded = new Uint8Array(bytes.length + 5);
    padded.set(bytes, 3);
    expect(decodeLiveFrame(padded.subarray(3, 3 + bytes.length))?.seq).toBe(7);
  });

  it("ignores messages it does not understand instead of throwing", () => {
    const bytes = encodeLiveFrame("s1", frame());
    expect(decodeLiveFrame(new Uint8Array())).toBeNull();
    expect(decodeLiveFrame(bytes.subarray(0, 10))).toBeNull();
    const newer = Uint8Array.from(bytes);
    newer[0] = FRAME_VERSION + 1;
    expect(decodeLiveFrame(newer)).toBeNull();
    const otherKind = Uint8Array.from(bytes);
    otherKind[1] = 9;
    expect(decodeLiveFrame(otherKind)).toBeNull();
    const otherCodec = Uint8Array.from(bytes);
    otherCodec[2] = 7 << 1;
    expect(decodeLiveFrame(otherCodec)).toBeNull();
    const cutId = Uint8Array.from(bytes.subarray(0, 22));
    expect(liveFrameSub(cutId)).toBeNull();
  });

  it("refuses a subscription id that does not fit its length byte", () => {
    expect(() => encodeLiveFrame("x".repeat(256), frame())).toThrow(RangeError);
  });
});

describe("live view events and input", () => {
  it("validates a state event", () => {
    const ok = browserLiveEvent.safeParse({
      type: "state",
      status: "running",
      tabs: [
        {
          tabId: "t1",
          url: "https://example.org/",
          title: "Example",
          active: true,
          owner: "job_a",
          device: "mobile",
        },
      ],
      watching: "t1",
      video: "h264",
      controller: null,
      handoff: null,
      canControl: true,
    });
    expect(ok.success).toBe(true);
  });

  it("accepts opening and closing a tab, and rejects an empty one", () => {
    expect(browserInput.parse({ type: "new_tab" })).toEqual({ type: "new_tab" });
    expect(browserInput.parse({ type: "new_tab", url: "https://shop.example.org/" })).toMatchObject({
      url: "https://shop.example.org/",
    });
    expect(browserInput.parse({ type: "close_tab", tabId: "t3" })).toEqual({
      type: "close_tab",
      tabId: "t3",
    });
    expect(browserInput.safeParse({ type: "new_tab", url: "" }).success).toBe(false);
    expect(browserInput.safeParse({ type: "close_tab" }).success).toBe(false);
  });

  it("fills in the defaults of a mouse event and rejects nonsense", () => {
    const m = browserInput.parse({ type: "mouse", action: "down", x: 10, y: 20 });
    expect(m).toMatchObject({ button: "left", clickCount: 1, modifiers: 0 });
    expect(browserInput.safeParse({ type: "mouse", action: "teleport", x: 1, y: 1 }).success).toBe(false);
    expect(browserInput.safeParse({ type: "resize", width: 10, height: 10 }).success).toBe(false);
    expect(browserInput.safeParse({ type: "paste", text: "x".repeat(100_001) }).success).toBe(false);
  });

  it("takes an acknowledgement of the newest frame shown, and nothing else for it", () => {
    expect(browserInput.parse({ type: "ack", seq: 42 })).toEqual({ type: "ack", seq: 42 });
    expect(browserInput.safeParse({ type: "ack" }).success).toBe(false);
    expect(browserInput.safeParse({ type: "ack", seq: -1 }).success).toBe(false);
    expect(browserInput.safeParse({ type: "ack", seq: 1.5 }).success).toBe(false);
  });
});
