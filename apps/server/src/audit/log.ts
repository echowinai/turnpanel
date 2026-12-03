import type { KeyObject } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ApiError,
  AUDIT_ACTIONS,
  type AuditEvent,
  type AuditRecordInput,
  auditEvent,
  categoryOf,
  DURABLE_CATEGORIES,
  newId,
} from "@turnpanel/api";
import { canonicalize } from "./canonical-json.js";
import { eventHash } from "./hash.js";
import { AuditIdentities } from "./identities.js";
import { type AuditFilter, AuditIndex, type AuditPage } from "./index-db.js";
import { type Seal, type SealBody, signSeal } from "./seal.js";
import {
  listSegments,
  readLineAt,
  readSegmentLines,
  sealFile,
  segmentFile,
  segmentName,
} from "./segments.js";
import { readSeal, type VerifyResult, verifyLog } from "./verify.js";

export interface AuditLogOptions {
  nodeId: string;
  workspaceId: string;
  /** Ed25519 private key; seals are signed with it. */
  nodeKey: KeyObject;
  /** Hash of the node's join record; the first event chains to it. */
  joinRecordHash: string;
  clock?: () => Date;
  /** Seal when a segment reaches this size. Default 64 MB (audit.md section 5). */
  maxSegmentBytes?: number;
  /** How long non-durable events may wait before being written. Default 1000 ms. */
  flushIntervalMs?: number;
  /** Test seam: replaces the low-level append so tests can simulate a full disk. */
  writeBytes?: (fd: number, data: Buffer) => void;
}

export interface AuditQueryResult {
  events: AuditEvent[];
  /** Pass as `cursor` for the next (older) page; null on the last page. */
  nextCursor: string | null;
}

export type SealHandler = (seal: Seal) => void;

interface OpenSegment {
  name: string;
  number: number;
  fd: number | null;
  /** Bytes on disk. */
  size: number;
  count: number;
  firstSeq: number;
  lastSeq: number;
  from: string;
  to: string;
}

const REFUSED_MESSAGE =
  "The audit log can't be written, so TurnPanel is refusing actions until it can. " +
  "Check that the disk has free space and that the data folder is writable, then try again.";

// Keys whose last word marks a secret value. Matching the end of the key keeps harmless names such
// as "tokensUsed" or "secretName" while catching "password", "accessToken", "client_secret", "apiKey".
const SECRET_KEY = /(password|passwd|token|secret|apikey|value)$/;

export class AuditLog {
  readonly identities: AuditIdentities;

  private readonly clock: () => Date;
  private readonly maxSegmentBytes: number;
  private readonly flushIntervalMs: number;
  private readonly appendBytes: (fd: number, data: Buffer) => void;
  private readonly db: DatabaseSync;
  private readonly index: AuditIndex;
  private readonly sealHandlers = new Set<SealHandler>();
  private readonly eventHandlers = new Set<(event: AuditEvent) => void>();

  private seg: OpenSegment | null = null;
  private nextSegmentNumber = 1;
  private seq = 0;
  private lastHash: string;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private timer: NodeJS.Timeout | null = null;
  private refused = false;
  private indexStale = false;
  private closed = false;

  constructor(
    readonly dir: string,
    private readonly options: AuditLogOptions,
  ) {
    this.clock = options.clock ?? (() => new Date());
    this.maxSegmentBytes = options.maxSegmentBytes ?? 64 * 1024 * 1024;
    this.flushIntervalMs = options.flushIntervalMs ?? 1000;
    this.appendBytes = options.writeBytes ?? appendAll;
    this.lastHash = options.joinRecordHash;
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, "index.sqlite"));
    this.index = new AuditIndex(this.db);
    this.identities = new AuditIdentities(this.db, this.clock);
    this.recover();
    if (this.index.maxSeq() !== this.seq) this.rebuildIndex();
  }

  /** Appends one event. Throws `unavailable` when the log cannot be written, so the caller does not act unrecorded. */
  record(input: AuditRecordInput): AuditEvent {
    if (this.closed) throw new Error("The audit log is closed");
    if (!AUDIT_ACTIONS.has(input.action)) {
      throw new Error(
        `"${String(input.action)}" is not in the audit action catalogue; add it to packages/api first`,
      );
    }
    // Retry anything left queued by an earlier failure; this is how the refused state clears.
    if (this.refused) this.writePending(null);
    this.sealIfDayChanged();

    const category = categoryOf(input.action);
    const unsigned: Omit<AuditEvent, "hash"> = {
      id: newId("audit"),
      time: this.clock().toISOString(),
      node: this.options.nodeId,
      seq: this.seq + 1,
      workspace: this.options.workspaceId,
      actor: input.actor,
      action: input.action,
      category,
      outcome: input.outcome,
      ...(input.reason !== undefined && { reason: input.reason }),
      ...(input.target && { target: input.target }),
      ...(input.context && { context: input.context }),
      ...cleanDetails(input.details),
      prevHash: this.lastHash,
    };
    const event: AuditEvent = { ...unsigned, hash: eventHash(unsigned) };
    const line = Buffer.from(`${canonicalize(event)}\n`);
    const seg = this.seg ?? this.startSegment();
    const offset = seg.size + this.pendingBytes;

    if (DURABLE_CATEGORIES.has(category)) {
      this.writePending(line); // throws unavailable and leaves our state untouched on failure
    } else {
      this.pending.push(line);
      this.pendingBytes += line.length;
      this.scheduleFlush();
    }

    seg.count++;
    if (seg.count === 1) {
      seg.firstSeq = event.seq;
      seg.from = event.time;
    }
    seg.lastSeq = event.seq;
    seg.to = event.time;
    this.seq = event.seq;
    this.lastHash = event.hash;
    this.indexEvent(event, seg.name, offset);

    if (seg.size + this.pendingBytes >= this.maxSegmentBytes) this.tryAutoSeal();
    for (const handler of this.eventHandlers) {
      try {
        handler(event);
      } catch {
        // A listener failing must never stop the record.
      }
    }
    return event;
  }

  /** Writes anything queued. Throws `unavailable` if the disk refuses. */
  flush(): void {
    if (this.pending.length > 0) this.writePending(null);
  }

  /** Closes the current segment and signs it. Returns null when it holds no events. */
  seal(): Seal | null {
    const seg = this.seg;
    if (!seg || seg.count === 0) return null;
    try {
      this.writePending(null);
      if (seg.fd !== null) {
        fsyncSync(seg.fd);
        closeSync(seg.fd);
        seg.fd = null;
      }
      const body: SealBody = {
        segment: seg.name,
        firstSeq: seg.firstSeq,
        lastSeq: seg.lastSeq,
        lastHash: this.lastHash,
        count: seg.count,
        from: seg.from,
        to: seg.to,
        clockOffsetMs: 0,
      };
      const seal = signSeal(body, this.options.nodeKey);
      // Write then rename so a crash never leaves a half-written seal that looks authoritative.
      const path = sealFile(this.dir, seg.name);
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, `${canonicalize(seal)}\n`);
      const fd = openSync(tmp, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
      syncDirectory(this.dir);
      this.seg = null;
      this.nextSegmentNumber = seg.number + 1;
      for (const handler of this.sealHandlers) {
        try {
          handler(seal);
        } catch {
          // A replication handler failing must not stop the log; it can re-read seals from disk.
        }
      }
      return seal;
    } catch (err) {
      throw this.refuse(err);
    }
  }

  /** Called with every event as it is recorded (telemetry counts some of them). Returns an unsubscribe function. */
  onEvent(handler: (event: AuditEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /** Called with every seal as it is written, so the cluster can replicate it. Returns an unsubscribe function. */
  onSeal(handler: SealHandler): () => void {
    this.sealHandlers.add(handler);
    return () => this.sealHandlers.delete(handler);
  }

  query(filter: AuditFilter = {}, page: AuditPage = {}): AuditQueryResult {
    this.flush();
    if (this.indexStale) this.rebuildIndex();
    const { rows, nextCursor } = this.index.find(filter, page);
    const events = rows.map((r) =>
      auditEvent.parse(JSON.parse(readLineAt(segmentFile(this.dir, r.segment), r.offset))),
    );
    return { events, nextCursor };
  }

  /** Throws away the index and rebuilds it from the segment files, which are the record. */
  rebuildIndex(): void {
    this.flush();
    this.index.transaction(() => {
      this.index.clear();
      for (const name of listSegments(this.dir)) {
        for (const line of readSegmentLines(segmentFile(this.dir, name))) {
          if (!line.complete) continue;
          const parsed = auditEvent.safeParse(safeJson(line.text));
          if (parsed.success) this.index.insert(parsed.data, name, line.offset);
        }
      }
    });
    this.indexStale = false;
  }

  verify(publicKey: KeyObject): VerifyResult {
    this.flush();
    return verifyLog({
      dir: this.dir,
      nodeId: this.options.nodeId,
      joinRecordHash: this.options.joinRecordHash,
      publicKey,
    });
  }

  /** All seals on disk, oldest first, for export. */
  seals(): Seal[] {
    const out: Seal[] = [];
    for (const name of listSegments(this.dir)) {
      const seal = readSeal(sealFile(this.dir, name));
      if (seal) out.push(seal);
    }
    return out;
  }

  close(): void {
    if (this.closed) return;
    try {
      this.flush();
    } finally {
      this.closed = true;
      if (this.timer) clearTimeout(this.timer);
      if (this.seg?.fd != null) {
        try {
          fsyncSync(this.seg.fd);
        } catch {
          // Closing must still release the file; the failure already surfaced through flush().
        }
        closeSync(this.seg.fd);
        this.seg.fd = null;
      }
      this.db.close();
    }
  }

  // Rebuilds in-memory state (last seq, last hash, open segment) from what is on disk.
  private recover(): void {
    const names = listSegments(this.dir);
    const lastName = names[names.length - 1];
    if (lastName === undefined) return;
    this.nextSegmentNumber = Number(lastName) + 1;
    const lastSealed = readSeal(sealFile(this.dir, lastName)) !== null;

    for (let i = names.length - 1; i >= 0; i--) {
      const name = names[i];
      if (name === undefined) continue;
      const file = segmentFile(this.dir, name);
      const lines = readSegmentLines(file);
      const tail = lines[lines.length - 1];
      if (tail && !tail.complete) {
        // A write was cut short by a crash. It was never acknowledged (durable events are fsynced
        // before record returns), so drop the fragment to keep the file line-aligned.
        const fd = openSync(file, "r+");
        try {
          ftruncateSync(fd, tail.offset);
        } finally {
          closeSync(fd);
        }
        lines.pop();
      }
      const events = lines.flatMap((l) => {
        const p = auditEvent.safeParse(safeJson(l.text));
        return p.success ? [p.data] : [];
      });
      const first = events[0];
      const last = events[events.length - 1];
      if (i === names.length - 1 && !lastSealed) {
        this.seg = {
          name,
          number: Number(name),
          fd: null,
          size: statSync(file).size,
          count: events.length,
          firstSeq: first?.seq ?? 0,
          lastSeq: last?.seq ?? 0,
          from: first?.time ?? "",
          to: last?.time ?? "",
        };
      }
      if (last) {
        this.seq = last.seq;
        this.lastHash = last.hash;
        return;
      }
      const seal = readSeal(sealFile(this.dir, name));
      if (seal) {
        this.seq = seal.lastSeq;
        this.lastHash = seal.lastHash;
        return;
      }
    }
  }

  private startSegment(): OpenSegment {
    const number = this.nextSegmentNumber;
    this.seg = {
      name: segmentName(number),
      number,
      fd: null,
      size: 0,
      count: 0,
      firstSeq: 0,
      lastSeq: 0,
      from: "",
      to: "",
    };
    return this.seg;
  }

  // Writes queued events plus `extra`, then fsyncs. Queued events keep their place if it fails.
  private writePending(extra: Buffer | null): void {
    const seg = this.seg ?? this.startSegment();
    const data = Buffer.concat(extra ? [...this.pending, extra] : this.pending);
    if (data.length === 0) {
      this.refused = false;
      return;
    }
    try {
      if (seg.fd === null) {
        const isNew = seg.size === 0;
        seg.fd = openSync(segmentFile(this.dir, seg.name), "a");
        if (isNew) syncDirectory(this.dir);
      }
      try {
        this.appendBytes(seg.fd, data);
        fsyncSync(seg.fd);
      } catch (err) {
        // Cut the file back to the last whole line so the retry does not leave a torn event behind.
        try {
          ftruncateSync(seg.fd, seg.size);
        } catch {
          // Recovery on the next open removes a torn tail if this fails too.
        }
        throw err;
      }
    } catch (err) {
      throw this.refuse(err);
    }
    seg.size += data.length;
    this.pending = [];
    this.pendingBytes = 0;
    this.refused = false;
  }

  private refuse(cause: unknown): ApiError {
    this.refused = true;
    if (cause instanceof ApiError) return cause;
    const reason = cause instanceof Error ? cause.message : String(cause);
    return new ApiError("unavailable", REFUSED_MESSAGE, { reason });
  }

  private scheduleFlush(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.flush();
      } catch {
        // The log is now refusing; the next record() reports it to the caller who can act on it.
      }
    }, this.flushIntervalMs);
    this.timer.unref();
  }

  // Segments are sealed daily (UTC), checked when the next event arrives.
  private sealIfDayChanged(): void {
    const seg = this.seg;
    if (!seg || seg.count === 0) return;
    if (seg.from.slice(0, 10) !== this.clock().toISOString().slice(0, 10)) this.tryAutoSeal();
  }

  // Automatic sealing is housekeeping. If it fails the event being recorded is still valid, and the
  // next write will surface a real disk problem, so the failure is not allowed to block this call.
  private tryAutoSeal(): void {
    try {
      this.seal();
      this.refused = false;
    } catch {
      // see above
    }
  }

  private indexEvent(event: AuditEvent, segment: string, offset: number): void {
    try {
      this.index.insert(event, segment, offset);
    } catch {
      // The index is a rebuildable copy; a failure here must not undo an event already on the chain.
      this.indexStale = true;
    }
  }
}

function appendAll(fd: number, data: Buffer): void {
  let written = 0;
  while (written < data.length) written += writeSync(fd, data, written);
}

function syncDirectory(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Windows cannot fsync a directory; the file data itself is still synced.
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Defence in depth: emitters should never pass secrets, but a slip must not reach the log.
function cleanDetails(details: Record<string, unknown> | undefined): { details?: Record<string, unknown> } {
  if (!details) return {};
  const cleaned = stripSecrets(details) as Record<string, unknown>;
  return Object.keys(cleaned).length > 0 ? { details: cleaned } : {};
}

function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (SECRET_KEY.test(key.toLowerCase().replace(/[_-]/g, ""))) continue;
      out[key] = stripSecrets(v);
    }
    return out;
  }
  return value;
}
