import {
  ApiError,
  type InboxTask,
  type InboxTaskCreator,
  type InboxTaskKind,
  type InboxTaskPriority,
  type InboxTaskStatus,
  newId,
} from "@turnpanel/api";
import type { Database, Params } from "../storage/database.js";

interface Row {
  id: string;
  person_id: string;
  title: string;
  description: string | null;
  kind: InboxTaskKind;
  status: InboxTaskStatus;
  priority: InboxTaskPriority;
  created_by: InboxTaskCreator;
  space_id: string | null;
  job_id: string | null;
  outcome_id: string | null;
  link_route: string | null;
  response: string | null;
  due_at: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

function toTask(r: Row): InboxTask {
  return {
    id: r.id,
    personId: r.person_id,
    title: r.title,
    description: r.description,
    kind: r.kind,
    status: r.status,
    priority: r.priority,
    createdBy: r.created_by,
    spaceId: r.space_id,
    jobId: r.job_id,
    outcomeId: r.outcome_id,
    linkRoute: r.link_route,
    response: r.response,
    dueAt: r.due_at,
    resolvedAt: r.resolved_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Persists each person's Inbox Kanban backlog (decisions, feedback, input, reviews and tasks)
 * in the cluster directory so it spans all spaces and nodes.
 */
export class InboxTaskStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  pending(personId: string, cursor = "") {
    return this.db.all<Pick<InboxTask, "id" | "kind" | "spaceId">>(
      `select id, kind, space_id as spaceId from inbox_tasks indexed by inbox_tasks_pending
       where person_id = ? and status = 'needs_action' and resolved_at is null and id > ?
       order by id limit 201`,
      [personId, cursor],
    );
  }

  list(
    personId: string,
    opts: {
      taskId?: string | undefined;
      status?: InboxTaskStatus | undefined;
      spaceId?: string | undefined;
      includeDone?: boolean;
      limit?: number;
    } = {},
  ): InboxTask[] {
    const where = ["person_id = ?"];
    const params: unknown[] = [personId];
    if (opts.taskId) {
      where.push("id = ?");
      params.push(opts.taskId);
    }
    if (opts.status) {
      where.push("status = ?");
      params.push(opts.status);
    } else if (opts.includeDone === false) {
      where.push("status != 'done'");
    }
    if (opts.spaceId) {
      where.push("space_id = ?");
      params.push(opts.spaceId);
    }
    params.push(opts.limit ?? 100);
    return this.db
      .all<Row>(
        `select * from inbox_tasks
         where ${where.join(" and ")}
         order by case status when 'needs_action' then 0 when 'in_progress' then 1 when 'backlog' then 2 else 3 end,
                  case priority when 'urgent' then 0 when 'normal' then 1 else 2 end,
                  updated_at desc
         limit ?`,
        params as Params,
      )
      .map(toTask);
  }

  get(personId: string, taskId: string): InboxTask {
    const row = this.db.get<Row>("select * from inbox_tasks where id = ? and person_id = ?", [
      taskId,
      personId,
    ]);
    if (!row) throw new ApiError("not_found", `There is no inbox task ${taskId}.`);
    return toTask(row);
  }

  create(
    personId: string,
    input: {
      title: string;
      description?: string | null | undefined;
      kind: InboxTaskKind;
      status?: InboxTaskStatus | undefined;
      priority: InboxTaskPriority;
      createdBy: InboxTaskCreator;
      spaceId?: string | null | undefined;
      jobId?: string | null | undefined;
      outcomeId?: string | null | undefined;
      linkRoute?: string | null | undefined;
      dueAt?: string | null | undefined;
    },
  ): InboxTask {
    const nowIso = this.clock().toISOString();
    const id = newId("inboxTask");
    const status: InboxTaskStatus =
      input.status ??
      (input.kind === "decision" || input.kind === "input" || input.priority === "urgent"
        ? "needs_action"
        : "backlog");
    const linkRoute =
      input.linkRoute ??
      (input.spaceId && input.jobId
        ? `/spaces/${input.spaceId}/jobs/${input.jobId}`
        : input.outcomeId
          ? "/director"
          : null);
    const resolvedAt = status === "done" ? nowIso : null;

    this.db.run(
      `insert into inbox_tasks (
         id, person_id, title, description, kind, status, priority, created_by,
         space_id, job_id, outcome_id, link_route, response, due_at, resolved_at, created_at, updated_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?, ?, ?)`,
      [
        id,
        personId,
        input.title,
        input.description ?? null,
        input.kind,
        status,
        input.priority,
        input.createdBy,
        input.spaceId ?? null,
        input.jobId ?? null,
        input.outcomeId ?? null,
        linkRoute,
        input.dueAt ?? null,
        resolvedAt,
        nowIso,
        nowIso,
      ],
    );
    return this.get(personId, id);
  }

  update(
    personId: string,
    taskId: string,
    patch: {
      title?: string | undefined;
      description?: string | null | undefined;
      kind?: InboxTaskKind | undefined;
      status?: InboxTaskStatus | undefined;
      priority?: InboxTaskPriority | undefined;
      spaceId?: string | null | undefined;
      jobId?: string | null | undefined;
      outcomeId?: string | null | undefined;
      linkRoute?: string | null | undefined;
      response?: string | null | undefined;
      dueAt?: string | null | undefined;
    },
  ): { previous: InboxTask; task: InboxTask } {
    const previous = this.get(personId, taskId);
    const nowIso = this.clock().toISOString();
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (col: string, val: unknown) => {
      sets.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.title !== undefined) set("title", patch.title);
    if (patch.description !== undefined) set("description", patch.description);
    if (patch.kind !== undefined) set("kind", patch.kind);
    if (patch.status !== undefined) {
      set("status", patch.status);
      set("resolved_at", patch.status === "done" ? (previous.resolvedAt ?? nowIso) : null);
    }
    if (patch.priority !== undefined) set("priority", patch.priority);
    if (patch.spaceId !== undefined) set("space_id", patch.spaceId);
    if (patch.jobId !== undefined) set("job_id", patch.jobId);
    if (patch.outcomeId !== undefined) set("outcome_id", patch.outcomeId);
    if (patch.linkRoute !== undefined) set("link_route", patch.linkRoute);
    if (patch.response !== undefined) set("response", patch.response);
    if (patch.dueAt !== undefined) set("due_at", patch.dueAt);
    set("updated_at", nowIso);
    values.push(taskId, personId);

    this.db.run(`update inbox_tasks set ${sets.join(", ")} where id = ? and person_id = ?`, values as Params);
    return { previous, task: this.get(personId, taskId) };
  }

  delete(personId: string, taskId: string): void {
    this.get(personId, taskId);
    this.db.run("delete from inbox_tasks where id = ? and person_id = ?", [taskId, personId]);
  }
}
