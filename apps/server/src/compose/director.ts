import type { AuditRecordInput, Principal, WorkspaceRole } from "@turnpanel/api";
import { directorGuidance } from "../agent/guidance.js";
import { DirectorService, type OpenConfirm } from "../director/service.js";
import { DirectorStore } from "../director/store.js";
import { registerDirectorTools } from "../director/tools.js";
import type { JobService } from "../jobs/job-service.js";
import type { NotificationService } from "../notifications/service.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { RequestService } from "../requests/request-service.js";
import { defaultResources, type SpaceRecord, type SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";

export interface DirectorParts {
  service: DirectorService;
  /** For the credential resolver (director.md section 3). */
  credentials: { current(personId: string, jobId: string): { spaceId: string } | null };
  /** For the space contexts: which job is a Director job, and what it is told. */
  launch: { isDirectorJob(spaceId: string, jobId: string): boolean; guidance(personId: string): string[] };
}

/** Each organization admin's Director (director.md): its store, service, tools and the hooks others need. */
export function composeDirector(o: {
  cluster: Database;
  registry: ToolRegistry;
  store: SpaceStore;
  nodeId: string;
  bringUp(space: SpaceRecord): Promise<void>;
  destroySpace(space: SpaceRecord): Promise<unknown>;
  space(spaceId: string): { db: Database; jobs: JobService };
  requests: Pick<RequestService, "decideOne">;
  workspaceRole(personId: string): WorkspaceRole | undefined;
  hostAccess(): boolean;
  organizationOn(): boolean;
  personName(personId: string): string;
  installed(spaceId: string, harness: string): boolean;
  notifications?: Pick<NotificationService, "send">;
  audit: { record(input: AuditRecordInput): unknown };
}): DirectorParts {
  const store = new DirectorStore(o.cluster);
  const service = new DirectorService({
    store,
    nodeId: o.nodeId,
    space: (id) => o.store.get(id),
    createSpace: (personId) =>
      o.store.create({
        name: "Director",
        homeNodeId: o.nodeId,
        createdBy: personId,
        resources: defaultResources(),
        networkPolicy: { mode: "open", extraPorts: [] },
        kind: "director",
        ownerPersonId: personId,
      }),
    bringUp: o.bringUp,
    destroySpace: o.destroySpace,
    jobs: (spaceId) => o.space(spaceId).jobs,
    workspaceRole: o.workspaceRole,
    hostAccess: o.hostAccess,
    organizationOn: o.organizationOn,
    personName: o.personName,
    installed: o.installed,
    openRequests: (spaceId, jobId) =>
      o
        .space(spaceId)
        .db.get<{ n: number }>(
          "select count(*) as n from pending_requests where job_id = ? and resolved_at is null",
          [jobId],
        )?.n ?? 0,
    openConfirms: (spaceId, jobId) => openConfirms(o.space(spaceId).db, jobId),
    closeConfirm: (spaceId, jobId, requestId, outcome, by) => {
      o.requests.decideOne(spaceId, jobId, requestId, outcome, by);
    },
    runConfirmed: ({ principal, requestId, tool, space, input }) =>
      o.registry.runConfirmed({
        principal,
        tool,
        input,
        ...(space ? { space } : {}),
        confirmRequestId: requestId,
      }),
    notify: (personId, kind, title, body) => {
      o.notifications?.send({
        to: [personId],
        kind,
        title,
        ...(body ? { body } : {}),
        link: { route: "/director" },
        source: { kind: "system" },
      });
    },
    audit: (personId, action, details) => {
      o.audit.record({
        actor: { type: "person", id: personId, via: "session" },
        action,
        outcome: "success",
        target: { type: "person", id: personId },
        ...(details ? { details } : {}),
      });
    },
  });
  registerDirectorTools(o.registry, service);
  return {
    service,
    credentials: { current: (personId, jobId) => service.current(personId, jobId) },
    launch: {
      isDirectorJob: (spaceId, jobId) => service.isDirectorJob(spaceId, jobId),
      guidance: (personId) => directorGuidance(o.personName(personId)),
    },
  };
}

/** The `director_confirm` requests still open in a job (job-events.md, `request.pending` with no `request.resolved`). */
export function openConfirms(db: Database, jobId: string): OpenConfirm[] {
  return db
    .all<{ data: string }>(
      `select e.data from job_events e
        where e.job_id = ? and e.kind = 'request.pending'
          and json_extract(e.data, '$.request.kind') = 'director_confirm'
          and not exists (
            select 1 from job_events r
             where r.job_id = e.job_id and r.kind = 'request.resolved'
               and json_extract(r.data, '$.requestId') = json_extract(e.data, '$.requestId'))
        order by e.seq`,
      [jobId],
    )
    .map((row) => {
      const data = JSON.parse(row.data) as {
        requestId: string;
        request: {
          tool: string;
          spaceId?: string;
          summary: string;
          input: unknown;
          inputHash: string;
        };
      };
      return {
        requestId: data.requestId,
        jobId,
        tool: data.request.tool,
        ...(data.request.spaceId ? { spaceId: data.request.spaceId } : {}),
        summary: data.request.summary,
        input: data.request.input,
        inputHash: data.request.inputHash,
      };
    });
}

/** The principal a Director's confirmed calls run as (director.md section 3). */
export type DirectorPrincipal = Principal & { caller: "director" };
