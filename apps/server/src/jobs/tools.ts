import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  type ActorRef,
  ApiError,
  type Attachment,
  fileTools,
  findHarness,
  HARNESS_CATALOGUE,
  type HarnessCommand,
  type harnessTools,
  isPersonalCaller,
  type Job,
  type JobOrigin,
  jobTools,
  ownHarnessOf,
  type PersonRef,
  type Principal,
  type spaceTools,
  type UserMessage,
} from "@turnpanel/api";
import { piAttachmentSnapshots } from "../harnesses/pi/attachment-snapshots.js";
import type { RequestAnswer } from "../harnesses/types.js";
import { chooseJobModel } from "../models/job-model.js";
import type { CallRequest, ToolRegistry } from "../registry/registry.js";
import type { JobEventStore } from "./event-store.js";
import { activityCursor } from "./job-search.js";
import { isSubagent, type JobService, type SharedMcpSelfTool } from "./job-service.js";
import { SPACE_OWNER } from "./space-owner.js";
import { modelIdFor, resolveSubAgent, usableEntries } from "./subagent-policy.js";

export interface JobsToolsDeps {
  /** The job service and event store of a space on this node. */
  space(spaceId: string): { jobs: JobService; events: JobEventStore };
  /** Whether a person may choose a permission mode other than the space's (space admins by default, harnesses.md §7). */
  /** Whether the person may choose a job's permission mode in the space: anyone who may start jobs there. */
  mayChangePermissionMode(personId: string, spaceId: string): boolean;
  /** Space admins may change any job's permission mode, not only their own. */
  isSpaceAdmin?(personId: string, spaceId: string): boolean;
  /**
   * Whether a person's Director may answer this request now (director.md §5): on jobs it started at once, on the
   * person's other jobs after a wait, never `forPerson` ones. Absent: Director may answer as its person may.
   */
  directorMayAnswer?(call: {
    principal: Principal;
    spaceId: string;
    job: Job;
    requestId: string;
    optionId?: string;
  }):
    | { allowed: true; startedByDirector?: boolean }
    | { allowed: false; code: "forbidden" | "conflict"; message: string };
  /**
   * What a person's Director may do about one permission mode of a job (director.md section 5.2). Absent: nothing,
   * so a server without the Director module never lets one change a mode.
   */
  directorMode?(call: { principal: Principal; spaceId: string; job: Job; mode: string }): {
    rule: jobTools.DirectorModeRule;
    why?: string;
  };
  /** A Director answered a request on a job it didn't start: its person is told (director.md section 5). */
  directorAnswered?(call: {
    personId: string;
    spaceId: string;
    job: Job;
    requestId: string;
    reason: string;
  }): void;
  /** A person's display name, for the transcript line a permission mode change leaves. */
  personName?(personId: string): string;
  /** Large tool outputs (blobs.get). */
  blobs?: import("./blobs.js").JobBlobs;
  /** The automation a run belongs to, so jobs a program starts are attributed to it. */
  automationOfRun?(spaceId: string, runId: string): string | undefined;
  /**
   * Runs a call the way every entry point does, so a space homed on another node is reached there. The
   * workspace tools (jobs.recent, jobs.search) use it to fan out; without it they call spaces on this node.
   */
  route?(req: CallRequest): Promise<unknown>;
  /** False when the space's memory settings keep agents (anyone but a person in the UI) out of its past jobs. */
  mayBeSearchedBy?(spaceId: string, principal: Principal): boolean;
  /**
   * The accounts a person would need to run a job they take over, that they haven't connected (jobs.md section 9).
   * Only ever about that person's own accounts: never says anything about the previous owner's. Without it,
   * nothing is reported missing.
   */
  takeOverAccounts?(personId: string, spaceId: string, job: Job): jobTools.TakeOverAccount[];
  /**
   * A working folder's own Claude Code commands (`.claude/commands`, harnesses.md section 10), read as the caller,
   * which Claude Code started with user settings only doesn't load itself. Without it, none are listed.
   */
  projectCommands?(principal: Principal, spaceId: string, workdir: string): Promise<HarnessCommand[]>;
  /** What a job may start sub-agents on (jobs.md section 3). Without it, jobs are not limited. */
  subAgents?: {
    /** The space's allow list; null is every installed harness and model. */
    canInstall?(principal: Principal, spaceId: string, harness: string): boolean;
    allowList(spaceId: string): spaceTools.SubAgentHarness[] | null;
    /** Installed harness ids with their labels (pi is always among them). */
    installed(spaceId: string): { id: string; label: string }[];
    defaultHarnessModel(spaceId: string): { harness: string; model: string | null };
    /** The models known for a harness: a TurnPanel model for pi, else the harness's own. */
    models(spaceId: string, harness: string, principal: Principal): Promise<{ id: string; name: string }[]>;
  };
}

/**
 * A sub-agent on a harness that takes any model (Pi) must name one the space has, or nothing starts (jobs.md
 * section 3, Sub-jobs): the job hears at once, where its own start would only fail in the background. The refusal
 * names the vendor's own harness when there is one, since that is where such a model belongs.
 */
async function checkSubAgentModel(
  sub: NonNullable<JobsToolsDeps["subAgents"]>,
  spaceId: string,
  principal: Principal,
  pick: { harness?: string; model?: string },
): Promise<void> {
  const harnessId = pick.harness ?? sub.defaultHarnessModel(spaceId).harness;
  const model = pick.model;
  const harness = findHarness(harnessId);
  if (!model || !harness?.capabilities.anyModel) return;
  // When the list can't be read, the job service's own check at start still applies.
  const known = await sub.models(spaceId, harnessId, principal).catch(() => undefined);
  if (!known) return;
  const items = known.map((m) => ({ id: m.id, kind: "provider" as const }));
  if (chooseJobModel(model, items).kind !== "missing") return;
  const own = ownHarnessOf(model);
  const installed = own && sub.installed(spaceId).some((h) => h.id === own.id);
  const instead = !own
    ? "Pick a model from jobs_subAgentOptions, or ask the person to add this one in the space's model settings."
    : installed
      ? `It's a ${own.ownModels?.name} model: start the sub-agent on ${own.label} instead (harness "${own.id}", with a model from jobs_subAgentOptions), which runs it on the person's own sign-in.`
      : `It's a ${own.ownModels?.name} model, and ${own.label} runs those on the person's own sign-in, but it isn't installed in this space. Ask the person to install ${own.label} and sign in on the Tools page (you can't install it yourself), or pick a model from jobs_subAgentOptions.`;
  throw new ApiError(
    "invalid_input",
    `The model ${model} isn't set up for ${harness.label} in this space, so the sub-agent wasn't started. ${instead}`,
  );
}

/** The deepest a search can be paged: each space is asked for offset + limit + 1 hits. */
const MAX_SEARCH_DEPTH = 1000;

const ATTACHMENT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".html": "text/html",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
};

function guessAttachmentMime(name: string): string {
  const ext = posix.extname(name).toLowerCase();
  return ATTACHMENT_MIME[ext] ?? "application/octet-stream";
}

function safeAttachmentName(raw: string): string {
  const base = posix.basename(raw).replace(/[/\\]/g, "_").trim();
  return !base || base === "." || base === ".." ? "file" : base;
}

function isUploadBatchPath(path: string): boolean {
  const normalized = posix.normalize(path);
  return normalized === path && /^\/space\/\.jobs\/uploads\/[^/]+\/[^/]+$/.test(normalized);
}

/** Who a job or turn is attributed to (job-events.md, references). */
export function actorRefOf(p: Principal): ActorRef {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  if (p.caller === "key" && p.keyId) return { type: "key", id: p.keyId, personId: p.personId };
  return { type: "person", id: p.personId };
}

function personRefOf(p: Principal): PersonRef {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return { type: "person", id: p.personId };
}

export function registerJobTools(registry: ToolRegistry, deps: JobsToolsDeps): void {
  const space = (id: string | undefined) => deps.space(id as string);

  /**
   * Who a call is attributed to. A job or run that acts as the space has no person (automations.md §4): what it
   * starts is owned by the space, and credited to the automation or to the job that is doing the starting.
   */
  const actorOf = (p: Principal, spaceId: string | undefined): ActorRef => {
    if (p.personId) return actorRefOf(p);
    if (p.runId) {
      const automation = spaceId ? deps.automationOfRun?.(spaceId, p.runId) : undefined;
      return { type: "automation", id: automation ?? p.runId };
    }
    if (p.jobId && spaceId) return space(spaceId).jobs.get(p.jobId).createdBy;
    throw new ApiError("unauthenticated", "Sign in first.");
  };

  /** The job's owner, or a space admin when the space itself owns it (an automation that runs as the space). */
  const isOwner = (p: Principal, spaceId: string | undefined, job: Job): boolean => {
    if (p.caller === "node" || p.caller === "system") return true;
    if (p.caller === "job" && p.jobId) {
      // A job token acts on its own job and its sub-jobs (jobs.md section 3), however deep.
      const jobs = space(spaceId).jobs;
      let cur: Job | undefined = job;
      for (let hops = 0; cur && hops < 32; hops += 1) {
        if (cur.id === p.jobId) return true;
        cur = cur.parentJobId ? jobs.get(cur.parentJobId) : undefined;
      }
      return false;
    }
    if (p.caller === "run" && p.runId && !p.service) {
      const automation = spaceId ? deps.automationOfRun?.(spaceId, p.runId) : undefined;
      if (job.createdBy.type === "automation" && job.createdBy.id === (automation ?? p.runId)) return true;
      if (job.ownerId === SPACE_OWNER) return true;
    }
    if (!p.personId) return false;
    if (job.ownerId === SPACE_OWNER) return Boolean(deps.isSpaceAdmin?.(p.personId, spaceId as string));
    return job.ownerId === p.personId;
  };

  const ownerName = (job: Job): string =>
    job.ownerId === SPACE_OWNER ? "the space" : (deps.personName?.(job.ownerId) ?? "someone else");

  /**
   * A job token's "this job" tools share the parent credential with harness sub-agents (ticket #116). When the call
   * names the token's own job, rebind it to the calling sub-agent (or refuse) so the parent is never the target.
   */
  const bindSharedMcpJob = (
    p: Principal,
    spaceId: string | undefined,
    jobId: string,
    tool: SharedMcpSelfTool,
    input?: Record<string, unknown>,
  ): string => {
    if (p.caller !== "job" || !p.jobId || jobId !== p.jobId) return jobId;
    const caller = space(spaceId).jobs.resolveSharedMcpCaller(p.jobId, tool, input);
    if ("ignored" in caller)
      throw new ApiError(
        "conflict",
        `${caller.ignored} To act on a sub-agent's own job, pass that job's id as jobId (jobs.list with parentJobId lists them); to act on the parent job, call again once its sub-agents finish.`,
      );
    return caller.jobId;
  };

  /** Replying to or changing a job is its owner's alone (jobs.md section 9); everyone else reads or forks it. */
  const requireOwner = (p: Principal, spaceId: string | undefined, jobId: string, what: string): Job => {
    const job = space(spaceId).jobs.get(jobId);
    if (!isOwner(p, spaceId, job)) {
      throw new ApiError(
        "forbidden",
        job.ownerId === SPACE_OWNER
          ? `This job runs as the space, so only a space admin can ${what}. Fork it to continue it yourself.`
          : `Only ${ownerName(job)} started this job, so only they can ${what}. Fork it to continue it yourself.`,
      );
    }
    return job;
  };

  /** Housekeeping (stop, rename, archive, delete): the owner, or a space admin as a safety valve. */
  const requireOwnerOrAdmin = (
    p: Principal,
    spaceId: string | undefined,
    jobId: string,
    what: string,
  ): Job => {
    const job = space(spaceId).jobs.get(jobId);
    if (isOwner(p, spaceId, job)) return job;
    if (p.personId && deps.isSpaceAdmin?.(p.personId, spaceId as string)) return job;
    throw new ApiError(
      "forbidden",
      `Only ${ownerName(job)}, who started this job, or a space admin can ${what}.`,
    );
  };

  registry.implement(jobTools.jobsList, (input, ctx) => space(ctx.spaceId).jobs.list(input));

  registry.implement(jobTools.jobsActivity, (input, ctx) => space(ctx.spaceId).jobs.recent(input));

  registry.implement(jobTools.jobsFind, (input, ctx) => ({
    items:
      deps.mayBeSearchedBy && !deps.mayBeSearchedBy(ctx.spaceId as string, ctx.principal)
        ? []
        : space(ctx.spaceId).jobs.search(input.query, input.limit),
  }));

  // The workspace tools only ask which spaces the caller can read (spaces.list, filtered by the broker and the
  // credential) and call the per-space tools above, so the broker decides access to each space again and
  // handlers never look at roles. A space that can't answer (its node is away) is left out of a fan-out.
  const inSpace = (
    ctx: { principal: Principal; requestId: string },
    tool: string,
    spaceId: string,
    input: unknown,
  ) =>
    deps.route
      ? deps.route({ principal: ctx.principal, tool, space: spaceId, input, requestId: ctx.requestId })
      : undefined;
  const readableSpaces = async (ctx: {
    call(name: string, input: unknown, spaceId?: string): Promise<unknown>;
  }): Promise<string[]> => {
    const { items } = (await ctx.call("spaces.list", {})) as { items: { id: string }[] };
    return items.map((s) => s.id);
  };

  registry.implement(jobTools.jobsRecent, async (input, ctx) => {
    const spaces = await readableSpaces(ctx);
    const asked = { includeArchived: input.includeArchived, cursor: input.cursor, limit: input.limit };
    const answers = await Promise.allSettled(
      spaces.map(
        (id) =>
          (inSpace(ctx, "jobs.activity", id, asked) ?? ctx.call("jobs.activity", asked, id)) as Promise<{
            items: Job[];
            next: string | null;
          }>,
      ),
    );
    const pages = answers.flatMap((a) => (a.status === "fulfilled" ? [a.value] : []));
    const merged = pages
      .flatMap((p) => p.items)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    const items = merged.slice(0, input.limit);
    const last = items.at(-1);
    const more = merged.length > input.limit || pages.some((p) => p.next !== null);
    return { items, next: more && last ? activityCursor(last) : null };
  });

  registry.implement(jobTools.jobsSearch, async (input, ctx) => {
    const offset = input.cursor === undefined ? 0 : Number(input.cursor);
    if (!Number.isInteger(offset) || offset < 0) {
      throw new ApiError("invalid_input", "That cursor isn't valid. Start the search again.");
    }
    const depth = offset + input.limit + 1;
    if (depth > MAX_SEARCH_DEPTH) {
      throw new ApiError(
        "invalid_input",
        "That is as far into the results as a search goes. Narrow the search.",
      );
    }
    // spaceId, when given, was already checked by the broker (spaceFrom), so an unreadable space never gets here.
    const spaces = input.spaceId ? [input.spaceId] : await readableSpaces(ctx);
    const asked = { query: input.query, limit: depth };
    const answers = await Promise.allSettled(
      spaces.map(
        (id) =>
          (inSpace(ctx, "jobs.find", id, asked) ?? ctx.call("jobs.find", asked, id)) as Promise<{
            items: jobTools.JobSearchHit[];
          }>,
      ),
    );
    if (input.spaceId && answers[0]?.status === "rejected") throw answers[0].reason;
    const merged = answers
      .flatMap((a) => (a.status === "fulfilled" ? a.value.items : []))
      .sort(
        (a, b) =>
          a.rank - b.rank ||
          b.job.updatedAt.localeCompare(a.job.updatedAt) ||
          b.job.id.localeCompare(a.job.id),
      );
    return {
      items: merged.slice(offset, offset + input.limit),
      next: merged.length > offset + input.limit ? String(offset + input.limit) : null,
    };
  });

  registry.implement(jobTools.jobsGet, (input, ctx) => {
    const s = space(ctx.spaceId);
    const job = s.jobs.get(input.jobId);
    if (input.latest || input.beforeSeq !== undefined) {
      if (input.afterSeq > 0) {
        throw new ApiError("invalid_input", "Read after afterSeq or before beforeSeq (or latest), not both.");
      }
      const before = input.latest ? undefined : input.beforeSeq;
      if (input.light) {
        const page = s.events.pages.before(input.jobId, before, input.limit);
        return { job, ...page, more: page.to < job.lastSeq };
      }
      // The plain form, newest last, for a caller that reads backwards without the view's light form.
      const end = Math.min(before ?? job.lastSeq + 1, job.lastSeq + 1);
      const from = Math.max(1, end - input.limit);
      const { events } = s.events.read(input.jobId, from - 1, end - from);
      return { job, events, more: end <= job.lastSeq, from, to: end - 1, older: from > 1 };
    }
    if (input.light) {
      const page = s.events.pages.after(input.jobId, input.afterSeq, input.limit);
      return { job, events: page.events, more: page.more, to: page.to };
    }
    const { events, more } = s.events.read(input.jobId, input.afterSeq, input.limit);
    return { job, events, more };
  });

  /**
   * The rule for choosing a permission mode other than the space's (harnesses.md §7): a person (never a job or
   * run token, so a job can't widen its own permissions) who may start jobs in the space. A running job's mode
   * is its owner's to change, or a space admin's.
   */
  const mayChooseMode = (p: Principal, spaceId: string | undefined): boolean =>
    p.caller !== "job" &&
    p.caller !== "run" &&
    !p.service &&
    Boolean(p.personId && deps.mayChangePermissionMode(p.personId, spaceId as string));

  /** What a Director may do about one mode of a job; the space's own rule on who may choose modes comes first. */
  const directorMode = (principal: Principal, spaceId: string, job: Job, mode: string) =>
    mayChooseMode(principal, spaceId)
      ? (deps.directorMode?.({ principal, spaceId, job, mode }) ?? {
          rule: "person" as const,
          why: "Director can't change permission modes here.",
        })
      : { rule: "person" as const, why: "The person can't choose the permission mode in this space." };

  const dispatch = (req: CallRequest): Promise<unknown> =>
    deps.route ? deps.route(req) : registry.call(req);

  /**
   * Resolves and stages any cross-space attachments into the target space through `files.transfer`,
   * reusing identical staged files and deduplicating attachment paths so no duplicate copies are created.
   */
  const stageMessage = async (
    principal: Principal,
    targetSpaceId: string,
    message: jobTools.JobMessageInput,
    harness: string | undefined,
    jobId?: string,
  ): Promise<UserMessage> => {
    if (message.attachments.length === 0) return { text: message.text, attachments: [] };
    const isPiImagePath = (path: string, mime: string) =>
      harness === "pi" &&
      mime.startsWith("image/") &&
      (isUploadBatchPath(path) ||
        (jobId &&
          posix.normalize(path) === path &&
          posix.dirname(path) === `/space/.jobs/${jobId}/attachments`));
    const staged: Attachment[] = [];
    const seen = new Set<string>();
    for (const att of message.attachments) {
      const normalizedPath = posix.normalize(att.path);
      let fromSpace = att.fromSpace;
      if (
        !fromSpace &&
        principal.caller === "director" &&
        principal.directorSpaceId &&
        principal.directorSpaceId !== targetSpaceId &&
        isUploadBatchPath(att.path)
      ) {
        const targetLoc = (await dispatch({
          principal,
          tool: "files.resolve",
          space: targetSpaceId,
          input: { path: att.path },
        }).catch(() => undefined)) as { kind?: string } | undefined;
        if (targetLoc?.kind === "missing") {
          const dirLoc = (await dispatch({
            principal,
            tool: "files.resolve",
            space: principal.directorSpaceId,
            input: { path: att.path },
          }).catch(() => undefined)) as { kind?: string } | undefined;
          if (dirLoc?.kind === "file") fromSpace = principal.directorSpaceId;
        }
      }

      let resolved: Attachment;
      if (fromSpace && fromSpace !== targetSpaceId) {
        const fileName = safeAttachmentName(att.name ?? posix.basename(normalizedPath));
        const slot = createHash("sha256")
          .update(`${fromSpace}\0${normalizedPath}`)
          .digest("hex")
          .slice(0, 12);
        const preferred = isUploadBatchPath(att.path)
          ? att.path
          : `/space/.jobs/uploads/shared-${slot}/${fileName}`;
        let transferred: { to: string; size: number };
        try {
          transferred = (await dispatch({
            principal,
            tool: "files.transfer",
            space: fromSpace,
            input: {
              from: att.path,
              to: preferred,
              operation: "copy",
              toSpace: targetSpaceId,
              makeDirs: true,
              reuseIdentical: true,
            },
          })) as { to: string; size: number };
        } catch (error) {
          if (!(error instanceof ApiError) || error.code !== "conflict") throw error;
          const unique = `/space/.jobs/uploads/${randomUUID().slice(0, 12)}/${fileName}`;
          transferred = (await dispatch({
            principal,
            tool: "files.transfer",
            space: fromSpace,
            input: {
              from: att.path,
              to: unique,
              operation: "copy",
              toSpace: targetSpaceId,
              makeDirs: true,
              reuseIdentical: false,
            },
          })) as { to: string; size: number };
        }
        const name = att.name ?? posix.basename(transferred.to);
        resolved = {
          name,
          mime: att.mime ?? guessAttachmentMime(name),
          bytes: transferred.size,
          path: transferred.to,
        };
      } else {
        const name = att.name ?? posix.basename(normalizedPath);
        const mime = att.mime ?? guessAttachmentMime(name);
        let bytes = att.bytes;
        // The snapshot verifies a Pi image in a single bounded read, including its actual size.
        if (bytes === undefined && !isPiImagePath(att.path, mime)) {
          const probe = (await dispatch({
            principal,
            tool: "files.read",
            space: targetSpaceId,
            input: { path: att.path, offset: 0, length: 1 },
          }).catch((error) => {
            // Isolated job-tool unit tests may not register file tools.
            if (error instanceof ApiError && error.code === "unavailable") return undefined;
            throw error;
          })) as { size?: number } | undefined;
          bytes = probe?.size ?? 0;
        }
        resolved = {
          name,
          mime,
          bytes: bytes ?? 0,
          path: att.path,
        };
      }

      if (!seen.has(resolved.path)) {
        seen.add(resolved.path);
        staged.push(resolved);
        if (isPiImagePath(resolved.path, resolved.mime) && resolved.bytes <= fileTools.FILE_READ_MAX_BYTES) {
          // A denied or unavailable snapshot leaves the normal named attachment.
          const read = (await registry
            .call({
              principal,
              tool: "files.read",
              space: targetSpaceId,
              input: { path: resolved.path, offset: 0, attachmentSnapshot: true },
            })
            .catch(() => undefined)) as
            | { content: string; encoding: "utf8" | "base64"; size: number; more: boolean }
            | undefined;
          if (
            read &&
            !read.more &&
            (read.size === resolved.bytes ||
              (att.bytes === undefined && (!fromSpace || fromSpace === targetSpaceId))) &&
            read.size <= fileTools.FILE_READ_MAX_BYTES
          ) {
            const bytes = Buffer.from(read.content, read.encoding);
            if (bytes.length === read.size) {
              resolved.bytes = read.size;
              piAttachmentSnapshots.set(resolved, bytes);
            }
          }
        }
      }
    }
    return { text: message.text, attachments: staged };
  };

  registry.implement(jobTools.jobsStart, async (input, ctx) => {
    const p = ctx.principal;
    if (p.caller === "director" && ctx.spaceId === p.directorSpaceId) {
      throw new ApiError(
        "invalid_input",
        "Choose a project space from spaces.list or create one with spaces.create. Pass its id as space to jobs.start.",
      );
    }
    const personId = p.personId ?? SPACE_OWNER;
    if (input.permissionMode && !mayChooseMode(p, ctx.spaceId)) {
      throw new ApiError(
        "forbidden",
        "You can't choose the permission mode in this space. Ask a space admin.",
      );
    }
    // A job token records the actual caller as parent, including at arbitrary depth. Starting a helper never acts
    // on the caller's own job, so an unidentified caller is not refused (ticket #138): the explicit parentJobId when
    // it is in the token's tree, else the token's job, marked as spawned by an unknown conversation.
    let parentJobId = p.caller === "job" ? p.jobId : input.parentJobId;
    let spawnedBy: "unknown" | undefined;
    if (p.caller === "job" && p.jobId) {
      const jobs = space(ctx.spaceId).jobs;
      const caller = jobs.resolveSharedMcpCaller(p.jobId, "jobs.start", input);
      if ("jobId" in caller) parentJobId = caller.jobId;
      else if (input.parentJobId && jobs.inJobTree(p.jobId, input.parentJobId))
        parentJobId = input.parentJobId;
      else {
        parentJobId = p.jobId;
        spawnedBy = "unknown";
      }
    }
    if (input.parentJobId && p.caller !== "job")
      requireOwner(p, ctx.spaceId, input.parentJobId, "start sub-jobs under it");
    // A job starting a sub-agent is held to the space's allow list; people and programs are not.
    const sub = deps.subAgents;
    // A model the job named by its name ("Fable 5.2") starts on its id, before the allow list compares ids.
    const model =
      p.caller === "job" && sub && input.model
        ? ((await sub
            .models(
              ctx.spaceId as string,
              input.harness ?? sub.defaultHarnessModel(ctx.spaceId as string).harness,
              p,
            )
            .then((known) => modelIdFor(input.model as string, known))
            .catch(() => undefined)) ?? input.model)
        : input.model;
    const pick =
      p.caller === "job" && sub
        ? resolveSubAgent(
            {
              allow: sub.allowList(ctx.spaceId as string),
              installed: sub.installed(ctx.spaceId as string).map((h) => h.id),
              fallback: sub.defaultHarnessModel(ctx.spaceId as string),
            },
            { harness: input.harness, model },
          )
        : { harness: input.harness, model };
    if (p.caller === "job" && sub) await checkSubAgentModel(sub, ctx.spaceId as string, p, pick);
    if (p.caller === "director" && input.harness && findHarness(input.harness)) {
      const prepared = (await ctx.call("harnesses.prepare", {
        harness: input.harness,
        model: input.model,
      })) as harnessTools.PreparedHarness;
      if (prepared.status !== "ready")
        throw new ApiError(prepared.status === "denied" ? "forbidden" : "conflict", prepared.next, {
          preparation: prepared,
        });
      pick.model = prepared.model ?? undefined;
    }
    // Answered once the message is recorded: the job shows its harness starting, and a failure to start there.
    // The origin is the caller's, never the request's: an app's page or program is an app principal.
    const origin: JobOrigin | undefined =
      p.caller === "app" && p.appId
        ? { kind: "app", appId: p.appId }
        : p.caller === "director" && p.jobId
          ? { kind: "director", directorJobId: p.jobId }
          : undefined;
    const message = await stageMessage(
      p,
      ctx.spaceId as string,
      input.message,
      pick.harness ?? sub?.defaultHarnessModel(ctx.spaceId as string).harness,
    );
    const job = await space(ctx.spaceId).jobs.start(
      {
        ...input,
        ...pick,
        message,
        parentJobId,
        ...(spawnedBy ? { spawnedBy } : {}),
        owner: personId,
        createdBy: actorOf(p, ctx.spaceId),
        ...(origin ? { origin } : {}),
      },
      { background: true },
    );
    ctx.audit({
      action: "job.started",
      outcome: "success",
      target: { type: "job", id: job.id, name: job.title, space: job.spaceId },
      context: { job: job.id },
      details: {
        harness: job.harness,
        model: job.model,
        permissionMode: job.permissionMode,
        ...(spawnedBy ? { spawnedBy } : {}),
      },
    });
    if (input.permissionMode) {
      ctx.audit({
        action: "job.harness_permission_changed",
        outcome: "success",
        target: { type: "job", id: job.id, space: job.spaceId },
        details: { permissionMode: input.permissionMode },
      });
    }
    return job;
  });

  registry.implement(jobTools.jobsSubAgentOptions, async (_input, ctx) => {
    const sub = deps.subAgents;
    const spaceId = ctx.spaceId as string;
    if (!sub) return { unrestricted: true, default: null, harnesses: [], notInstalled: [] };
    const installed = sub.installed(spaceId);
    const allow = isPersonalCaller(ctx.principal) ? null : sub.allowList(spaceId);
    const fallback = sub.defaultHarnessModel(spaceId);
    const entries = usableEntries({ allow, installed: installed.map((h) => h.id), fallback });
    const harnesses = await Promise.all(
      installed
        .filter((h) => !entries || entries.some((e) => e.harness === h.id))
        .map(async (h) => {
          const known = await sub.models(spaceId, h.id, ctx.principal).catch(() => []);
          const rule = entries?.find((e) => e.harness === h.id)?.models ?? "all";
          const models =
            rule === "all" ? known : rule.map((id) => known.find((m) => m.id === id) ?? { id, name: id });
          return { harness: h.id, label: h.label, allModels: rule === "all", models };
        }),
    );
    const have = new Set(installed.map((h) => h.id));
    const notInstalled = HARNESS_CATALOGUE.filter((h) => !have.has(h.id)).map((h) => ({
      harness: h.id,
      label: h.label,
      next:
        allow && !allow.some((e) => e.harness === h.id)
          ? ("blocked" as const)
          : sub.canInstall?.(ctx.principal, spaceId, h.id)
            ? ("prepare" as const)
            : ("ask_admin" as const),
      ...(h.ownModels ? { ownModels: h.ownModels.name } : {}),
    }));
    if (harnesses.length === 0)
      return { unrestricted: allow === null, default: null, harnesses, notInstalled };
    const pick = resolveSubAgent({ allow, installed: installed.map((h) => h.id), fallback }, {});
    const chosen = pick.harness ? { harness: pick.harness, model: pick.model ?? null } : fallback;
    return {
      unrestricted: allow === null,
      default: chosen,
      harnesses,
      notInstalled,
    };
  });

  registry.implement(jobTools.jobsSend, async (input, ctx) => {
    const job = requireOwner(ctx.principal, ctx.spaceId, input.jobId, "reply");
    const message = await stageMessage(
      ctx.principal,
      ctx.spaceId as string,
      input.message,
      job.harness,
      job.id,
    );
    const delivered = await space(ctx.spaceId).jobs.send(
      input.jobId,
      message,
      actorOf(ctx.principal, ctx.spaceId),
      { background: true },
    );
    ctx.audit({
      action: "job.message_sent",
      outcome: "success",
      target: { type: "job", id: input.jobId },
      details: { delivered },
    });
    return { delivered };
  });

  registry.implement(jobTools.jobsResume, async (input, ctx) => {
    requireOwner(ctx.principal, ctx.spaceId, input.jobId, "resume it");
    await space(ctx.spaceId).jobs.resumeUsage(input.jobId, actorOf(ctx.principal, ctx.spaceId));
    return { ok: true as const };
  });

  registry.implement(jobTools.jobsStop, async (input, ctx) => {
    const jobId = bindSharedMcpJob(ctx.principal, ctx.spaceId, input.jobId, "jobs.stop", input);
    requireOwnerOrAdmin(ctx.principal, ctx.spaceId, jobId, "stop it");
    await space(ctx.spaceId).jobs.stop(jobId);
    ctx.audit({ action: "job.stopped", outcome: "success", target: { type: "job", id: jobId } });
    return { ok: true as const };
  });

  registry.implement(jobTools.jobsStopTask, async (input, ctx) => {
    const jobId = bindSharedMcpJob(ctx.principal, ctx.spaceId, input.jobId, "jobs.stopTask", input);
    requireOwnerOrAdmin(ctx.principal, ctx.spaceId, jobId, "stop its tasks");
    await space(ctx.spaceId).jobs.stopTask(jobId, input.taskId);
    ctx.audit({
      action: "job.task_stopped",
      outcome: "success",
      target: { type: "job", id: jobId },
      details: { taskId: input.taskId },
    });
    return { ok: true as const };
  });

  registry.implement(jobTools.jobsArchive, async (input, ctx) => {
    const jobs = space(ctx.spaceId).jobs;
    const ids =
      input.jobIds ??
      (input.jobId
        ? [input.jobId]
        : jobs
            .list({
              includeArchived: true,
              includeSuperseded: true,
              parentJobId: input.supersededUnder,
              limit: 100000,
            })
            .items.filter((j) => j.status === "superseded")
            .map((j) => j.id));
    const unique = [
      ...new Set(ids.map((id) => bindSharedMcpJob(ctx.principal, ctx.spaceId, id, "jobs.archive", input))),
    ];
    if (!unique.length) throw new ApiError("not_found", "No matching jobs to archive.");
    // Check the whole selection before changing any job.
    for (const id of unique) requireOwnerOrAdmin(ctx.principal, ctx.spaceId, id, "archive it");
    let first: Awaited<ReturnType<typeof jobs.archive>> | undefined;
    for (const id of unique) {
      const job = await jobs.archive(id, actorRefOf(ctx.principal), input.restore);
      first ??= job;
      ctx.audit({
        action: "job.archived",
        outcome: "success",
        target: { type: "job", id },
        details: { restore: input.restore },
      });
    }
    if (!first) throw new ApiError("not_found", "No matching jobs to archive.");
    return { ...first, affectedJobIds: unique };
  });

  registry.implement(jobTools.jobsRespond, async (input, ctx) => {
    if (!input.optionId && input.answer === undefined && !input.action) {
      throw new ApiError(
        "invalid_input",
        "Give an optionId for an approval, an answer for a question, or an action for an elicitation.",
      );
    }
    const feedback = input.optionId ? input.answer?.trim() : undefined;
    const answer: RequestAnswer = input.action
      ? { kind: "elicitation", action: input.action, ...(input.content ? { content: input.content } : {}) }
      : input.optionId
        ? { kind: "approval", optionId: input.optionId, ...(feedback ? { feedback } : {}) }
        : { kind: "question", answer: input.answer as string };
    const job = requireOwner(ctx.principal, ctx.spaceId, input.jobId, "answer its approvals and questions");
    if (space(ctx.spaceId).jobs.pendingRequest(input.jobId, input.requestId)?.data?.server === "desktop") {
      const { caller, personId } = ctx.principal;
      const oneTurn =
        caller === "director" &&
        deps.directorMayAnswer &&
        answer.kind === "elicitation" &&
        (answer.action !== "accept" ||
          (answer.content?.allow === true && (answer.content.rememberForJob ?? false) === false));
      if (job.ownerId !== personId || (caller !== "session" && !oneTurn))
        throw new ApiError(
          "forbidden",
          "Only the signed-in owner can share for the whole job. Their Director may approve one turn with allow set to true.",
          caller === "director" ? { reason: "director_never" } : undefined,
        );
    }
    let director: { jobId: string; reason: string } | undefined;
    let directorStarted = false;
    if (ctx.principal.caller === "director") {
      const reason = input.reason?.trim();
      if (!reason)
        throw new ApiError(
          "invalid_input",
          "Say why in one sentence (reason): your person sees it with your answer.",
        );
      const may = deps.directorMayAnswer?.({
        principal: ctx.principal,
        spaceId: ctx.spaceId as string,
        job,
        requestId: input.requestId,
        ...(input.optionId ? { optionId: input.optionId } : {}),
      }) ?? { allowed: true as const };
      if (!may.allowed)
        throw new ApiError(
          may.code,
          may.message,
          may.code === "forbidden" ? { reason: "director_never" } : undefined,
        );
      director = { jobId: ctx.principal.jobId ?? "", reason };
      directorStarted = may.startedByDirector === true;
    }
    await space(ctx.spaceId).jobs.respond(
      input.jobId,
      input.requestId,
      answer,
      personRefOf(ctx.principal),
      director ? { director } : undefined,
    );
    if (director && !directorStarted && ctx.principal.personId)
      deps.directorAnswered?.({
        personId: ctx.principal.personId,
        spaceId: ctx.spaceId as string,
        job,
        requestId: input.requestId,
        reason: director.reason,
      });
    ctx.audit({
      action: "approval.resolved",
      outcome: "success",
      target: { type: "job", id: input.jobId },
      context: { approval: input.requestId },
      details: input.optionId ? { optionId: input.optionId } : undefined,
    });
    return { ok: true as const };
  });

  registry.implement(jobTools.jobsRename, (input, ctx) => {
    requireOwnerOrAdmin(ctx.principal, ctx.spaceId, input.jobId, "rename it");
    return space(ctx.spaceId).jobs.rename(input.jobId, input.title);
  });

  registry.implement(jobTools.jobsSetTitle, (input, ctx) => {
    const jobId = ctx.principal.jobId;
    if ((ctx.principal.caller !== "job" && ctx.principal.caller !== "director") || !jobId) {
      throw new ApiError(
        "forbidden",
        "Only a running job names itself. People rename jobs with jobs.rename.",
      );
    }
    // Bound to the calling harness sub-agent on a shared MCP connection, never the parent (ticket #116).
    return space(ctx.spaceId).jobs.setTitleByAgent(jobId, input.title);
  });

  registry.implement(jobTools.jobsDelete, async (input, ctx) => {
    requireOwnerOrAdmin(ctx.principal, ctx.spaceId, input.jobId, "delete it");
    await space(ctx.spaceId).jobs.delete(input.jobId);
    ctx.audit({ action: "job.deleted", outcome: "success", target: { type: "job", id: input.jobId } });
    return { ok: true as const };
  });

  registry.implement(jobTools.jobsCompact, async (input, ctx) => {
    const jobId = bindSharedMcpJob(ctx.principal, ctx.spaceId, input.jobId, "jobs.compact", input);
    requireOwner(ctx.principal, ctx.spaceId, jobId, "compact it");
    await space(ctx.spaceId).jobs.compact(jobId);
    return { ok: true as const };
  });

  registry.implement(jobTools.jobsCommands, async (input, ctx) => {
    if (!input.jobId && !input.harness) throw new ApiError("invalid_input", "Give a jobId or a harness.");
    const personId = ctx.principal.personId ?? "space";
    const jobs = space(ctx.spaceId).jobs;
    const found = jobs.commands(input.jobId, input.harness, personId);
    const workdir = input.jobId ? jobs.get(input.jobId).workdir : input.workdir;
    if (found.harness !== "claude-code" || !workdir || !deps.projectCommands) return found;
    // The project's own commands, after Claude Code's: a name Claude Code has is its own (acp/acp-adapter.ts).
    const project = await deps.projectCommands(ctx.principal, ctx.spaceId as string, workdir).catch(() => []);
    const taken = new Set(found.commands.map((c) => c.name.toLowerCase()));
    return {
      ...found,
      commands: [...found.commands, ...project.filter((c) => !taken.has(c.name.toLowerCase()))],
    };
  });

  registry.implement(jobTools.jobsSetModel, async (input, ctx) => {
    const jobId = bindSharedMcpJob(ctx.principal, ctx.spaceId, input.jobId, "jobs.setModel", input);
    requireOwner(ctx.principal, ctx.spaceId, jobId, "change its model");
    await space(ctx.spaceId).jobs.setModel(
      jobId,
      input.model,
      personRefOf(ctx.principal),
      input.modelOptions,
    );
    return { ok: true as const, model: input.model };
  });

  registry.implement(jobTools.jobsSwitchHarness, async (input, ctx) => {
    const before = requireOwner(ctx.principal, ctx.spaceId, input.jobId, "switch its harness");
    const job = await space(ctx.spaceId).jobs.switchHarness(
      input.jobId,
      input.harness,
      personRefOf(ctx.principal),
    );
    ctx.audit({
      action: "job.harness_switched",
      outcome: "success",
      target: { type: "job", id: job.id, name: job.title, space: job.spaceId },
      context: { job: job.id },
      details: { from: before.harness, to: job.harness },
    });
    return job;
  });

  registry.implement(jobTools.jobsSetPermissionMode, async (input, ctx) => {
    const s = space(ctx.spaceId);
    if (!mayChooseMode(ctx.principal, ctx.spaceId)) {
      throw new ApiError(
        "forbidden",
        "You can't choose the permission mode in this space. Ask a space admin.",
      );
    }
    const job = requireOwner(ctx.principal, ctx.spaceId, input.jobId, "change its permission mode");
    const entry = findHarness(job.harness);
    const mode = entry?.permissionModes.find((m) => m.id === input.mode);
    if (!entry || !mode) {
      throw new ApiError(
        "invalid_input",
        entry
          ? `${entry.label} has the permission modes ${entry.permissionModes.map((m) => m.id).join(", ")}, not "${input.mode}".`
          : `${job.harness} has no permission modes TurnPanel can change.`,
      );
    }
    // The choice was made for the job as it was then: a harness or mode that changed since needs a new choice.
    if (input.from && (input.from.harness !== job.harness || input.from.mode !== job.permissionMode))
      throw new ApiError(
        "conflict",
        "This job's harness or permission mode changed since this was decided, so nothing was changed.",
      );
    let director: { jobId: string; reason: string } | undefined;
    if (ctx.principal.caller === "director") {
      if (!input.reason)
        throw new ApiError(
          "invalid_input",
          "Say why in one sentence (reason): your person sees it with the change.",
        );
      const may = directorMode(ctx.principal, ctx.spaceId as string, job, input.mode);
      // The registry already held an unrestricted mode for a card; only that card's own call may go on.
      if (may.rule === "person" || (may.rule === "ask_once" && !ctx.confirmedDirectly))
        throw new ApiError(
          "forbidden",
          `${may.why ?? "This mode needs your person's approval on its card."} Don't ask again: leave it to your person, who can change it in the job.`,
          {
            reason: "director_never",
            action: { id: "jobs.open", params: { spaceId: ctx.spaceId, jobId: job.id } },
          },
        );
      director = { jobId: ctx.principal.jobId ?? "", reason: input.reason };
    }
    const by = personRefOf(ctx.principal);
    const byName = deps.personName?.(by.id);
    const fromLabel = entry.permissionModes.find((m) => m.id === job.permissionMode)?.label;
    const { applies, changed } = await s.jobs.setPermissionMode(input.jobId, input.mode, by, {
      label: mode.label,
      ...(fromLabel ? { fromLabel } : {}),
      ...(byName ? { byName } : {}),
      ...(director ? { director } : {}),
      ...(director && ctx.confirmRequestId ? { confirmRequestId: ctx.confirmRequestId } : {}),
    });
    if (changed) {
      ctx.audit({
        action: "job.harness_permission_changed",
        outcome: "success",
        target: { type: "job", id: job.id, name: job.title, space: job.spaceId },
        context: { job: job.id },
        details: {
          harness: job.harness,
          from: job.permissionMode,
          to: input.mode,
          applies,
          ...(director ? { reason: director.reason } : {}),
          ...(director && ctx.confirmRequestId ? { confirmRequestId: ctx.confirmRequestId } : {}),
        },
      });
    }
    return { ok: true as const, permissionMode: input.mode, applies };
  });

  registry.implement(jobTools.jobsPermissionOptions, (input, ctx) => {
    const jobs = space(ctx.spaceId).jobs;
    const job = jobs.get(input.jobId);
    const entry = findHarness(job.harness);
    const switches = entry?.capabilities.permissionSwitch;
    return {
      jobId: job.id,
      title: job.title,
      harness: job.harness,
      harnessLabel: entry?.label ?? job.harness,
      mode: job.permissionMode,
      applies: switches ?? (entry?.capabilities.resume ? ("next_turn" as const) : ("new_job_only" as const)),
      modes: (entry?.permissionModes ?? [])
        .filter((m) => m.risk !== "high" || jobs.alwaysAllowed() || m.id === job.permissionMode)
        .map((m) => {
          const may =
            ctx.principal.caller === "director"
              ? directorMode(ctx.principal, ctx.spaceId as string, job, m.id)
              : undefined;
          return {
            id: m.id,
            label: m.label,
            description: m.description,
            unrestricted: m.risk === "high",
            ...(may ? { director: may.rule, ...(may.why ? { why: may.why } : {}) } : {}),
          };
        }),
    };
  });

  registry.implement(jobTools.jobsEdit, async (input, ctx) => {
    requireOwner(ctx.principal, ctx.spaceId, input.jobId, "edit its messages");
    await space(ctx.spaceId).jobs.edit(
      input.jobId,
      input.messageId,
      input.message,
      actorOf(ctx.principal, ctx.spaceId),
    );
    ctx.audit({
      action: "job.message_edited",
      outcome: "success",
      target: { type: "job", id: input.jobId },
      details: { messageId: input.messageId },
    });
    return { delivered: "turn" as const };
  });

  registry.implement(jobTools.jobsRetry, async (input, ctx) => {
    requireOwner(ctx.principal, ctx.spaceId, input.jobId, "retry its turns");
    await space(ctx.spaceId).jobs.retry(input.jobId, input.messageId, actorOf(ctx.principal, ctx.spaceId));
    ctx.audit({
      action: "job.turn_retried",
      outcome: "success",
      target: { type: "job", id: input.jobId },
      details: input.messageId ? { messageId: input.messageId } : undefined,
    });
    return { delivered: "turn" as const };
  });

  registry.implement(jobTools.jobsDeleteMessage, async (input, ctx) => {
    requireOwner(ctx.principal, ctx.spaceId, input.jobId, "delete its messages");
    await space(ctx.spaceId).jobs.deleteMessage(
      input.jobId,
      input.messageId,
      actorOf(ctx.principal, ctx.spaceId),
    );
    ctx.audit({
      action: "job.message_deleted",
      outcome: "success",
      target: { type: "job", id: input.jobId },
      details: { messageId: input.messageId },
    });
    return { ok: true as const };
  });

  registry.implement(jobTools.jobsFork, async (input, ctx) => {
    const forked = await space(ctx.spaceId).jobs.fork(input.jobId, {
      messageId: input.messageId,
      title: input.title,
      owner: ctx.principal.personId ?? SPACE_OWNER,
      createdBy: actorOf(ctx.principal, ctx.spaceId),
    });
    ctx.audit({
      action: "job.forked",
      outcome: "success",
      target: { type: "job", id: forked.id, name: forked.title, space: forked.spaceId },
      context: { job: forked.id },
      details: { from: input.jobId, messageId: input.messageId },
    });
    return forked;
  });

  // Taking over (jobs.md section 9, "Taking over a job"): any member who may act in the space, without asking the
  // owner, who can already see the job and is told. The owner and space admins see it in the transcript and Activity.

  /** Why the caller can't take this job over, or null. */
  const takeOverBlock = (p: Principal, job: Job): string | null => {
    if (!p.personId || (p.caller !== "session" && p.caller !== "key" && p.caller !== "director"))
      return "Only a person can take over a job.";
    if (isSubagent(job)) return "This sub-agent belongs to its parent job. Take over the parent job instead.";
    if (job.ownerId === p.personId) return "This job is already yours.";
    if (job.ownerId === SPACE_OWNER)
      return "This job runs as the space for an automation, so it can't be taken over. Fork it to continue it yourself.";
    if (job.archivedAt) return "This job is archived. Restore it to take it over.";
    if (job.status === "starting") return "The job is starting. Try again in a moment.";
    return null;
  };

  const missingFor = (p: Principal, spaceId: string | undefined, job: Job) =>
    p.personId ? (deps.takeOverAccounts?.(p.personId, spaceId as string, job) ?? []) : [];

  registry.implement(jobTools.jobsTakeOverCheck, (input, ctx) => {
    const job = space(ctx.spaceId).jobs.get(input.jobId);
    const blocked = takeOverBlock(ctx.principal, job);
    return {
      blocked,
      missing: blocked ? [] : missingFor(ctx.principal, ctx.spaceId, job),
      running: job.status === "running" || job.status === "waiting" || job.status === "queued",
    };
  });

  registry.implement(jobTools.jobsTakeOver, async (input, ctx) => {
    const p = ctx.principal;
    const s = space(ctx.spaceId);
    const job = s.jobs.get(input.jobId);
    const blocked = takeOverBlock(p, job);
    if (blocked) throw new ApiError("conflict", blocked);
    // Said before anything changes, not as a failure halfway through the next turn.
    const required = missingFor(p, ctx.spaceId, job).filter((m) => m.required);
    if (required.length > 0) {
      throw new ApiError(
        "invalid_input",
        `Connect ${required.map((m) => m.label).join(" and ")} first: this job needs ${required.length === 1 ? "it" : "them"} to run on your accounts. ${required.map((m) => m.how).join(" ")}`,
        { reason: "account_missing", missing: required },
      );
    }
    const to = personRefOf(p);
    const fromName = job.ownerId === SPACE_OWNER ? undefined : deps.personName?.(job.ownerId);
    const toName = deps.personName?.(to.id);
    const taken = await s.jobs.takeOver(input.jobId, to, { fromName, toName });
    ctx.audit({
      action: "job.taken_over",
      outcome: "success",
      target: { type: "job", id: job.id, name: job.title, space: job.spaceId },
      context: { job: job.id },
      details: { from: job.ownerId, to: to.id, wasRunning: job.status !== "idle" },
    });
    return taken;
  });

  registry.implement(jobTools.jobsFeedback, (input, ctx) => {
    requireOwner(ctx.principal, ctx.spaceId, input.jobId, "rate its answers");
    space(ctx.spaceId).jobs.feedback(input.jobId, input.messageId, input.rating, personRefOf(ctx.principal));
    ctx.audit({
      action: "job.feedback_given",
      outcome: "success",
      target: { type: "job", id: input.jobId },
      details: { messageId: input.messageId, rating: input.rating },
    });
    return { ok: true as const };
  });

  // Pins are a person's own view of the list, so anyone who reads the space may pin any job in it.
  registry.implement(jobTools.jobsPins, (_input, ctx) => ({
    jobIds: space(ctx.spaceId).jobs.pins(personRefOf(ctx.principal).id),
  }));

  registry.implement(jobTools.jobsPin, (input, ctx) => ({
    jobIds: space(ctx.spaceId).jobs.pin(personRefOf(ctx.principal).id, input.jobId, input.pinned),
  }));

  registry.implement(jobTools.blobsGet, (input, ctx) => {
    if (!deps.blobs) throw new ApiError("unavailable", "Stored outputs aren't available on this server.");
    return deps.blobs.read(ctx.spaceId as string, input.jobId, input.blobId, input.offset, input.limit);
  });
}
