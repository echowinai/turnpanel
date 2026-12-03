import { posix } from "node:path";
import { ApiError, type Job, jobTools, type Principal } from "@turnpanel/api";
import type { Decision } from "../broker/broker.js";
import { copyTransferFile } from "../files/transfer-file.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { SpaceContext } from "../spaces/space-contexts.js";
import type { Hub } from "../stream/hub.js";

export interface JobMoveDeps {
  space(id: string): SpaceContext;
  info(id: string): { name: string; problem?: string } | undefined;
  folder(id: string): string;
  dir(id: string): string;
  mayStart(p: Principal, id: string): Decision;
  isAdmin(person: string, space: string): boolean;
  ownerMayStart(person: string, space: string): boolean;
  folders(from: string, jobs: Job[]): Promise<{ path: string; bytes: number }[]>;
  prepareTarget?(to: string, jobs: Job[]): Promise<void>;
  copyFolder(from: string, to: string, path: string): Promise<() => Promise<void>>;
  hub: Hub;
}

const busy = (job: Job) =>
  ["starting", "queued", "running", "waiting", "paused_usage_limit"].includes(job.status);

/** One transfer owner, shared by the UI and every API surface. */
export function registerJobMoves(registry: ToolRegistry, d: JobMoveDeps): void {
  const inspect = (p: Principal, from: string, jobId: string, to: string) => {
    if (!p.personId) throw new ApiError("forbidden", "Sign in to move a job.");
    if (from === to) throw new ApiError("invalid_input", "Choose another space.");
    const decision = d.mayStart(p, to);
    if (!decision.allowed) throw new ApiError(decision.code, decision.message);
    const source = d.info(from);
    const target = d.info(to);
    if (!source || !target) throw new ApiError("not_found", "That space is not available.");
    if (source.problem || target.problem)
      throw new ApiError("conflict", source.problem ?? target.problem ?? "Space unavailable.");
    const ctx = d.space(from);
    const jobs = ctx.jobs.moveTree(jobId);
    for (const job of jobs) {
      if (job.ownerId !== p.personId && !d.isAdmin(p.personId, from))
        throw new ApiError("forbidden", "Take over this job first, or ask a space admin to move it.");
      if (job.ownerId === "space" || job.createdBy.type === "automation" || job.origin?.kind === "app")
        throw new ApiError(
          "conflict",
          "Jobs started by apps or automations cannot be moved. Fork the conversation into a personal job first.",
        );
      if (ctx.db.get("select 1 from automation_runs where job_id = ? limit 1", [job.id]))
        throw new ApiError(
          "conflict",
          "Jobs linked to automation runs cannot be moved. Fork the conversation first.",
        );
      if (!d.ownerMayStart(job.ownerId, to))
        throw new ApiError("forbidden", "Every job owner must be able to create jobs in the target space.");
    }
    return { ctx, jobs, source, target };
  };

  registry.implement(jobTools.jobsMovePlan, async (input, ctx) => {
    const from = ctx.spaceId as string;
    const { jobs, source, target } = inspect(ctx.principal, from, input.jobId, input.targetSpaceId);
    return {
      sourceName: source.name,
      targetName: target.name,
      jobIds: jobs.map((j) => j.id),
      running: jobs.some(busy),
      folders: await d.folders(from, jobs),
      warnings: [
        "The conversation, history, pins, attachments and all helpers move together.",
        "Workspace files stay in the source unless you select folders to copy. The agent continues in the target space's /work; paths may differ.",
        "The harness starts a new session from the conversation on the next turn.",
        "Environment variables and secrets stay behind; the target space's settings apply.",
        "Integrations and GitHub connections stay behind; the target space's accounts apply.",
        "Browser tabs and sign-ins, port forwards and app links stay in the source space.",
        "Jobs started by apps or automations cannot be moved.",
      ],
    };
  });

  registry.implement(jobTools.jobsMove, async (input, ctx) => {
    const from = ctx.spaceId as string;
    const to = input.targetSpaceId;
    const checked = inspect(ctx.principal, from, input.jobId, to);
    const ids = checked.jobs.map((j) => j.id);
    return checked.ctx.jobs.reserveMove(ids, async () => {
      const choices = await d.folders(from, checked.jobs);
      const selected = [...new Set(input.copyFolders)];
      if (selected.some((p) => !choices.some((c) => c.path === p)))
        throw new ApiError("invalid_input", "Choose folders from the current move plan.");
      const undo: (() => Promise<void>)[] = [];
      const created: (() => void)[] = [];
      const source = checked.ctx.db;
      const target = d.space(to);
      try {
        await checked.ctx.jobs.prepareMove(ids);
        if (selected.length) await d.prepareTarget?.(to, checked.jobs);
        for (const path of selected) undo.push(await d.copyFolder(from, to, path));
        // Upload batches can be shared by messages. Copy just referenced attachments; keep source files
        // for other jobs. The target never overwrites a file, even when a batch id happens to collide.
        const files = new Set<string>();
        for (const id of ids) {
          for (const row of source.all<{ data: string }>(
            "select data from job_events where job_id = ? and kind = 'message.user'",
            [id],
          )) {
            const event = JSON.parse(row.data) as { attachments?: { path: string }[] };
            for (const a of event.attachments ?? []) {
              const path = posix.normalize(a.path);
              if (!path.startsWith("/space/.jobs/") || path !== a.path)
                throw new ApiError(
                  "conflict",
                  "This job has an attachment outside .jobs. Copy it into the job before moving.",
                );
              files.add(path.slice("/space/".length));
            }
          }
        }
        for (const path of files)
          created.push(
            await copyTransferFile(d.folder(from), d.folder(to), path, {
              shared: true,
              reuseIdentical: true,
            }),
          );
        for (const id of ids) {
          for (const blob of source.all<{ path: string }>("select path from job_blobs where job_id = ?", [
            id,
          ])) {
            if (!/^blobs\/[a-zA-Z0-9_-]+$/.test(blob.path))
              throw new ApiError("conflict", "Invalid output path.");
            created.push(await copyTransferFile(d.dir(from), d.dir(to), blob.path, { reuseIdentical: true }));
          }
        }
        // Recheck membership after asynchronous copying, before changing either database.
        inspect(ctx.principal, from, input.jobId, to);
        source.moveJobsTo(target.db, ids, () => {
          source.run("update incoming.jobs set parent_job_id = null where id = ?", [input.jobId]);
          for (const id of ids) {
            const workdir = checked.jobs.find((job) => job.id === id)?.workdir ?? "/work";
            source.run(
              "update incoming.jobs set harness_session = null, workdir = ?, tasks = null where id = ?",
              [
                selected.some((path) => workdir === path || workdir.startsWith(`${path}/`))
                  ? workdir
                  : "/work",
                id,
              ],
            );
            target.events.movedInTransaction(
              source,
              id,
              `This job was moved from space ${checked.source.name} to ${checked.target.name}; files from ${checked.source.name} aren't here unless copied.`,
            );
          }
        });
      } catch (error) {
        for (const remove of created.reverse()) remove();
        for (const rollback of undo.reverse()) await rollback();
        throw error;
      }
      for (const id of ids) {
        d.hub.publish(`space:${from}:jobs`, { type: "job.deleted", jobId: id });
        d.hub.publish(`space:${to}:jobs`, { type: "job.updated", job: target.jobs.get(id) });
      }
      for (const space of [from, to])
        ctx.audit({
          action: "job.moved",
          outcome: "success",
          target: { type: "job", id: input.jobId, space },
          context: { space },
          details: { from, to, jobs: ids.length },
        });
      return target.jobs.get(input.jobId);
    });
  });
}
