import { describe, expect, it } from "vitest";
import {
  encodeControl,
  encodeData,
  FrameDecoder,
  GuestProtocolError,
  MAX_DATA_PAYLOAD,
  MAX_FRAME,
} from "./guest-protocol.js";

describe("guest frame codec", () => {
  it("round-trips a control frame with the documented layout", () => {
    const wire = encodeControl({ t: "ack", stream: 3, seq: 9 });
    expect(wire.readUInt32BE(0)).toBe(wire.length - 4);
    expect(wire[4]).toBe(0x01);
    const frames = new FrameDecoder().push(wire);
    expect(frames).toEqual([{ kind: "control", message: { t: "ack", stream: 3, seq: 9 } }]);
  });

  it("round-trips a data frame: stream u32, seq u64, then the bytes", () => {
    const wire = encodeData(7, 2 ** 40 + 5, Buffer.from("hello"));
    expect(wire[4]).toBe(0x02);
    expect(wire.readUInt32BE(5)).toBe(7);
    expect(wire.readBigUInt64BE(9)).toBe(BigInt(2 ** 40 + 5));
    const [frame] = new FrameDecoder().push(wire);
    expect(frame).toMatchObject({ kind: "data", stream: 7, seq: 2 ** 40 + 5 });
    expect(frame?.kind === "data" && Buffer.from(frame.bytes).toString()).toBe("hello");
  });

  it("reassembles frames from arbitrary splits, including one byte at a time", () => {
    const wire = Buffer.concat([
      encodeControl({ t: "evt", event: "x", data: { a: 1 } }),
      encodeData(1, 1, Buffer.from("abc")),
      encodeControl({ t: "res", id: 4, result: "ok" }),
    ]);
    const decoder = new FrameDecoder();
    const out = [];
    for (const byte of wire) out.push(...decoder.push(Uint8Array.of(byte)));
    expect(out.map((f) => f.kind)).toEqual(["control", "data", "control"]);
    expect(decoder.pendingBytes).toBe(0);
  });

  it("returns several frames from one chunk and keeps a trailing partial frame", () => {
    const a = encodeControl({ t: "ack", stream: 1, seq: 1 });
    const b = encodeControl({ t: "ack", stream: 1, seq: 2 });
    const decoder = new FrameDecoder();
    const first = decoder.push(Buffer.concat([a, b.subarray(0, 6)]));
    expect(first).toHaveLength(1);
    expect(decoder.pendingBytes).toBe(2); // 6 bytes seen, 4 of them the length prefix
    expect(decoder.push(b.subarray(6))).toHaveLength(1);
  });

  it("accepts the largest frame and refuses one byte more, on both sides", () => {
    const biggest = encodeData(1, 1, new Uint8Array(MAX_DATA_PAYLOAD));
    expect(biggest.length - 4).toBe(MAX_FRAME);
    expect(new FrameDecoder().push(biggest)).toHaveLength(1);
    expect(() => encodeData(1, 1, new Uint8Array(MAX_DATA_PAYLOAD + 1))).toThrow(RangeError);

    const header = Buffer.alloc(4);
    header.writeUInt32BE(MAX_FRAME + 1);
    expect(() => new FrameDecoder().push(header)).toThrow(GuestProtocolError);
  });

  it("rejects a zero length, an unknown type, bad JSON and a short data header", () => {
    expect(() => new FrameDecoder().push(Uint8Array.of(0, 0, 0, 0))).toThrow(GuestProtocolError);
    expect(() => new FrameDecoder().push(Uint8Array.of(0, 0, 0, 1, 0x09))).toThrow(/Unknown frame type/);
    const bad = Buffer.concat([Buffer.from([0, 0, 0, 4, 1]), Buffer.from("{no")]);
    expect(() => new FrameDecoder().push(bad)).toThrow(/valid JSON/);
    expect(() => new FrameDecoder().push(Uint8Array.of(0, 0, 0, 3, 2, 0, 0))).toThrow(/shorter/);
    const unknown = encodeControl({ t: "ack", stream: 1, seq: 1 });
    const mutated = Buffer.from(unknown.toString("latin1").replace('"ack"', '"zzz"'), "latin1");
    expect(() => new FrameDecoder().push(mutated)).toThrow(/unknown message type/);
  });

  it("rejects seq values that do not fit a JavaScript number safely", () => {
    const wire = encodeData(1, 1, Buffer.from("x"));
    wire.writeBigUInt64BE(2n ** 60n, 9);
    expect(() => new FrameDecoder().push(wire)).toThrow(/too large/);
  });

  it("does not allocate for a declared length it will refuse", () => {
    const decoder = new FrameDecoder();
    const header = Buffer.alloc(4);
    header.writeUInt32BE(0xffffffff);
    expect(() => decoder.push(header)).toThrow(GuestProtocolError);
  });
});
