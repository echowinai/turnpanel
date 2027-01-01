import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";

export interface SegmentLine {
  text: string;
  /** Byte offset of the line's first byte in the segment file. */
  offset: number;
  /** False for a final line with no newline, which means a write was cut short. */
  complete: boolean;
}

export function segmentFile(dir: string, name: string): string {
  return join(dir, `${name}.jsonl`);
}

export function sealFile(dir: string, name: string): string {
  return join(dir, `${name}.seal.json`);
}

export function segmentName(n: number): string {
  return String(n).padStart(6, "0");
}

/** Segment names that have a data file or a seal, in order. A seal without data is a missing segment. */
export function listSegments(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const names = new Set<string>();
  for (const f of readdirSync(dir)) {
    const m = /^(\d{6,})\.(jsonl|seal\.json)$/.exec(f);
    if (m?.[1]) names.add(m[1]);
  }
  return [...names].sort((a, b) => Number(a) - Number(b));
}

// The writer serializes one whole JSON string. Bound memory by one event plus a block.
const BLOCK = 64 * 1024;
export function* readSegmentLines(file: string, end: number, start = 0): Generator<SegmentLine> {
  const fd = openSync(file, "r");
  try {
    const block = Buffer.allocUnsafe(BLOCK);
    let offset = start;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let partial = "";
    while (start < end) {
      const n = readSync(fd, block, 0, Math.min(BLOCK, end - start), start);
      if (!n) throw new Error("Audit segment shortened during scan");
      const bytes = block.subarray(0, n);
      let pos = 0;
      while (pos < n) {
        const nl = bytes.indexOf(10, pos);

        if (nl < 0) {
          partial += decoder.decode(bytes.subarray(pos), { stream: true });
          break;
        }
        const text = partial + decoder.decode(bytes.subarray(pos, nl));
        yield { text, offset, complete: true };
        partial = "";
        pos = nl + 1;
        offset = start + pos;
      }
      start += n;
    }
    if (offset < end) yield { text: partial + decoder.decode(), offset, complete: false };
  } finally {
    closeSync(fd);
  }
}

// A synchronous read budget, independent of the event size supported by the writer.
export const SYNC_BYTES = 256 * 1024;
export class NeedsWorker extends Error {}
// Locate the final whole record and any crash fragment without reading the intervening history.
export function tailBoundary(file: string, budget = Infinity) {
  const fd = openSync(file, "r");
  try {
    let pos = fstatSync(fd).size;
    const size = pos;
    let end = 0;
    const buf = Buffer.allocUnsafe(BLOCK);
    let mayBeComplete = false;
    while (pos > 0) {
      if (size - pos >= budget) {
        if (!end && !mayBeComplete) throw new Error("Ambiguous audit tail. Preserving the segment.");
        throw new NeedsWorker();
      }
      const n = Math.min(pos, BLOCK);
      pos -= n;
      if (readSync(fd, buf, 0, n, pos) !== n) throw new Error("Short audit tail read");
      // Canonical events end in a closing brace before the newline. An
      // oversized fragment without either delimiter is unsafe to repair.
      if (pos + n === size) mayBeComplete = buf[n - 1] === 0x7d;
      for (let i = n - 1; i >= 0; i--) {
        if (buf[i] === 10) {
          if (end) return { size, end, offset: pos + i + 1 };
          end = pos + i + 1;
        }
      }
    }
    return { size, end, offset: 0 };
  } finally {
    closeSync(fd);
  }
}

/** Reads one line by offset, so a query touches only the events it returns. */
export function readLineAt(file: string, offset: number, budget = Infinity): string {
  const fd = openSync(file, "r");
  try {
    const chunks: Buffer[] = [];
    let pos = offset;
    for (;;) {
      if (pos - offset >= budget) throw new NeedsWorker();
      const chunk = Buffer.alloc(BLOCK);
      const n = readSync(fd, chunk, 0, chunk.length, pos);
      if (n === 0) break;
      const nl = chunk.subarray(0, n).indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(chunk.subarray(0, nl));
        break;
      }
      chunks.push(chunk.subarray(0, n));
      pos += n;
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } finally {
    closeSync(fd);
  }
}
