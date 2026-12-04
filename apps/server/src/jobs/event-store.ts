import { stripVTControlCharacters } from "node:util";
import {
  type JobEvent,
  type JobEventDraft,
  newId,
  parseJobEventDraft,
  resolveToolCall,
  systemNoteDraft,
  type ToolDisplay,
} from "@turnpanel/api";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import { type UsageEnvironment, UsageLedger } from "../usage/ledger.js";
import { type EventRow, JobEventPages, toEvent } from "./event-pages.js";

/** Redacts secret values from a draft before it gets a seq (job-events.md §5). */
export interface DraftRedactor {
  redact(draft: JobEventDraft): { draft: JobEventDraft; redacted: string[] };
}

/**
 * The append-only record of everything a job produced (job-events.md §4).
 * The only writer of job_events; assigns seq without gaps, redacts first,
 * then publishes on `job:<jobId>`.
 */
export class JobEventStore {
  private readonly displayCache = new Map<string, ToolDisplay | undefined>();
  private clearDisplayCache = () => this.displayCache.clear();

  private lookupDisplay(
    jobId: string,
    data: { name: string; title?: string; input?: unknown },
  ): ToolDisplay | undefined {
    const identity = resolveToolCall(data);
    if (identity.source !== "app" && identity.source !== "mcp" && !identity.id.startsWith("apps."))
      return undefined;
    const key = `${jobId}:${identity.id}:${typeof identity.input === "object" && identity.input && "appId" in identity.input ? String(identity.input.appId) : ""}`;
    if (this.displayCache.has(key)) return this.displayCache.get(key);
    let display: ToolDisplay | undefined;
    try {
      display = this.displayFor?.(jobId, identity.id, identity.input);
    } catch {
      /* Optional identity must never prevent reading a transcript. */
    }
    this.displayCache.set(key, display);
    return display;
  }

  readonly usage: UsageLedger;
  private paged: JobEventPages | undefined;

  constructor(
    private readonly db: Database,
    private readonly spaceId: string,
    private readonly hub: Hub,
    private readonly clock: () => Date = () => new Date(),
    private readonly displayFor?: (jobId: string, name: string, input?: unknown) => ToolDisplay | undefined,
    environment?: UsageEnvironment,
  ) {
    this.usage = new UsageLedger(db, spaceId, environment);
  }

  /** A move's note belongs to the same attached-database transaction as the transferred events. */
  movedInTransaction(source: Database, jobId: string, text: string): void {
    const at = this.clock().toISOString();
    const row = source.get<{ last_seq: number }>("select last_seq from incoming.jobs where id = ?", [jobId]);
    if (!row) throw new Error("The transferred job is missing.");
    const data = {
      noteId: newId("message"),
      kind: "job.moved",
      summary: "Moved to another space",
      agentText: text,
    };
    source.run(
      "insert into incoming.job_events (job_id, seq, id, at, kind, data) values (?, ?, ?, ?, 'system.note', ?)",
      [jobId, row.last_seq + 1, newId("event"), at, JSON.stringify(data)],
    );
    source.run("update incoming.jobs set last_seq = ?, updated_at = ? where id = ?", [
      row.last_seq + 1,
      at,
      jobId,
    ]);
    this.clearDisplayCache();
  }

  append(jobId: string, drafts: JobEventDraft[], redactor?: DraftRedactor): JobEvent[] {
    this.clearDisplayCache();
    const stored: JobEvent[] = [];
    this.db.transaction(() => {
      const row = this.db.get<{ last_seq: number }>("select last_seq from jobs where id = ?", [jobId]);
      if (!row) throw new Error(`Job ${jobId} doesn't exist in space ${this.spaceId}`);
      let seq = row.last_seq;
      const at = this.clock().toISOString();
      for (const input of drafts) {
        let enriched = input;
        if (input.kind === "tool.started") {
          const display = this.lookupDisplay(jobId, input.data);
          const data = { ...input.data, ...(display ? { display } : {}) };
          enriched = { ...input, data };
        }
        const checked = parseJobEventDraft(systemNoteDraft(cleanErrorMessage(enriched)));
        if (
          checked.kind === "system.note" &&
          this.db.get(
            "select 1 from job_events where job_id = ? and kind = 'system.note' and json_extract(data, '$.noteId') = ? and turn_id is ? and json_extract(data, '$.input') is ? limit 1",
            [jobId, checked.data.noteId, checked.turnId ?? null, checked.data.input ?? null],
          )
        )
          continue;
        const { draft, redacted } = redactor ? redactor.redact(checked) : { draft: checked, redacted: [] };
        const toStore: JobEventDraft[] = [draft];
        for (const name of redacted) {
          toStore.push({
            kind: "notice",
            turnId: draft.turnId,
            data: {
              level: "info",
              code: "redacted",
              text: `A secret value (${name}) was hidden from this job's record.`,
            },
          });
        }
        for (const d of toStore) {
          seq += 1;
          const event = { id: newId("event"), jobId, spaceId: this.spaceId, seq, at, ...d } as JobEvent;
          this.db.run(
            "insert into job_events (job_id, seq, id, at, turn_id, kind, data) values (?, ?, ?, ?, ?, ?, ?)",
            [jobId, seq, event.id, at, d.turnId ?? null, d.kind, JSON.stringify(d.data)],
          );
          this.usage.record(event);
          stored.push(event);
        }
      }
      const activity = stored.some((event) => event.kind !== "system.note");
      this.db.run(
        "update jobs set last_seq = ?, updated_at = case when ? then ? else updated_at end where id = ?",
        [seq, activity ? 1 : 0, at, jobId],
      );
    });
    for (const event of stored) this.hub.publish(`job:${jobId}`, event);
    return stored;
  }

  private present = (event: JobEvent): JobEvent => {
    if (event.kind !== "tool.started" || event.data.display) return event;
    const display = this.lookupDisplay(event.jobId, event.data);
    return display ? { ...event, data: { ...event.data, display } } : event;
  };

  read(jobId: string, afterSeq: number, limit: number): { events: JobEvent[]; more: boolean } {
    this.clearDisplayCache();
    const rows = this.db.all<EventRow>(
      "select * from job_events where job_id = ? and seq > ? order by seq limit ?",
      [jobId, afterSeq, limit + 1],
    );
    const more = rows.length > limit;
    return { events: rows.slice(0, limit).map((r) => this.present(toEvent(r, this.spaceId))), more };
  }

  /** A settled turn's learning inputs. Rewind projection is needed only for old, possibly superseded turns. */
  learningTurn(jobId: string, endSeq: number): JobEvent[] | undefined {
    const end = this.db.get<EventRow>(
      "select * from job_events where job_id = ? and seq = ? and kind = 'turn.ended'",
      [jobId, endSeq],
    );
    if (
      !end?.turn_id ||
      this.db.get(
        "select 1 from job_events where job_id = ? and kind = 'history.rewound' and seq > ? limit 1",
        [jobId, endSeq],
      )
    )
      return undefined;
    return this.db
      .all<EventRow>(
        `select * from job_events where job_id = ? and turn_id = ? and seq <= ?
       and kind in ('turn.started','message.user','steer.user','message.assistant','tool.started','tool.ended')
       order by seq`,
        [jobId, end.turn_id, endSeq],
      )
      .map((row) => toEvent(row, this.spaceId));
  }

  /** Pages of a thread in the job view's light form (job-events.md section 4, "Reading a thread"). */
  get pages(): JobEventPages {
    this.paged ??= new JobEventPages(this.db, this.spaceId, undefined, this.present, this.clearDisplayCache);
    return this.paged;
  }

  /** The job's newest event of one kind, read through the `(job_id, kind, seq)` index. */
  latest<K extends JobEvent["kind"]>(jobId: string, kind: K): Extract<JobEvent, { kind: K }> | undefined {
    const row = this.db.get<EventRow>(
      "select * from job_events where job_id = ? and kind = ? order by seq desc limit 1",
      [jobId, kind],
    );
    return row ? (toEvent(row, this.spaceId) as Extract<JobEvent, { kind: K }>) : undefined;
  }

  lastSeq(jobId: string): number {
    return (
      this.db.get<{ last_seq: number }>("select last_seq from jobs where id = ?", [jobId])?.last_seq ?? 0
    );
  }
}

/**
 * Drops what `history.rewound` events superseded: from the turn that began with the rewound message up to the
 * rewind event itself, and the rewind events too (job-events.md section 2). Nothing is removed from storage.
 */
export function effectiveEvents(events: readonly JobEvent[]): JobEvent[] {
  const kept: JobEvent[] = [];
  for (const e of events) {
    if (e.kind !== "history.rewound") {
      kept.push(e);
      continue;
    }
    const at = kept.findIndex((k) => k.kind === "turn.started" && k.data.messageId === e.data.fromMessageId);
    if (at >= 0) kept.length = at;
  }
  return kept;
}

/**
 * The transcript view: superseded history is left out, and superseding events replace their deltas
 * (message.assistant over message.delta, thinking over thinking.delta).
 */
export function transcript(events: readonly JobEvent[]): JobEvent[] {
  const live = effectiveEvents(events);
  const finished = new Set<string>();
  for (const e of live) {
    if (e.kind === "message.assistant") finished.add(`m:${e.data.messageId}`);
    if (e.kind === "thinking") finished.add(`t:${e.data.messageId}`);
  }
  return live.filter((e) => {
    if (e.kind === "message.delta") return !finished.has(`m:${e.data.messageId}`);
    if (e.kind === "thinking.delta") return !finished.has(`t:${e.data.messageId}`);
    return true;
  });
}

/** Every harness's structured failures cross this boundary before storage and live publication. */
function cleanErrorMessage(draft: JobEventDraft): JobEventDraft {
  if (draft.kind === "error")
    return { ...draft, data: { ...draft.data, message: stripVTControlCharacters(draft.data.message) } };
  if (draft.kind === "turn.ended" && draft.data.error)
    return {
      ...draft,
      data: {
        ...draft.data,
        error: { ...draft.data.error, message: stripVTControlCharacters(draft.data.error.message) },
      },
    };
  if (draft.kind === "tool.ended" && draft.data.status === "error" && draft.data.summary)
    return { ...draft, data: { ...draft.data, summary: stripVTControlCharacters(draft.data.summary) } };
  return draft;
}
