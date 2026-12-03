import type { KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { auditEvent } from "@turnpanel/api";
import { eventHash } from "./hash.js";
import { type Seal, sealSignatureValid } from "./seal.js";
import { listSegments, readSegmentLines, sealFile, segmentFile } from "./segments.js";

export interface VerifyBreak {
  node: string;
  seq: number;
  problem: string;
}

export interface VerifyResult {
  ok: boolean;
  /** Events checked before the first break (or all of them). */
  events: number;
  seals: number;
  firstBreak: VerifyBreak | null;
}

export interface VerifyOptions {
  dir: string;
  nodeId: string;
  joinRecordHash: string;
  publicKey: KeyObject;
}

/**
 * Reads every segment from disk (not from memory or the index) so that what is checked is what a
 * reader of the files would see. Stops at the first break because everything after it is unproven.
 */
export function verifyLog(opts: VerifyOptions): VerifyResult {
  let events = 0;
  let seals = 0;
  let expectedSeq = 1;
  let prevHash = opts.joinRecordHash;

  const broken = (seq: number, problem: string): VerifyResult => ({
    ok: false,
    events,
    seals,
    firstBreak: { node: opts.nodeId, seq, problem },
  });

  for (const name of listSegments(opts.dir)) {
    const file = segmentFile(opts.dir, name);
    const sealPath = sealFile(opts.dir, name);
    const seal = existsSync(sealPath) ? readSeal(sealPath) : undefined;
    if (seal === null) return broken(expectedSeq, `Seal ${name} cannot be read.`);
    if (!existsSync(file)) {
      return broken(
        seal?.firstSeq ?? expectedSeq,
        `Segment ${name} is missing but its seal is still present.`,
      );
    }

    let firstSeq = 0;
    let count = 0;
    let lastHash = prevHash;
    for (const line of readSegmentLines(file)) {
      if (!line.complete) return broken(expectedSeq, `Segment ${name} ends in a partly written line.`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.text);
      } catch {
        return broken(expectedSeq, `A line in segment ${name} is not valid JSON.`);
      }
      const checked = auditEvent.safeParse(parsed);
      if (!checked.success)
        return broken(expectedSeq, `A line in segment ${name} is not a valid audit event.`);
      const ev = checked.data;
      if (ev.seq !== expectedSeq) {
        return broken(
          expectedSeq,
          `Expected event ${expectedSeq} but found ${ev.seq}; an event was removed, inserted or reordered.`,
        );
      }
      if (ev.node !== opts.nodeId)
        return broken(ev.seq, `The event belongs to node ${ev.node}, not this node.`);
      if (eventHash(ev) !== ev.hash) return broken(ev.seq, "The event's hash does not match its contents.");
      if (ev.prevHash !== prevHash) return broken(ev.seq, "The event does not chain to the one before it.");
      if (count === 0) firstSeq = ev.seq;
      count++;
      events++;
      expectedSeq++;
      prevHash = ev.hash;
      lastHash = ev.hash;
    }

    if (seal) {
      if (!sealSignatureValid(seal, opts.publicKey)) {
        return broken(seal.lastSeq, `The signature on seal ${name} is not valid.`);
      }
      if (
        seal.count !== count ||
        seal.firstSeq !== firstSeq ||
        seal.lastSeq !== firstSeq + count - 1 ||
        seal.lastHash !== lastHash
      ) {
        return broken(seal.lastSeq, `Seal ${name} does not match the events in its segment.`);
      }
      seals++;
    }
  }
  return { ok: true, events, seals, firstBreak: null };
}

/** Returns null when the seal file cannot be parsed into a seal. */
export function readSeal(path: string): Seal | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const s = raw as Record<string, unknown>;
    const ok =
      typeof s.segment === "string" &&
      typeof s.firstSeq === "number" &&
      typeof s.lastSeq === "number" &&
      typeof s.lastHash === "string" &&
      typeof s.count === "number" &&
      typeof s.from === "string" &&
      typeof s.to === "string" &&
      typeof s.clockOffsetMs === "number" &&
      typeof s.signature === "string";
    return ok ? (raw as Seal) : null;
  } catch {
    return null;
  }
}
