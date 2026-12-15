import { z } from "zod";
import { actorRef, attachment, jobOrigin, jobStatus, taskKind, taskStatus } from "./job-events.js";
import { spaceRole, workspaceRole } from "./roles.js";

export const networkPolicy = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("open"), extraPorts: z.array(z.string()).default([]) }),
  z.object({
    mode: z.literal("allow_list"),
    hosts: z.array(z.string()),
    extraPorts: z.array(z.string()).default([]),
  }),
  z.object({ mode: z.literal("offline") }),
]);
export type NetworkPolicy = z.infer<typeof networkPolicy>;

export const spaceResources = z.object({
  vcpus: z.number().int().min(1).max(64),
  memoryMiB: z.number().int().min(512),
  diskGiB: z.number().int().min(1),
  /**
   * Give the VM its node's GPU, for Vulkan inside the space. Absent means on whenever the node can give it; false
   * turns it off. Workspace admins change it.
   */
  gpu: z.boolean().optional(),
  /**
   * Whether a container's CPU and memory are held to `vcpus` and `memoryMiB`. False lets it use all of its node's
   * (what a new container gets, decided 2026-11-14); absent means capped, as every VM is.
   */
  capped: z.boolean().optional(),
});
export type SpaceResources = z.infer<typeof spaceResources>;

export const SPACE_VM_STATUSES = [
  "stopped",
  "starting",
  "running",
  "stopping",
  "restarting",
  "crashed",
  "unavailable",
] as const;
export const spaceVmStatus = z.enum(SPACE_VM_STATUSES);
export type SpaceVmStatus = z.infer<typeof spaceVmStatus>;

/**
 * What a space runs on (space-runtime.md): `regular` in its own VM, `super` (Computer) directly on its node's host,
 * one per node, and `local` directly on its node's host too, but with folders of its own, like a regular space.
 * `director` is an organization admin's Director space (director.md §2): on the host, reachable by its person only.
 */
export const SPACE_KINDS = ["regular", "super", "local", "director"] as const;
export const spaceKind = z.enum(SPACE_KINDS);
export type SpaceKind = z.infer<typeof spaceKind>;

/**
 * What runs a regular space (space-runtime.md §9): its own VM, or on Linux TurnPanel Server a container. Fixed when
 * the space is made. Computer and local spaces run on the host and keep `vm` unused.
 */
export const SPACE_SANDBOXES = ["vm", "container"] as const;
export const spaceSandbox = z.enum(SPACE_SANDBOXES);
export type SpaceSandbox = z.infer<typeof spaceSandbox>;

/** Whether a space has no VM and runs directly on its node's host: Computer and local spaces. */
export const runsOnHost = (space: { kind: SpaceKind } | undefined | null): boolean =>
  space?.kind === "super" || space?.kind === "local" || space?.kind === "director";

/** A space icon is one emoji (a toned kiss or a tagged flag runs to 15 UTF-16 units; the cap leaves room for a letter or sequence added later) or a short image address. */
export const SPACE_ICON_MAX = 64;

/**
 * What a base image's release says about itself (base-image.md section 6.1): whether it fixes a security or
 * critical problem, so the prompt to update can't be put off for long, and a short "what's new" or a link.
 */
export const imageRelease = z.object({
  security: z.boolean(),
  notes: z.string().nullable(),
  notesUrl: z.string().nullable(),
});
export type ImageRelease = z.infer<typeof imageRelease>;

export const space = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  kind: spaceKind,
  sandbox: spaceSandbox,
  homeNodeId: z.string(),
  /** The home node's name, for "on studio-mac" (screens.md §2). */
  homeNodeName: z.string(),
  resources: spaceResources,
  networkPolicy,
  imageVersion: z.string().nullable(),
  createdAt: z.string(),
  createdBy: z.string(),
  archivedAt: z.string().nullable(),
  /** The caller's role in this space. */
  role: spaceRole,
  status: spaceVmStatus,
  /** Seconds the VM has been running; absent when it isn't. */
  uptimeSeconds: z.number().int().nonnegative().nullable().optional(),
  /** The newest base image on this node, so the Runtime page can say an update exists. */
  latestImageVersion: z.string().nullable().optional(),
  /** The release metadata of `latestImageVersion`, when the node knows it. */
  latestImageRelease: imageRelease.nullable().optional(),
  /**
   * The space starts by itself once this computer has downloaded the base image it runs on (base-image.md section
   * 5); the download's progress is `machine.get`'s `baseImage.download`.
   */
  waitingForImage: z.boolean().optional(),
  /** A space being made by a migration (space-migration.md §6): the "Migrating" chip and its progress. */
  migration: z
    .object({ migrationId: z.string(), state: z.string(), step: z.string().nullable() })
    .nullable()
    .optional(),
});
export type Space = z.infer<typeof space>;

/**
 * The settings a harness's own model takes beside its id, such as Claude Code's effort or fast mode and Codex's
 * reasoning effort (harnesses.md section 3, Models). Keys are option ids from `harnesses.models`.
 */
export const modelOptions = z.record(z.string().max(40), z.union([z.string().max(40), z.boolean()]));
export type ModelOptions = z.infer<typeof modelOptions>;

/** A background process of a job (job-events.md `task.updated`), as the job lists it. */
export const jobTask = z.object({
  taskId: z.string(),
  kind: taskKind,
  title: z.string(),
  status: taskStatus,
  callId: z.string().optional(),
  /** The command a shell task runs, when the harness said. */
  command: z.string().optional(),
  /** When a `wakeup` is due. */
  dueAt: z.string().optional(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
});
export type JobTask = z.infer<typeof jobTask>;

/**
 * The task id of a job waiting for usage: every account it may switch to is out, and it continues by itself at
 * `dueAt` (harnesses.md section 6, "Continuing by itself"). A `wakeup` TurnPanel keeps, not the harness.
 */
export const USAGE_WAIT_TASK = "usage-wait";

export const job = z.object({
  id: z.string(),
  spaceId: z.string(),
  title: z.string(),
  harness: z.string(),
  model: z.string().nullable(),
  /** The options chosen for the harness's model; absent when none were. */
  modelOptions: modelOptions.optional(),
  ownerId: z.string(),
  /** Who owned the job before it was taken over, oldest first, each with when they stopped (jobs.md section 9). */
  previousOwners: z.array(z.object({ id: z.string(), until: z.string() })).optional(),
  createdBy: actorRef,
  status: jobStatus,
  resumesAt: z.string().optional(),
  parentJobId: z.string().nullable(),
  /** Absent for a job someone started; `harness_subagent` for one its parent's harness ran (read-only); `app` for one an app started. */
  origin: jobOrigin.optional(),
  /**
   * For a job under an app's job (a sub-agent or sub-job of it, at any depth), that app's id; absent otherwise.
   * Derived, not stored: `jobs.recent` fills it so a list can tell app work apart without the ancestors in hand.
   */
  ancestorAppId: z.string().optional(),
  /** True for a job that archives itself once it settles; absent otherwise. */
  temporary: z.boolean().optional(),
  /** Running background tasks, and those that ended in the latest turn; absent when there are none. */
  tasks: z.array(jobTask).optional(),
  workdir: z.string(),
  permissionMode: z.string(),
  lastSeq: z.number().int(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Job = z.infer<typeof job>;

export const userMessage = z.object({
  text: z.string().min(1),
  attachments: z.array(attachment).default([]),
});
export type UserMessage = z.infer<typeof userMessage>;

export const person = z.object({
  id: z.string(),
  name: z.string(),
  /** Null for the local identity in TurnPanel Personal. */
  email: z.string().nullable(),
  role: workspaceRole,
  shortId: z.string(),
  createdAt: z.string(),
  removedAt: z.string().nullable(),
  /** A small `data:image/...;base64,` photo, or null for initials. */
  image: z.string().nullable().optional(),
});
export type Person = z.infer<typeof person>;

export const spaceMember = z.object({ personId: z.string(), role: spaceRole, addedAt: z.string() });

export const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), next: z.string().nullable() });

export const pageInput = {
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(200).default(50),
};
