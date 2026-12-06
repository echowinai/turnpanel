import { connect } from "node:http2";
import type { harnessTools } from "@turnpanel/api";

type Window = harnessTools.HarnessUsageWindow;

/** What reading a person's Antigravity limits came to. */
export type AntigravityUsageReading =
  | { kind: "windows"; windows: Window[] }
  /** The kept access token has run out; agy renews it while one of the person's jobs runs. */
  | { kind: "expired" }
  | { kind: "unavailable"; reason: string };

/** A protobuf field as read off the wire: varints and fixed numbers as numbers, length-delimited fields as bytes. */
type Field = { field: number; value: number } | { field: number; bytes: Uint8Array };

function varint(bytes: Uint8Array, at: number): [number, number] {
  let value = 0;
  let scale = 1;
  for (let i = at; i < bytes.length && i < at + 10; i++) {
    const byte = bytes[i] as number;
    value += (byte & 0x7f) * scale;
    scale *= 128;
    if (byte < 0x80) return [value, i + 1];
  }
  throw new Error("bad varint");
}

/** The top-level fields of one protobuf message. Throws on anything malformed. */
export function protoFields(bytes: Uint8Array): Field[] {
  const out: Field[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.length) {
    const [key, next] = varint(bytes, at);
    at = next;
    const field = Math.floor(key / 8);
    switch (key % 8) {
      case 0: {
        const [value, end] = varint(bytes, at);
        out.push({ field, value });
        at = end;
        break;
      }
      case 1:
        if (at + 8 > bytes.length) throw new Error("truncated");
        out.push({ field, value: view.getFloat64(at, true) });
        at += 8;
        break;
      case 2: {
        const [length, start] = varint(bytes, at);
        if (start + length > bytes.length) throw new Error("truncated");
        out.push({ field, bytes: bytes.subarray(start, start + length) });
        at = start + length;
        break;
      }
      case 5:
        if (at + 4 > bytes.length) throw new Error("truncated");
        out.push({ field, value: view.getFloat32(at, true) });
        at += 4;
        break;
      default:
        throw new Error("unknown wire type");
    }
  }
  return out;
}

const text = (fields: Field[], n: number): string | undefined => {
  const f = fields.find((x) => x.field === n && "bytes" in x);
  return f && "bytes" in f ? new TextDecoder().decode(f.bytes) : undefined;
};
const number = (fields: Field[], n: number): number | undefined => {
  const f = fields.find((x) => x.field === n && "value" in x);
  return f && "value" in f ? f.value : undefined;
};
const messages = (fields: Field[], n: number): Field[][] =>
  fields.flatMap((x) => (x.field === n && "bytes" in x ? [protoFields(x.bytes)] : []));

/** "Gemini Models" → "Gemini", "Claude and GPT models" → "Claude & GPT". */
function groupLabel(name: string): string {
  return name
    .replace(/\s+models?$/i, "")
    .replace(/\s+and\s+/i, " & ")
    .trim();
}

function windowLabel(window: string | undefined, fallback: string | undefined): string {
  switch (window?.toLowerCase()) {
    case "5h":
      return "5 hours";
    case "weekly":
      return "Weekly";
    case "daily":
      return "Daily";
    default:
      return fallback?.replace(/\s+remaining$/i, "") ?? window ?? "Limit";
  }
}

/**
 * The windows in Google's `FetchQuotaStatus` answer (checked against agy 1.5.18, 2026-12-06): field 2 is the quota
 * summary, whose groups (2: name 1, buckets 3) each hold a 5-hour and a weekly bucket (id 1, display name 2, window 4,
 * remaining fraction 5, reset time 7 as a Timestamp). Each bucket is one window, named by its group ("Gemini · 5 hours").
 * A bucket with neither a fraction nor a reset is left out; nothing here is ever guessed as zero.
 */
export function antigravityQuotaWindows(message: Uint8Array): Window[] {
  const out: Window[] = [];
  for (const summary of messages(protoFields(message), 2)) {
    for (const group of messages(summary, 2)) {
      const name = groupLabel(text(group, 1) ?? "");
      for (const bucket of messages(group, 3)) {
        const remaining = number(bucket, 5);
        const seconds = messages(bucket, 7)
          .map((t) => number(t, 1))
          .find((v) => v !== undefined);
        const usedPercent =
          remaining !== undefined && Number.isFinite(remaining) && remaining >= 0 && remaining <= 1
            ? Math.round((1 - remaining) * 1000) / 10
            : null;
        const resetsAt = seconds !== undefined && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
        if (usedPercent === null && resetsAt === null) continue;
        const label = windowLabel(text(bucket, 4), text(bucket, 2));
        out.push({
          id: text(bucket, 1) ?? `${name}:${label}`,
          label: name ? `${name} · ${label}` : label,
          usedPercent,
          resetsAt,
        });
      }
    }
  }
  return out;
}

/** The access token in agy's kept sign-in file, and whether it has run out (a minute early, to allow for the call). */
export function antigravityAccessToken(
  file: string,
  now: number,
): { token: string; expired: boolean } | undefined {
  try {
    const parsed = JSON.parse(file) as { token?: { access_token?: unknown; expiry?: unknown } };
    const token = parsed.token?.access_token;
    if (typeof token !== "string" || !token) return undefined;
    const expiry = typeof parsed.token?.expiry === "string" ? Date.parse(parsed.token.expiry) : NaN;
    return { token, expired: Number.isFinite(expiry) && expiry - 60_000 <= now };
  } catch {
    return undefined;
  }
}

/** One unary gRPC call over HTTP/2: an empty request, the answer's message and its grpc-status. */
export type GrpcCall = (
  url: string,
  token: string,
  timeoutMs: number,
) => Promise<{ status: number | null; message: Uint8Array }>;

const grpcCall: GrpcCall = (url, token, timeoutMs) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const session = connect(target.origin);
    const chunks: Buffer[] = [];
    let status: number | null = null;
    const timer = setTimeout(() => {
      session.destroy();
      reject(new Error("Google's quota service didn't answer in time"));
    }, timeoutMs);
    const fail = (err: Error) => {
      clearTimeout(timer);
      session.destroy();
      reject(err);
    };
    session.on("error", fail);
    const req = session.request({
      ":method": "POST",
      ":path": target.pathname,
      "content-type": "application/grpc",
      te: "trailers",
      authorization: `Bearer ${token}`,
    });
    const statusOf = (headers: Record<string, unknown>) => {
      const value = headers["grpc-status"];
      if (value !== undefined) status = Number(value);
    };
    req.on("response", (headers) => {
      const http = Number(headers[":status"]);
      if (http !== 200) {
        // Not gRPC: a 401 for a refused token, an HTML error page otherwise. The body is never read.
        status = http === 401 ? 16 : -http;
      }
      statusOf(headers);
    });
    req.on("trailers", statusOf);
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", fail);
    req.on("end", () => {
      clearTimeout(timer);
      session.close();
      const body = Buffer.concat(chunks);
      // One length-prefixed message: a compression flag byte, then its length.
      const length = body.length >= 5 ? body.readUInt32BE(1) : 0;
      resolve({ status, message: body.subarray(5, 5 + length) });
    });
    // An empty request message: flag 0, length 0.
    req.end(Buffer.alloc(5));
  });

/**
 * Reads a person's Antigravity limits from Google's quota service with the sign-in TurnPanel keeps for them
 * (harnesses.md section 9). The token is sent only to that service and never returned or logged; error bodies are
 * never read. agy renews the token while it runs, so a token that has run out reads as `expired` without a call.
 */
export async function readAntigravityUsage(o: {
  url: string;
  file: string | undefined;
  now: number;
  timeoutMs: number;
  call?: GrpcCall;
}): Promise<AntigravityUsageReading> {
  const kept = o.file ? antigravityAccessToken(o.file, o.now) : undefined;
  if (!kept) return { kind: "unavailable", reason: "no Antigravity sign-in is kept" };
  if (kept.expired) return { kind: "expired" };
  const { status, message } = await (o.call ?? grpcCall)(o.url, kept.token, o.timeoutMs);
  // 16: UNAUTHENTICATED, the token was refused before its expiry.
  if (status === 16) return { kind: "expired" };
  if (status !== 0) return { kind: "unavailable", reason: `Google's quota service answered ${status}` };
  const windows = antigravityQuotaWindows(message);
  return windows.length
    ? { kind: "windows", windows }
    : { kind: "unavailable", reason: "Google's quota service reported no limits" };
}
