import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/** Nodes, pairing and space moves (cluster.md). Workspace admins only, from the app. */

export const nodeRole = z.enum(["voter", "witness", "learner"]);

export const nodeView = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  arch: z.string(),
  capabilities: z.object({
    vm: z.boolean(),
    /** Container spaces (space-runtime.md §9); absent in what older nodes recorded. */
    container: z.boolean().default(false),
    gpu: z.boolean(),
    public: z.boolean(),
  }),
  role: nodeRole,
  addresses: z.array(z.string()),
  joinedAt: z.string(),
  removedAt: z.string().nullable(),
  /** This node is the one answering. */
  self: z.boolean(),
  /** The primary orders every directory write. */
  primary: z.boolean(),
  online: z.boolean(),
  /** When the node became unreachable, if it is offline (the rail's offline marker uses it). */
  offlineSince: z.string().nullable(),
});
export type NodeView = z.infer<typeof nodeView>;

export const pendingJoin = z.object({
  id: z.string(),
  nodeId: z.string(),
  name: z.string(),
  platform: z.string(),
  arch: z.string(),
  role: z.enum(["voter", "witness"]),
  /** Six words, shown on both machines. Approve only if they match. */
  code: z.string(),
  requestedAt: z.string(),
  expiresAt: z.string(),
});
export type PendingJoin = z.infer<typeof pendingJoin>;

export const spaceMove = z.object({
  spaceId: z.string(),
  from: z.string(),
  to: z.string(),
  state: z.enum(["preparing", "pausing", "stopping", "copying", "switching", "starting", "done", "failed"]),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  convertToContainer: z.boolean().optional(),
  transfer: z
    .object({
      hashing: z.boolean().optional(),
      processed: z.number().nonnegative(),
      total: z.number().nonnegative(),
    })
    .optional(),
  /** Shared host folders that don't move with the space. */
  droppedFolders: z.array(z.string()),
});
export type SpaceMoveView = z.infer<typeof spaceMove>;

export const discoveredNode = z.object({
  nodeId: z.string(),
  name: z.string(),
  fingerprint: z.string(),
  addresses: z.array(z.string()),
  port: z.number().int(),
});

export const nodesList = defineTool({
  name: "nodes.list",
  annotations: { readOnlyHint: true },
  description:
    "List the machines in this organization with their role, whether they are online, and which one is the primary. Also lists nodes waiting for approval to join, moves in progress, and nodes announced on the local network that could be invited.",
  input: z.object({ moveSpaceId: z.string().min(1).optional() }),
  output: z.object({
    items: z.array(nodeView),
    pending: z.array(pendingJoin),
    moves: z.array(spaceMove),
    discovered: z.array(discoveredNode),
  }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const nodesJoin = defineTool({
  name: "nodes.join",
  description:
    "Make an invite for a new node. Run `turnpanel cluster join <invite>` on the new machine within 15 minutes; the invite works once. The new node asks to join, both screens show the same six words, and an admin approves it with nodes.approve.",
  input: z.object({ role: z.enum(["voter", "witness"]).default("voter") }),
  output: z.object({ invite: z.string(), expiresAt: z.string() }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["role"],
});

export const nodesApprove = defineTool({
  name: "nodes.approve",
  description:
    "Approve a node that asked to join. Give the six words the new node shows as `code` to confirm they match; if they differ, don't approve it.",
  input: z.object({ node: z.string().min(1), code: z.string().optional() }),
  output: pendingJoin,
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["node"],
});

export const nodesRemove = defineTool({
  name: "nodes.remove",
  description:
    "Remove a node from the organization. Its key is refused from then on, forever, and its spaces show offline until they are restored elsewhere from a backup.",
  input: z.object({ node: z.string().min(1) }),
  output: nodeView,
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["node"],
});

export const spacesMove = defineTool({
  name: "spaces.move",
  description:
    "Move a VM space with its files and databases. Explicitly set convertToContainer to import the disk on a Linux container node and keep the space identity. The space is paused and stopped, copied over an encrypted link, checked, then started on the target. Shared host folders don't move: the call lists them and needs `acknowledgeFolders`. Running jobs stop only when `force` is set.",
  input: z.object({
    space: z.string().min(1),
    to: z.string().min(1),
    convertToContainer: z.boolean().default(false),
    acknowledgeFolders: z.boolean().default(false),
    force: z.boolean().default(false),
  }),
  output: spaceMove,
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["space", "to", "convertToContainer"],
});
