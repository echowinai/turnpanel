import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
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
  return [...names].sort();
}

export function readSegmentLines(file: string): SegmentLine[] {
  if (!existsSync(file)) return [];
  const buf = readFileSync(file);
  const lines: SegmentLine[] = [];
  let start = 0;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    const end = nl === -1 ? buf.length : nl;
    lines.push({ text: buf.toString("utf8", start, end), offset: start, complete: nl !== -1 });
    start = end + 1;
  }
  return lines;
}

/** Reads one line by offset, so a query touches only the events it returns. */
export function readLineAt(file: string, offset: number): string {
  const fd = openSync(file, "r");
  try {
    const chunks: Buffer[] = [];
    let pos = offset;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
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
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
