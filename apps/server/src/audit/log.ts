import { createPublicKey, type KeyObject, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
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
import { inspectTail, type Recovery } from "./recovery.js";
import { scan } from "./scan.js";
import { type Seal, type SealBody, sealSignatureValid, signSeal } from "./seal.js";
import {
  listSegments,
  NeedsWorker,
  readLineAt,
  SYNC_BYTES,
  sealFile,
  segmentFile,
  segmentName,
} from "./segments.js";
import { FileGuard, manifest, scanTimeout, stamp } from "./snapshot.js";
import { Verification } from "./verification.js";
import { readSeal } from "./verify.js";

export interface AuditLogOptions {
  scanTimeoutMs?: number;
  /** Seals already witnessed by the cluster directory for this node. */
  anchors?: () => Seal[];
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

/** Live events held back from the index during a repair. Past this the repair fails rather than use more memory. */
const MAX_BACKLOG = 100_000;
const BACKLOG_INTERVAL_MS = 1000;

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
  private rebuilding: Promise<void> | undefined;
  private repairGuard: FileGuard | undefined;
  private indexFailures = 0;
  /** Live index rows waiting to be written while a repair worker holds the database most of the time. */
  private backlog: Parameters<AuditIndex["insert"]>[] | undefined;
  private readonly shutdown = new AbortController();
  private readonly verification: Verification;
  private readonly timeout: number | undefined;
  private closed = false;
  private recovering = false;
  /** Await before serving actions. Only unusually large boundary records need a worker. */
  readonly writerReady: Promise<void>;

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
    this.timeout = options.scanTimeoutMs;
    this.verification = new Verification(
      dir,
      () => {
        this.flush();
        return {
          anchors: options.anchors?.() ?? [],
          nodeId: options.nodeId,
          joinRecordHash: options.joinRecordHash,
          head: { seq: this.seq, hash: this.lastHash, open: this.seg?.name },
        };
      },
      this.shutdown.signal,
      this.timeout,
    );
    this.db = new DatabaseSync(join(dir, "index.sqlite"), { timeout: 100 });
    this.db.exec("PRAGMA journal_mode=WAL");
    this.index = new AuditIndex(this.db);
    this.identities = new AuditIdentities(this.db, this.clock);
    try {
      const pending = this.recover();
      this.recovering = !!pending;
      if (pending) {
        this.writerReady = pending.then(() => {
          this.recovering = false;
          this.checkIndex();
        });
        void this.writerReady.catch(() => this.close());
      } else {
        this.writerReady = Promise.resolve();
        this.checkIndex();
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private checkIndex() {
    if (this.index.maxSeq() !== this.seq || this.db.prepare("SELECT dirty FROM audit_repair").get())
      this.scheduleRepair();
  }

  private requireWriter() {
    if (this.closed) throw new Error("The audit log is closed");
    if (this.recovering) throw new ApiError("unavailable", "Audit writer recovery is in progress.");
  }

  /** Appends one event. Throws `unavailable` when the log cannot be written, so the caller does not act unrecorded. */
  record(input: AuditRecordInput): AuditEvent {
    this.requireWriter();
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
    this.requireWriter();
    if (this.pending.length > 0) this.writePending(null);
  }

  /** Closes the current segment and signs it. Returns null when it holds no events. */
  seal(): Seal | null {
    this.requireWriter();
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
      for (const guard of this.guards()) guard.sealed(seg.name, path);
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
    if (this.indexStale || this.db.prepare("SELECT dirty FROM audit_repair").get()) {
      this.scheduleRepair();
      throw new ApiError("unavailable", "The audit query index is being rebuilt. Try again shortly.");
    }
    const { rows, nextCursor } = this.index.find(filter, page);
    const events = rows.map((r) => {
      try {
        const event = auditEvent.parse(JSON.parse(readLineAt(segmentFile(this.dir, r.segment), r.offset)));
        if (event.seq === r.seq && event.node === this.options.nodeId) return event;
      } catch {
        /* An unreadable offset must not return a partial page. */
      }
      this.scheduleRepair();
      throw new ApiError("unavailable", "Audit index mismatch. Try again after repair.");
    });
    return { events, nextCursor };
  }

  private scheduleRepair() {
    void this.rebuildIndex().catch(() => {
      /* Keep queries unavailable and retry on demand. */
    });
  }

  /** Await a complete, queryable index. Concurrent callers join this repair. */
  rebuildIndex(): Promise<void> {
    this.rebuilding ??= this.repair().finally(() => {
      this.rebuilding = undefined;
      this.repairGuard = undefined;
    });
    return this.rebuilding;
  }

  private async repair() {
    this.requireWriter();
    this.indexStale = true;
    const token = randomUUID();
    this.db.prepare("INSERT OR REPLACE INTO audit_repair VALUES(1,?,?)").run(token, this.seq);
    this.flush();
    const files = manifest(this.dir);
    const failures = this.indexFailures;
    this.repairGuard = new FileGuard(files);
    // One lost race for the database lock would fail the whole repair, so live rows wait here and go in together.
    this.backlog = [];
    const timer = setInterval(() => this.drainBacklog(), BACKLOG_INTERVAL_MS).unref();
    try {
      await scan(
        { repair: { token, dir: this.dir, files, seq: this.seq } },
        this.shutdown.signal,
        this.timeout ?? scanTimeout(files),
      );
      this.shutdown.signal.throwIfAborted();
      // The worker has exited, so nothing else holds the database.
      if (!this.drainBacklog()) throw new Error("Audit index could not catch up after repair");
    } finally {
      clearInterval(timer);
      this.backlog = undefined;
    }
    if (
      failures !== this.indexFailures ||
      !this.repairGuard.matches(manifest(this.dir)) ||
      this.index.maxSeq() !== this.seq
    )
      throw new Error("Audit index changed during repair");
    if (!this.db.prepare("DELETE FROM audit_repair WHERE token=?").run(token).changes)
      throw new Error("Audit repair superseded");
    this.indexStale = false;
  }

  /** Writes the waiting live rows in one transaction. False when the database is busy; the rows stay queued. */
  private drainBacklog(): boolean {
    const rows = this.backlog;
    if (!rows?.length) return true;
    if (this.closed) return false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of rows) this.index.insert(...row);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      rows.length = 0;
      return true;
    } catch {
      return false;
    }
  }

  private guards() {
    return [this.verification.guard, this.repairGuard].filter((guard): guard is FileGuard => !!guard);
  }

  /** Manual requests must always see a full pass. */
  verify(publicKey: KeyObject, signal?: AbortSignal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const full = this.verification.run(publicKey, true);
    // A disconnected diagnostic client leaves the shared scan running for the other readers.
    if (!signal) return full;
    return new Promise<Awaited<typeof full>>((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      full.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    });
  }

  /** Scheduled checks may continue from the last successful checkpoint. */
  refresh(publicKey: KeyObject) {
    return this.verification.run(publicKey, false);
  }

  verificationStatus() {
    return this.verification.read();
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
      if (!this.recovering) this.flush();
    } finally {
      this.closed = true;
      this.shutdown.abort();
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
  private recover(): void | Promise<void> {
    const names = listSegments(this.dir);
    const lastName = names[names.length - 1];
    if (lastName === undefined) return;
    this.nextSegmentNumber = Number(lastName) + 1;

    for (const name of names.slice(-2).reverse()) {
      const path = sealFile(this.dir, name);
      const file = segmentFile(this.dir, name);
      if (existsSync(path)) {
        const seal = readSeal(path);
        if (
          !seal ||
          seal.segment !== name ||
          !sealSignatureValid(seal, createPublicKey(this.options.nodeKey))
        )
          throw new Error("Invalid audit seal at writer head");
        this.seq = seal.lastSeq;
        this.lastHash = seal.lastHash;
        return;
      }
      if (name !== lastName) throw new Error("Missing seal before current audit segment");
      const before = stamp(file);
      const apply = (plan: Recovery) => {
        this.shutdown.signal.throwIfAborted();
        if (stamp(file).id !== before.id || existsSync(path) || listSegments(this.dir).at(-1) !== lastName)
          throw new Error("Audit tail changed during recovery");
        const { size, end, first, last } = plan;
        if (end !== size) {
          const fd = openSync(file, "r+");
          try {
            if (plan.appendDelimiter) {
              if (writeSync(fd, Buffer.from("\n"), 0, 1, size) !== 1)
                throw new Error("Cannot restore audit delimiter");
            } else {
              // Even a syntactically plausible interrupted write is evidence.
              // Keep its exact bytes durably before trimming the active file.
              if (size - end > SYNC_BYTES) throw new Error("Oversized audit fragment");
              const bytes = Buffer.alloc(size - end);
              if (readSync(fd, bytes, 0, bytes.length, end) !== bytes.length)
                throw new Error("Cannot preserve audit tail");
              const saved = openSync(`${file}.${randomUUID()}.torn`, "wx", 0o600);
              try {
                appendAll(saved, bytes);
                fsyncSync(saved);
              } finally {
                closeSync(saved);
              }
              syncDirectory(this.dir);
              if (stamp(file).id !== before.id) throw new Error("Audit segment changed during recovery");
              ftruncateSync(fd, end);
            }
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
        }
        this.nextSegmentNumber = Number(name);
        const seg = this.startSegment();
        if (!first || !last) return;
        seg.size = end;
        seg.count = last.seq - first.seq + 1;
        seg.firstSeq = first.seq;
        seg.lastSeq = last.seq;
        seg.from = first.time;
        seg.to = last.time;
        this.seq = last.seq;
        this.lastHash = last.hash;
      };
      try {
        apply(inspectTail(file, this.options.nodeId, SYNC_BYTES));
      } catch (error) {
        if (!(error instanceof NeedsWorker)) throw error;
        return scan(
          { recover: { file, nodeId: this.options.nodeId } },
          this.shutdown.signal,
          this.timeout ?? scanTimeout([]),
        ).then(apply);
      }
      if (this.seg?.count) return;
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
      const path = segmentFile(this.dir, seg.name);
      const guards = this.guards();
      const before = stamp(path);
      if (before.size !== seg.size) throw new Error("Unexpected audit segment length");
      if (guards.length) {
        for (const guard of guards) guard.before(seg.name, before.id);
      }
      if (seg.fd === null) {
        const isNew = seg.size === 0;
        seg.fd = openSync(segmentFile(this.dir, seg.name), "a");
        if (isNew) syncDirectory(this.dir);
      }
      const opened = fstatSync(seg.fd, { bigint: true });
      if (
        opened.size !== BigInt(seg.size) ||
        (before.id && !before.id.startsWith(`${opened.dev}/${opened.ino}/`))
      )
        throw new Error("Audit segment was replaced");
      try {
        this.appendBytes(seg.fd, data);
        fsyncSync(seg.fd);
        for (const guard of guards) guard.appended(seg.name, path, seg.size + data.length);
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
    if (this.backlog) {
      // The repair marker is already on disk, so a crash with rows still waiting starts the repair again.
      if (this.backlog.length < MAX_BACKLOG) this.backlog.push([event, segment, offset]);
      else this.indexFailures++;
      return;
    }
    try {
      this.index.insert(event, segment, offset);
    } catch {
      // The index is a rebuildable copy; a failure here must not undo an event already on the chain.
      this.indexFailures++;
      this.indexStale = true;
      try {
        this.db.exec("INSERT OR IGNORE INTO audit_repair(dirty) VALUES(1)");
      } catch {
        /* Disk unavailable. */
      }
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
