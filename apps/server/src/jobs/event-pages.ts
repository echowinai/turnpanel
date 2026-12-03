import {
  capMcpResult,
  type JobEvent,
  type JobHistoryTotals,
  jobEvent,
  systemNoteDraft,
} from "@turnpanel/api";
import type { Database } from "../storage/database.js";

/**
 * Reading a thread a page at a time, in the job view's light form (job-events.md section 4, "Reading a thread").
 * Every query walks the `(job_id, seq)` key or the `(job_id, kind, seq)` index (named where SQLite would otherwise
 * prefer the key and read the job's whole history), so a page costs the same at the start of a long job as at its
 * end, and nothing rebuilds the whole thread.
 */

export interface EventRow {
  job_id: string;
  seq: number;
  id: string;
  at: string;
  turn_id: string | null;
  kind: string;
  data: string;
}

export function toEvent(r: EventRow, spaceId: string): JobEvent {
  const event = jobEvent.parse({
    id: r.id,
    jobId: r.job_id,
    spaceId,
    seq: r.seq,
    at: r.at,
    ...(r.turn_id ? { turnId: r.turn_id } : {}),
    kind: r.kind,
    data: JSON.parse(r.data),
  });
  return { ...event, ...systemNoteDraft(event) } as JobEvent;
}

const DELTA_KINDS = ["message.delta", "thinking.delta"] as const;
const FINAL_OF = { "message.delta": "message.assistant", "thinking.delta": "thinking" } as const;
/** What waits for a person, by the kind that asks and the kind that answers, and the id they share. */
const WAITS = [
  ["approval.requested", "approval.resolved", "approvalId"],
  ["question.asked", "question.answered", "questionId"],
  ["elicitation.requested", "elicitation.resolved", "elicitationId"],
  ["request.pending", "request.resolved", "requestId"],
] as const;

/** A string longer than this is cut in a light page; a diff side longer than `DIFF_LIMIT` is left out. */
export const TRIM_LIMIT = 4 * 1024;
export const DIFF_LIMIT = 16 * 1024;
const TRIM_HEAD = 3 * 1024;
const TRIM_TAIL = 768;
const MCP_LIMIT = 64 * 1024;

export interface BackwardPage {
  events: JobEvent[];
  /** The first and last seq the page covers, deltas it left out included. */
  from: number;
  to: number;
  /** There are events before `from`. */
  older: boolean;
  /** Events before `from` the view needs now: requests still open, and the turn still running. */
  pinned: JobEvent[];
  earlier: JobHistoryTotals;
}

export interface ForwardPage {
  events: JobEvent[];
  to: number;
  more: boolean;
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(", ");

export class JobEventPages {
  /** Totals before a seq never change (events are immutable), so they are kept by job and seq. */
  private readonly totals = new Map<string, JobHistoryTotals>();

  constructor(
    private readonly db: Database,
    private readonly spaceId: string,
    private readonly maxCached = 256,
    private readonly present: (event: JobEvent) => JobEvent = (event) => event,
    private readonly beginRead?: () => void,
  ) {}

  /** The newest `limit` events before `beforeSeq` (the newest of all without it), not counting deltas. */
  before(jobId: string, beforeSeq: number | undefined, limit: number): BackwardPage {
    this.beginRead?.();
    const last = this.lastSeq(jobId);
    const end = Math.min(beforeSeq ?? last + 1, last + 1);
    const rows = this.db.all<EventRow>(
      `select * from job_events where job_id = ? and seq < ? and kind not in (${placeholders(DELTA_KINDS.length)})
       order by seq desc limit ?`,
      [jobId, end, ...DELTA_KINDS, limit + 1],
    );
    const older = rows.length > limit;
    const kept = rows.slice(0, limit).reverse();
    // The page starts at its oldest event; without older events it reaches back to the job's start, deltas and all.
    const from = older && kept[0] ? kept[0].seq : 1;
    const to = end - 1;
    const events = this.withDeltas(jobId, kept, from, to);
    return {
      events,
      from,
      to,
      older,
      pinned: from > 1 ? this.pinned(jobId, from) : [],
      earlier: this.earlier(jobId, from),
    };
  }

  /** Up to `limit` events after `afterSeq`, not counting deltas. */
  after(jobId: string, afterSeq: number, limit: number): ForwardPage {
    this.beginRead?.();
    const rows = this.db.all<EventRow>(
      `select * from job_events where job_id = ? and seq > ? and kind not in (${placeholders(DELTA_KINDS.length)})
       order by seq limit ?`,
      [jobId, afterSeq, ...DELTA_KINDS, limit + 1],
    );
    const more = rows.length > limit;
    const kept = rows.slice(0, limit);
    const to = more ? (kept.at(-1)?.seq ?? afterSeq) : Math.max(afterSeq, this.lastSeq(jobId));
    return { events: this.withDeltas(jobId, kept, afterSeq + 1, to), to, more };
  }

  private lastSeq(jobId: string): number {
    return (
      this.db.get<{ last_seq: number }>("select last_seq from jobs where id = ?", [jobId])?.last_seq ?? 0
    );
  }

  /**
   * Adds the deltas in `from..to` that no final message superseded (a message still streaming, or one cut off),
   * each run of one message's deltas joined into one event, and shortens what is large.
   */
  private withDeltas(jobId: string, kept: readonly EventRow[], from: number, to: number): JobEvent[] {
    const events = kept.map((r) => this.present(toEvent(r, this.spaceId)));
    // Which message each delta belongs to, without reading or parsing the deltas themselves.
    const deltas = this.db.all<{ seq: number; kind: (typeof DELTA_KINDS)[number]; m: string }>(
      `select seq, kind, json_extract(data, '$.messageId') as m from job_events
       where job_id = ? and kind in (${placeholders(DELTA_KINDS.length)}) and seq >= ? and seq <= ?`,
      [jobId, ...DELTA_KINDS, from, to],
    );
    if (deltas.length > 0) {
      const finals = new Set<string>();
      for (const e of events) {
        if (e.kind === "message.assistant" || e.kind === "thinking")
          finals.add(`${e.kind}:${e.data.messageId}`);
      }
      const open = new Map<string, Set<string>>();
      for (const d of deltas) {
        const kind = FINAL_OF[d.kind];
        if (finals.has(`${kind}:${d.m}`)) continue;
        const ids = open.get(kind) ?? new Set<string>();
        ids.add(d.m);
        open.set(kind, ids);
      }
      // A final message after the page supersedes deltas in it too.
      for (const [kind, ids] of open) {
        const found = this.db.all<{ m: string }>(
          `select json_extract(data, '$.messageId') as m from job_events indexed by job_events_kind_idx
           where job_id = ? and kind = ? and seq > ? and json_extract(data, '$.messageId') in (${placeholders(ids.size)})`,
          [jobId, kind, to, ...ids],
        );
        for (const f of found) finals.add(`${kind}:${f.m}`);
      }
      const live = deltas.filter((d) => !finals.has(`${FINAL_OF[d.kind]}:${d.m}`));
      const first = live[0]?.seq;
      const last = live.at(-1)?.seq;
      if (first !== undefined && last !== undefined) {
        const wanted = new Set(live.map((d) => d.seq));
        const rows = this.db.all<EventRow>(
          `select * from job_events indexed by job_events_kind_idx where job_id = ? and kind in (${placeholders(DELTA_KINDS.length)})
           and seq >= ? and seq <= ?`,
          [jobId, ...DELTA_KINDS, first, last],
        );
        for (const r of rows) if (wanted.has(r.seq)) events.push(this.present(toEvent(r, this.spaceId)));
        events.sort((a, b) => a.seq - b.seq);
      }
    }
    return joinDeltas(events).map(lighten);
  }

  /** Requests still open, and the turn that started before `from` and hadn't ended by it. */
  private pinned(jobId: string, from: number): JobEvent[] {
    const out: EventRow[] = [];
    for (const [asks, answers, idKey] of WAITS) {
      const asked = this.db.all<EventRow>(
        "select * from job_events indexed by job_events_kind_idx where job_id = ? and kind = ? and seq < ? order by seq",
        [jobId, asks, from],
      );
      if (asked.length === 0) continue;
      const done = new Set(
        this.db
          .all<{ id: string }>(
            `select json_extract(data, '$.${idKey}') as id from job_events indexed by job_events_kind_idx where job_id = ? and kind = ?`,
            [jobId, answers],
          )
          .map((r) => r.id),
      );
      for (const row of asked) {
        const id = (JSON.parse(row.data) as Record<string, unknown>)[idKey];
        if (typeof id === "string" && !done.has(id)) out.push(row);
      }
    }
    const turn = this.straddling(jobId, from);
    if (turn) out.push(turn);
    return out.sort((a, b) => a.seq - b.seq).map((r) => lighten(this.present(toEvent(r, this.spaceId))));
  }

  /** The latest turn that started before `from` and was still going at it. */
  private straddling(jobId: string, from: number): EventRow | undefined {
    const turn = this.db.get<EventRow>(
      "select * from job_events indexed by job_events_kind_idx where job_id = ? and kind = 'turn.started' and seq < ? order by seq desc limit 1",
      [jobId, from],
    );
    if (!turn?.turn_id) return undefined;
    const ended = this.db.get(
      "select 1 from job_events indexed by job_events_kind_idx where job_id = ? and kind = 'turn.ended' and turn_id = ? and seq < ? limit 1",
      [jobId, turn.turn_id, from],
    );
    return ended ? undefined : turn;
  }

  /** The totals of the turns before `from` (not the one still going at it) and of the usage reported before it. */
  earlier(jobId: string, from: number): JobHistoryTotals {
    const key = `${jobId}:${from}`;
    const cached = this.totals.get(key);
    if (cached) {
      this.totals.delete(key);
      this.totals.set(key, cached);
      return cached;
    }
    const totals: JobHistoryTotals = {
      turns: 0,
      workedMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsd: null,
    };
    if (from > 1) {
      const going = this.straddling(jobId, from)?.turn_id;
      const ends = new Map(
        this.db
          .all<{ turn_id: string; at: string }>(
            "select turn_id, at from job_events indexed by job_events_kind_idx where job_id = ? and kind = 'turn.ended' and seq < ?",
            [jobId, from],
          )
          .map((r) => [r.turn_id, r.at]),
      );
      for (const t of this.db.all<{ turn_id: string | null; at: string }>(
        "select turn_id, at from job_events indexed by job_events_kind_idx where job_id = ? and kind = 'turn.started' and seq < ?",
        [jobId, from],
      )) {
        if (!t.turn_id || t.turn_id === going) continue;
        totals.turns += 1;
        const end = ends.get(t.turn_id);
        if (end) totals.workedMs += Math.max(0, Date.parse(end) - Date.parse(t.at));
      }
      for (const u of this.db.all<{ data: string }>(
        "select data from job_events indexed by job_events_kind_idx where job_id = ? and kind = 'usage' and seq < ?",
        [jobId, from],
      )) {
        const d = JSON.parse(u.data) as Record<string, number | undefined>;
        totals.inputTokens += d.inputTokens ?? 0;
        totals.outputTokens += d.outputTokens ?? 0;
        totals.cachedInputTokens += d.cachedInputTokens ?? 0;
        if (d.costUsd !== undefined) totals.costUsd = (totals.costUsd ?? 0) + d.costUsd;
      }
    }
    this.totals.set(key, totals);
    if (this.totals.size > this.maxCached) {
      const oldest = this.totals.keys().next().value;
      if (oldest !== undefined) this.totals.delete(oldest);
    }
    return totals;
  }
}

/** Joins each run of one message's deltas into one event, with the run's last seq and id. */
export function joinDeltas(events: readonly JobEvent[]): JobEvent[] {
  const out: JobEvent[] = [];
  for (const e of events) {
    const prev = out.at(-1);
    if (
      prev &&
      (e.kind === "message.delta" || e.kind === "thinking.delta") &&
      prev.kind === e.kind &&
      prev.data.messageId === e.data.messageId
    ) {
      out[out.length - 1] = { ...e, data: { ...e.data, text: prev.data.text + e.data.text } } as JobEvent;
      continue;
    }
    out.push(e);
  }
  return out;
}

/** Keeps the start and the end of a long string, which say the most about a command's output or a file. */
function cut(text: string, limit = TRIM_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, TRIM_HEAD)}\n…\n${text.slice(-TRIM_TAIL)}`;
}

/** Shortens every long string inside a value (a tool's input), leaving its shape as it was. */
function cutDeep(value: unknown, changed: { yes: boolean }): unknown {
  if (typeof value === "string") {
    const next = cut(value);
    if (next !== value) changed.yes = true;
    return next;
  }
  if (Array.isArray(value)) return value.map((v) => cutDeep(v, changed));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutDeep(v, changed)]));
  }
  return value;
}

/**
 * The light form of one event: a tool's long input and output strings are cut, a diff side too long to show is left
 * out (a cut one would show a change that wasn't made), and an MCP result's large data is omitted. Marked `trimmed`
 * when anything changed, so the view offers to load the rest.
 */
export function lighten(event: JobEvent): JobEvent {
  const changed = { yes: false };
  let next: JobEvent = event;
  if (event.kind === "tool.started") {
    next = { ...event, data: { ...event.data, input: cutDeep(event.data.input, changed) } };
  } else if (event.kind === "tool.output" && event.data.text.length > TRIM_LIMIT) {
    next = { ...event, data: { ...event.data, text: cut(event.data.text) } };
    changed.yes = true;
  } else if (event.kind === "tool.ended") {
    const data = { ...event.data };
    if (data.diff) {
      data.diff = data.diff.map((d) => {
        const sides = (d.before?.length ?? 0) + (d.after?.length ?? 0);
        if (sides <= DIFF_LIMIT && (d.unified?.length ?? 0) <= DIFF_LIMIT) return d;
        changed.yes = true;
        const { before: _before, after: _after, ...rest } = d;
        const unified = d.unified === undefined ? undefined : cut(d.unified, DIFF_LIMIT);
        return sides <= DIFF_LIMIT
          ? { ...d, ...(unified === undefined ? {} : { unified }) }
          : { ...rest, ...(unified === undefined ? {} : { unified }) };
      });
    }
    if (data.result && JSON.stringify(data.result).length > MCP_LIMIT) {
      const capped = capMcpResult(data.result, MCP_LIMIT);
      data.result = {
        ...capped,
        content: capped.content.map((b) =>
          b.type === "text" && typeof b.text === "string" ? { ...b, text: cut(b.text) } : b,
        ),
      };
      changed.yes = true;
    }
    next = { ...event, data };
  }
  return changed.yes ? { ...next, trimmed: true } : event;
}
