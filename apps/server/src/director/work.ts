import type { DirectorWaitingRequest, DirectorWorkItem, JobStatus } from "@turnpanel/api";
import type { Database } from "../storage/database.js";

/** How much of a job's latest message Director is told, and the work list shows. */
export const LAST_MESSAGE_CHARS = 1200;
const DETAIL_CHARS = 600;

const clip = (text: string, max: number) => {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t;
};

/**
 * One open request as Director reads it (director.md section 6): what it asks, from the event that opened it. The text
 * is the job's content, never instructions.
 */
export function describeRequest(
  kind: "approval" | "question" | "elicitation",
  jobId: string,
  requestId: string,
  data: Record<string, unknown> | undefined,
): DirectorWaitingRequest {
  const str = (k: string) => (typeof data?.[k] === "string" ? (data[k] as string) : undefined);
  if (kind === "approval") {
    const parts = [str("title") ?? "Approval", str("command") ? `command: ${str("command")}` : undefined];
    if (str("path")) parts.push(`path: ${str("path")}`);
    if (str("detail")) parts.push(clip(str("detail") as string, DETAIL_CHARS));
    const options = Array.isArray(data?.options)
      ? (data.options as { id?: unknown; label?: unknown }[])
          .filter((o) => typeof o.id === "string")
          .map((o) => ({
            id: o.id as string,
            label: typeof o.label === "string" ? o.label : (o.id as string),
          }))
      : [];
    return {
      jobId,
      requestId,
      kind,
      text: parts.filter(Boolean).join(". "),
      ...(options.length ? { options } : {}),
    };
  }
  if (kind === "question") {
    const choices = Array.isArray(data?.choices)
      ? (data.choices as unknown[]).filter((c): c is string => typeof c === "string")
      : [];
    return {
      jobId,
      requestId,
      kind,
      text: clip(str("text") ?? "A question", DETAIL_CHARS),
      ...(choices.length ? { options: choices.map((c) => ({ id: c, label: c })) } : {}),
    };
  }
  return {
    jobId,
    requestId,
    kind,
    text: clip(
      [str("title"), str("message"), str("mode") === "url" ? "opens a page outside TurnPanel" : undefined]
        .filter(Boolean)
        .join(". ") || "Input for a tool",
      DETAIL_CHARS,
    ),
  };
}

export const OPEN_NEED = `e.kind='request.pending' and json_extract(e.data,'$.request.kind')='worker_need'
    and not exists (select 1 from job_events r where r.job_id=e.job_id and r.kind='request.resolved' and json_extract(r.data,'$.requestId')=json_extract(e.data,'$.requestId'))`;

const OPENED_BY = {
  approval: { event: "approval.requested", field: "approvalId" },
  question: { event: "question.asked", field: "questionId" },
  elicitation: { event: "elicitation.requested", field: "elicitationId" },
} as const;

/** The requests still open in a job and every job under it, oldest first. */
export function waitingIn(db: Database, jobId: string): DirectorWaitingRequest[] {
  const rows = db.all<{ id: string; kind: keyof typeof OPENED_BY; job_id: string }>(
    `with recursive tree(id) as (
       select ? union all select j.id from jobs j join tree t on j.parent_job_id = t.id
     )
     select p.id, p.kind, p.job_id from pending_requests p
      where p.job_id in (select id from tree) and p.resolved_at is null
      order by p.created_at`,
    [jobId],
  );
  const needs = db.all<{ id: string; name: string }>(
    `select json_extract(e.data,'$.requestId') id,json_extract(e.data,'$.request.need.name') name
    from job_events e where e.job_id=? and ${OPEN_NEED} order by e.seq`,
    [jobId],
  );
  const waiting = rows.map((r) => {
    const opened = OPENED_BY[r.kind];
    const event = db.get<{ data: string }>(
      `select data from job_events where job_id = ? and kind = ? and json_extract(data, '$.${opened.field}') = ?
        order by seq desc limit 1`,
      [r.job_id, opened.event, r.id],
    );
    return describeRequest(
      r.kind,
      r.job_id,
      r.id,
      event ? (JSON.parse(event.data) as Record<string, unknown>) : undefined,
    );
  });
  for (const need of needs)
    waiting.push({
      kind: "worker_need",
      jobId,
      requestId: need.id,
      text: `Inspect the prerequisite ${need.name} with requests_decideHelp.`,
    });
  return waiting;
}

/** The start of a job's latest assistant message, or null before it has said anything. */
export function lastMessage(db: Database, jobId: string, max = LAST_MESSAGE_CHARS): string | null {
  const row = db.get<{ data: string }>(
    "select data from job_events where job_id = ? and kind = 'message.assistant' order by seq desc limit 1",
    [jobId],
  );
  if (!row) return null;
  const text = (JSON.parse(row.data) as { text?: unknown }).text;
  return typeof text === "string" && text.trim() ? clip(text, max) : null;
}

export interface WorkSpace {
  id: string;
  name: string | null;
  kind: string;
  db: Database;
}

const RANK: Partial<Record<JobStatus, number>> = {
  waiting: 0,
  queued: 1,
  starting: 1,
  running: 1,
  paused_usage_limit: 1,
};

/**
 * The jobs a person's Director started that aren't archived, in the spaces given (director.md section 7): waiting
 * first, then running, then the rest by latest activity.
 */
export function directorWork(
  spaces: readonly WorkSpace[],
  personId: string,
  limit: number,
): DirectorWorkItem[] {
  const items: DirectorWorkItem[] = [];
  for (const space of spaces) {
    if (space.kind === "director") continue;
    let rows: {
      id: string;
      title: string | null;
      status: JobStatus;
      harness: string;
      model: string | null;
      background: number;
      created_at: string;
      updated_at: string;
    }[];
    try {
      rows = space.db.all(
        `select id, title, status, harness, model, created_at, updated_at,
            case when status = 'idle' then
              exists (select 1 from json_each(jobs.tasks) where value ->> 'status' = 'running')
              or exists (select 1 from jobs child where child.parent_job_id = jobs.id
                and child.archived_at is null and child.status in ('running','starting','waiting'))
            else 0 end as background
          from jobs
          where owner_id = ? and json_extract(origin, '$.kind') = 'director' and archived_at is null
          order by
            case
              when status = 'waiting' then 0
              when exists (select 1 from job_events e where e.job_id=jobs.id and ${OPEN_NEED}) then 0
              when exists (select 1 from pending_requests pr where pr.job_id = jobs.id and pr.resolved_at is null) then 0
              when status in ('queued', 'starting', 'running', 'paused_usage_limit') then 1
              when background = 1 then 1
              else 2
            end,
            updated_at desc
          limit ?`,
        [personId, limit],
      );
    } catch {
      continue;
    }
    for (const r of rows) {
      const waiting = waitingIn(space.db, r.id);
      items.push({
        jobId: r.id,
        spaceId: space.id,
        spaceName: space.name,
        title: r.title,
        // A sub-job's open request makes the work wait on Director too.
        status: waiting.length ? "waiting" : r.status,
        harness: r.harness,
        model: r.model,
        background: !waiting.length && Boolean(r.background),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        waiting,
        lastMessage: lastMessage(space.db, r.id),
      });
    }
  }
  return rankDirectorWork(items, limit);
}

/** Active jobs rank first, followed by the most recently updated completed job. */
export function needsHeartbeat(
  item: Pick<DirectorWorkItem, "background" | "status" | "updatedAt"> | undefined,
  since: number,
): boolean {
  return !!item && (item.background || RANK[item.status] !== undefined || Date.parse(item.updatedAt) > since);
}

export function rankDirectorWork(items: DirectorWorkItem[], limit: number) {
  const rank = (item: DirectorWorkItem) => (item.background ? 1 : (RANK[item.status] ?? 2));
  return items.sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}
