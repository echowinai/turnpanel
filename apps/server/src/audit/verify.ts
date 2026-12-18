import { createHash, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { auditEvent } from "@turnpanel/api/audit";
import { canonicalize } from "./canonical-json.js";
import { matchesEventHash } from "./hash.js";
import { type Seal, sealSignatureValid } from "./seal.js";
import { readSegmentLines, sealFile, segmentFile } from "./segments.js";

import type { Segment } from "./snapshot.js";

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

export interface Checkpoint {
  events: number;
  prefixDigest?: string;
  hash: string;
  seals: number;
  open?: { name: string; offset: number; lastOffset: number; firstSeq: number; from: string; to: string };
}
export interface VerifyOptions {
  anchors: Seal[];
  files: Segment[];
  head: { seq: number; hash: string; open: string | undefined };
  resume?: Checkpoint;

  dir: string;
  nodeId: string;
  joinRecordHash: string;
  publicKey: KeyObject;
}

/**
 * Read the flushed snapshot from disk, starting at the join record or a trusted boundary.
 * Stop at the first break because everything after it is unproven.
 */
export function verifyLog(
  opts: VerifyOptions,
  progress: (events: number) => void,
  small = false,
): VerifyResult & { checkpoint?: Checkpoint; restarted?: true } {
  // Rapid same-size edits can share a timestamp with the original write.
  // For small snapshots hash the exact checked prefix again, including seals,
  // before using its checkpoint. Large scans retain their independent schedule.
  const digest = small ? createHash("sha256") : undefined;
  if (digest && opts.resume) {
    const prior = opts.resume;
    for (const part of opts.files.slice(0, prior.seals + (prior.open ? 1 : 0))) {
      const open = prior.open?.name === part.name;
      const end = open && prior.open ? prior.open.offset : part.size;
      for (const line of readSegmentLines(segmentFile(opts.dir, part.name), end)) {
        digest.update(line.text);
        if (line.complete) digest.update("\n");
      }
      if (!open) digest.update(canonicalize(readSeal(sealFile(opts.dir, part.name))));
    }
    if (digest.copy().digest("hex") !== prior.prefixDigest) {
      const { resume: _, ...full } = opts;
      return { ...verifyLog(full, progress, true), restarted: true };
    }
  }
  let events = opts.resume?.events ?? 0;
  let seals = opts.resume?.seals ?? 0;
  let expectedSeq = events + 1;
  let open: Checkpoint["open"];
  let prevHash = opts.resume?.hash ?? opts.joinRecordHash;

  const broken = (seq: number, problem: string): VerifyResult => ({
    ok: false,
    events,
    seals,
    firstBreak: { node: opts.nodeId, seq, problem },
  });

  const byName = new Map(opts.files.map((f) => [f.name, f]));
  for (const anchor of opts.anchors) {
    const seal = byName.get(anchor.segment)?.seal ? readSeal(sealFile(opts.dir, anchor.segment)) : null;
    if (!seal || canonicalize(seal) !== canonicalize(anchor))
      return broken(anchor.firstSeq, "A seal does not match the cluster directory.");
  }
  if (opts.resume?.open && opts.files[seals]?.name !== opts.resume.open.name)
    return broken(events, "The checkpoint segment is missing.");
  for (const part of opts.files.slice(seals)) {
    const { name, size } = part;
    const file = segmentFile(opts.dir, name);
    const sealPath = sealFile(opts.dir, name);
    if (!Number.isSafeInteger(Number(name)) || Number(name) !== seals + 1)
      return broken(expectedSeq, "An audit segment is missing or out of order.");
    const seal = part.seal ? readSeal(sealPath) : undefined;
    if (seal === null) return broken(expectedSeq, `Seal ${name} cannot be read.`);
    if (!part.data) {
      return broken(
        seal?.firstSeq ?? expectedSeq,
        `Segment ${name} is missing but its seal is still present.`,
      );
    }

    if (seal && name === opts.head.open)
      return broken(expectedSeq, "Unexpected seal on the open audit segment.");
    if (!seal && name !== opts.head.open) return broken(expectedSeq, "An audit seal is missing.");
    const prior = opts.resume?.open?.name === name ? opts.resume.open : undefined;
    if (prior && size < prior.offset) return broken(events, "The checkpoint segment was truncated.");
    let firstSeq = prior?.firstSeq ?? 0;
    let from = prior?.from ?? "";
    let to = prior?.to ?? "";
    let count = prior ? events - firstSeq + 1 : 0;
    let lastHash = prevHash;
    let lastOffset = prior?.lastOffset ?? 0;
    // Recheck the event straddling the checkpoint before following its hash.
    // An offset locates bytes. Only the previously verified digest authenticates them.
    for (const line of readSegmentLines(file, size, prior?.lastOffset)) {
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
      // Hash all supplied fields, including any the schema would strip.
      const ev = checked.data;
      if (!matchesEventHash(parsed, ev))
        return broken(expectedSeq, "The event's hash does not match its contents.");
      if (prior && line.offset === prior.lastOffset) {
        if (
          line.offset + Buffer.byteLength(line.text) + 1 !== prior.offset ||
          ev.seq !== events ||
          ev.node !== opts.nodeId ||
          ev.hash !== prevHash
        )
          return broken(events, "The checkpoint event changed.");
        continue;
      }
      digest?.update(line.text).update("\n");
      lastOffset = line.offset;
      if (ev.seq !== expectedSeq) {
        return broken(
          expectedSeq,
          `Expected event ${expectedSeq} but found ${ev.seq}; an event was removed, inserted or reordered.`,
        );
      }
      if (ev.node !== opts.nodeId)
        return broken(ev.seq, `The event belongs to node ${ev.node}, not this node.`);

      if (ev.prevHash !== prevHash) return broken(ev.seq, "The event does not chain to the one before it.");
      if (count === 0) {
        firstSeq = ev.seq;
        from = ev.time;
      }
      to = ev.time;
      count++;
      events++;
      if (events % 4096 === 0) progress(events);
      expectedSeq++;
      prevHash = ev.hash;
      lastHash = ev.hash;
    }

    if (seal) {
      if (!sealSignatureValid(seal, opts.publicKey)) {
        return broken(seal.lastSeq, `The signature on seal ${name} is not valid.`);
      }
      if (
        seal.segment !== name ||
        seal.from !== from ||
        seal.to !== to ||
        !count ||
        seal.count !== count ||
        seal.firstSeq !== firstSeq ||
        seal.lastSeq !== firstSeq + count - 1 ||
        seal.lastHash !== lastHash
      ) {
        return broken(seal.lastSeq, `Seal ${name} does not match the events in its segment.`);
      }
      digest?.update(canonicalize(seal));
      seals++;
    } else if (count) open = { name, offset: size, lastOffset, firstSeq, from, to };
  }
  if (events !== opts.head.seq || prevHash !== opts.head.hash)
    return broken(expectedSeq, "The audit chain does not match the writer head.");
  return {
    ok: true,
    events,
    seals,
    firstBreak: null,
    checkpoint: {
      events,
      seals,
      hash: prevHash,
      ...(digest && { prefixDigest: digest.digest("hex") }),
      ...(open && { open }),
    },
  };
}

/** Returns null when the seal file cannot be parsed into a seal. */
export function readSeal(path: string): Seal | null {
  try {
    if (statSync(path).size > 65536) return null;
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
