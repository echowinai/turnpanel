/**
 * The wire format between the server and tp-guest (guest-agent.md section 2).
 * Every frame is a 4-byte big-endian length N followed by N bytes: one type
 * byte, then the payload. The Go side is apps/guest-agent/internal/protocol.
 */

export const PROTOCOL_VERSION = 1;
/** Bound on N, so a confused peer cannot make us buffer without limit. */
export const MAX_FRAME = 1 << 20;
const TYPE_CONTROL = 0x01;
const TYPE_DATA = 0x02;
const DATA_HEADER = 12;
/** The most bytes one data frame can carry. */
export const MAX_DATA_PAYLOAD = MAX_FRAME - 1 - DATA_HEADER;

export interface GuestError {
  code: string;
  message: string;
}

export type ControlMessage =
  | { t: "auth"; token: string; protocol: number }
  | { t: "req"; id: number; method: string; params?: unknown }
  | { t: "res"; id: number; result?: unknown; error?: GuestError }
  | { t: "evt"; event: string; data: unknown }
  | { t: "ack"; stream: number; seq: number };

export type DecodedFrame =
  | { kind: "control"; message: ControlMessage }
  | { kind: "data"; stream: number; seq: number; bytes: Uint8Array };

export class GuestProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuestProtocolError";
  }
}

const KNOWN_TYPES = new Set(["auth", "req", "res", "evt", "ack"]);

function withLength(type: number, bodyLength: number): Buffer {
  const n = 1 + bodyLength;
  if (n > MAX_FRAME)
    throw new RangeError(`A frame of ${n} bytes is larger than the ${MAX_FRAME} byte limit.`);
  const out = Buffer.allocUnsafe(4 + n);
  out.writeUInt32BE(n, 0);
  out[4] = type;
  return out;
}

export function encodeControl(message: ControlMessage): Buffer {
  const json = Buffer.from(JSON.stringify(message), "utf8");
  const out = withLength(TYPE_CONTROL, json.length);
  json.copy(out, 5);
  return out;
}

/** One data frame. Callers keep `bytes` within MAX_DATA_PAYLOAD; larger data is split into several frames. */
export function encodeData(stream: number, seq: number, bytes: Uint8Array): Buffer {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError("seq must be a non-negative safe integer.");
  const out = withLength(TYPE_DATA, DATA_HEADER + bytes.length);
  out.writeUInt32BE(stream, 5);
  out.writeBigUInt64BE(BigInt(seq), 9);
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).copy(out, 17);
  return out;
}

/**
 * Incremental decoder: feed it whatever the socket delivers, in any split, and
 * get back the frames completed so far. Throws GuestProtocolError on a frame
 * that breaks the format; the connection must then be closed.
 */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private buffered = 0;
  /** Length of the frame being assembled, once its 4-byte prefix is known. */
  private needed: number | null = null;

  push(chunk: Uint8Array): DecodedFrame[] {
    const frames: DecodedFrame[] = [];
    this.chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    this.buffered += chunk.byteLength;
    for (;;) {
      if (this.needed === null) {
        if (this.buffered < 4) break;
        const n = this.take(4).readUInt32BE(0);
        if (n < 1 || n > MAX_FRAME) throw new GuestProtocolError(`Frame length ${n} is out of range.`);
        this.needed = n;
      }
      if (this.buffered < this.needed) break;
      const body = this.take(this.needed);
      this.needed = null;
      frames.push(decodeBody(body));
    }
    return frames;
  }

  /** Bytes buffered and not yet part of a complete frame (length prefixes already read do not count). */
  get pendingBytes(): number {
    return this.buffered;
  }

  private take(n: number): Buffer {
    const first = this.chunks[0];
    if (first && first.length >= n) {
      // The common case: no copying, just a view.
      const out = first.subarray(0, n);
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
      this.buffered -= n;
      return out;
    }
    const joined = Buffer.concat(this.chunks, this.buffered);
    this.chunks = joined.length > n ? [joined.subarray(n)] : [];
    this.buffered -= n;
    return joined.subarray(0, n);
  }
}

function decodeBody(body: Buffer): DecodedFrame {
  const type = body[0];
  if (type === TYPE_CONTROL) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8", 1));
    } catch {
      throw new GuestProtocolError("A control frame did not contain valid JSON.");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !KNOWN_TYPES.has((parsed as { t?: string }).t as string)
    ) {
      throw new GuestProtocolError("A control frame had an unknown message type.");
    }
    return { kind: "control", message: parsed as ControlMessage };
  }
  if (type === TYPE_DATA) {
    if (body.length < 1 + DATA_HEADER)
      throw new GuestProtocolError("A data frame was shorter than its header.");
    const seq = body.readBigUInt64BE(5);
    if (seq > BigInt(Number.MAX_SAFE_INTEGER)) throw new GuestProtocolError("A data frame seq is too large.");
    return { kind: "data", stream: body.readUInt32BE(1), seq: Number(seq), bytes: body.subarray(13) };
  }
  throw new GuestProtocolError(`Unknown frame type 0x${(type ?? 0).toString(16).padStart(2, "0")}.`);
}
