import { closeSync, openSync, readSync } from "node:fs";
import { auditEvent } from "@turnpanel/api/audit";
import { matchesEventHash } from "./hash.js";
import { readLineAt, SYNC_BYTES, tailBoundary } from "./segments.js";

export interface Recovery {
  size: number;
  end: number;
  appendDelimiter: boolean;
  first?: { seq: number; time: string };
  last?: { seq: number; time: string; hash: string };
}

// Recognize a prefix only if it can be completed by adding a suffix. Never
// accept a closed root followed by anything, even another partial record.
// JSON.parse checks the grammar, independent of engine-specific diagnostics.
function unfinishedObject(text: string, splitChar: boolean) {
  if (!text.startsWith("{")) return false;
  const stack: string[] = [];
  let quoted = false;
  let escaped = false;
  for (const ch of text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch || !stack.length) return false;
    }
  }
  if (splitChar && !quoted) return false;
  const close = stack.reverse().join("");
  const digits = text.match(/\\u([a-f0-9]{0,3})$/i)?.[1];
  const escapeEnd = escaped ? "n" : digits === undefined ? "" : "0".repeat(4 - digits.length);
  const complete = `${escapeEnd}"`;
  const suffixes = quoted
    ? [complete, `${complete}:null`]
    : ["", "null", '"key":null', "0", "rue", "ue", "e", "alse", "lse", "se", "ull", "ll", "l"];
  for (const suffix of suffixes) {
    try {
      JSON.parse(text + suffix + close);
      return true;
    } catch {
      /* Try the next possible token ending. */
    }
  }
  return false;
}

function fragment(file: string, start: number, size: number, nodeId: string) {
  let text: string;
  let splitChar = false;
  if (size - start <= SYNC_BYTES) {
    const bytes = Buffer.alloc(size - start);
    const fd = openSync(file, "r");
    try {
      if (readSync(fd, bytes, 0, bytes.length, start) !== bytes.length)
        throw new Error("Short audit fragment read");
    } finally {
      closeSync(fd);
    }
    // Fatal streaming decode tolerates an incomplete final code point only.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    text = decoder.decode(bytes, { stream: true });
    splitChar = Buffer.byteLength(text) !== bytes.length;
  } else text = readLineAt(file, start);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (size - start <= SYNC_BYTES && unfinishedObject(text, splitChar)) return;
    throw new Error("Ambiguous audit tail. Preserving the segment.");
  }
  const event = auditEvent.parse(parsed);
  if (splitChar || event.node !== nodeId || !matchesEventHash(parsed, event))
    throw new Error("Invalid unterminated audit event");
  return event;
}

// Inspect only the writer boundary. No worker may write to the log.
export function inspectTail(file: string, nodeId: string, budget = Infinity): Recovery {
  const { size, end, offset } = tailBoundary(file, budget);
  const complete = end < size ? fragment(file, end, size, nodeId) : undefined;
  const first = end ? auditEvent.parse(JSON.parse(readLineAt(file, 0, budget))) : complete;
  const last = complete ?? (offset ? auditEvent.parse(JSON.parse(readLineAt(file, offset, budget))) : first);
  if (!first || !last) return { size, end, appendDelimiter: false };
  return {
    size,
    end: complete ? size + 1 : end,
    appendDelimiter: !!complete,
    first: { seq: first.seq, time: first.time },
    last: { seq: last.seq, time: last.time, hash: last.hash },
  };
}
