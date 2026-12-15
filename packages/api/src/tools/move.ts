import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Moving the organization to another machine (migration.md). The organization owner moves it; organization admins
 * read the move. The tools run on the source; the target, which has no organization yet, has setup routes (section
 * 9, below), and the source's routes for the target are HTTP routes with the move's own signatures (section 3.2).
 */

export const MOVE_STATES = [
  "paired",
  "seeding",
  "ready_to_switch",
  "switching",
  "switched",
  "finished",
  "rolled_back",
  "failed",
  "cancelled",
] as const;
export const moveState = z.enum(MOVE_STATES);
export type MoveState = z.infer<typeof moveState>;

export const MOVE_TRANSPORTS = ["direct", "s3", "file", "cloud"] as const;
export const moveTransport = z.enum(MOVE_TRANSPORTS);
export type MoveTransport = z.infer<typeof moveTransport>;

/** The switch's steps (section 6), in order. */
export const MOVE_STEPS = ["quiescing", "final_snapshot", "target_starting", "address", "switched"] as const;
export const moveStep = z.enum(MOVE_STEPS);

/** `details.reason` of a move's `ApiError` (section 9). */
export const MOVE_ERROR_REASONS = [
  "multi_node",
  "not_fresh",
  "too_small",
  "target_older",
  "already_paired",
  "bad_check_phrase",
  "wrong_state",
  "transport_unavailable",
  "source_unreachable",
  "snapshot_failed",
  "restore_failed",
  "health_gate",
  "address_transfer",
] as const;

export const moveSnapshot = z.object({
  /** restic's snapshot id. */
  id: z.string(),
  phase: z.enum(["seed", "catchup", "final"]),
  at: z.string(),
  bytes: z.number().int().nonnegative(),
  /** When the target reported it restored this one. */
  restoredAt: z.string().nullable().optional(),
});
export type MoveSnapshot = z.infer<typeof moveSnapshot>;

export const moveTarget = z.object({
  /** SHA-256 of the target's move key, hex, first 16 characters. */
  fingerprint: z.string(),
  platform: z.string(),
  arch: z.string(),
  /** The address the target's hello came from. */
  address: z.string().optional(),
  turnpanelVersion: z.string(),
  /** Its own addresses, for the DNS change of a self-run domain (section 6.4). */
  publicAddresses: z.array(z.string()).optional(),
});

export const moveProgress = z.object({
  phase: z.string(),
  snapshot: z.string().optional(),
  bytesDone: z.number().nonnegative(),
  bytesTotal: z.number().nonnegative(),
  etaSeconds: z.number().nullable(),
});

export const moveStepRecord = z.object({ step: moveStep, at: z.string(), ok: z.boolean() });

export const move = z.object({
  id: z.string(),
  state: moveState,
  transport: moveTransport,
  createdAt: z.string(),
  createdBy: z.string(),
  target: moveTarget.nullable(),
  /** Shown while the owner confirms the target (section 3.3). */
  checkPhrase: z.string().optional(),
  /** The target paired and waits for the owner to confirm its check phrase. */
  awaitingConfirmation: z.boolean(),
  progress: moveProgress.nullable(),
  snapshots: z.array(moveSnapshot),
  switchAt: z.string().nullable(),
  switchedAt: z.string().nullable(),
  downtimeSeconds: z.number().nullable(),
  undoUntil: z.string().nullable(),
  undoHours: z.number().int(),
  /** Where the organization went (the target's address), once switched. */
  movedTo: z.string().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  steps: z.array(moveStepRecord),
});
export type Move = z.infer<typeof move>;

const moveIdInput = z.object({ moveId: z.string().min(1) });

export const movePlanView = z.object({
  sizeBytes: z.number().nonnegative(),
  sourceFreeBytes: z.number().nonnegative(),
  /** What the source needs free for the transport (the `direct` and `file` transports' local repository). */
  needsSourceBytes: z.number().nonnegative(),
  spaces: z.array(
    z.object({ id: z.string(), name: z.string(), sandbox: z.string(), bytes: z.number().nonnegative() }),
  ),
  notMoved: z.array(z.object({ what: z.string(), why: z.string() })),
  configDiffers: z.array(z.string()),
  blockers: z.array(z.object({ reason: z.string(), detail: z.string() })),
  transports: z.array(
    z.object({ transport: moveTransport, available: z.boolean(), why: z.string().optional() }),
  ),
});
export type MovePlanView = z.infer<typeof movePlanView>;

export const movePlan = defineTool({
  name: "move.plan",
  description:
    "Plan moving this organization to another machine: what moves and its size, what doesn't, and anything that stops a move.",
  input: z.object({
    transport: moveTransport.exclude(["cloud"]).optional(),
    targetId: z.string().optional(),
  }),
  output: movePlanView,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
});

export const moveStart = defineTool({
  name: "move.start",
  description:
    "Start moving this organization to another machine (organization owner). Answers the move code, shown once: enter it on the other machine in Setup > Move from another TurnPanel, or with `turnpanel move receive`.",
  input: z.object({
    transport: moveTransport,
    /** `s3`: one of the organization's backup targets (a move has no bucket of its own: add a target first). */
    targetId: z.string().optional(),
    undoHours: z.number().int().min(1).max(168).default(24),
  }),
  output: z.object({ move, code: z.string() }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["transport", "targetId", "undoHours"],
});

export const moveCode = defineTool({
  name: "move.code",
  description:
    "Show a move's code again. This makes a new code; the old one stops working. Only before a target uses it.",
  input: moveIdInput,
  output: z.object({ code: z.string() }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["moveId"],
});

export const moveConfirm = defineTool({
  name: "move.confirm",
  description: "Confirm the other machine: give the check phrase it shows. The copy starts after this.",
  input: z.object({ moveId: z.string().min(1), checkPhrase: z.string().min(1) }),
  output: z.object({ move }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["moveId"],
});

export const moveGet = defineTool({
  name: "move.get",
  annotations: { readOnlyHint: true },
  description: "A move to another machine: its state, progress, snapshots and steps.",
  input: moveIdInput,
  output: z.object({ move }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
});

export const moveList = defineTool({
  name: "move.list",
  annotations: { readOnlyHint: true },
  description: "This organization's moves to other machines, newest first.",
  input: z.object({}),
  output: z.object({ moves: z.array(move) }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
});

export const moveSwitch = defineTool({
  name: "move.switch",
  description:
    "Switch to the other machine, now or at a time. Everyone is signed out of nothing, but the organization is unavailable for a few minutes while the last changes copy and the other machine starts.",
  input: z.object({ moveId: z.string().min(1), at: z.string().optional() }),
  output: z.object({ move }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["moveId", "at"],
});

export const moveCancel = defineTool({
  name: "move.cancel",
  description: "Cancel a move before the switch. Nothing on this machine changes.",
  input: moveIdInput,
  output: z.object({ move }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["moveId"],
});

export const moveUndo = defineTool({
  name: "move.undo",
  description:
    "Undo a move after the switch: this machine is the organization again, and what was done on the other machine since is lost.",
  input: z.object({ moveId: z.string().min(1), targetOff: z.boolean().default(false) }),
  output: z.object({ move }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["moveId", "targetOff"],
});

export const moveFinish = defineTool({
  name: "move.finish",
  description: "End a move's undo window now. This machine's copy is set aside.",
  input: moveIdInput,
  output: z.object({ move }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["moveId"],
});

export const moveCleanup = defineTool({
  name: "move.cleanup",
  description:
    "Delete the old data a finished move set aside on this machine. Type the organization's name to confirm.",
  input: z.object({ moveId: z.string().min(1), confirmName: z.string().min(1) }),
  output: z.object({ removedBytes: z.number().nonnegative() }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["moveId"],
});

// -- the target's setup routes (section 9) ---------------------------------------------------------------------------

export const setupMoveOpenInput = z.object({ code: z.string().min(1), setupToken: z.string().optional() });

export const setupMoveOpened = z.object({
  moveId: z.string(),
  organization: z.object({ id: z.string(), name: z.string() }),
  source: z.string(),
  checkPhrase: z.string(),
  spaces: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      sandbox: z.string(),
      bytes: z.number().nonnegative(),
      startsOnTarget: z.boolean(),
    }),
  ),
  sizeBytes: z.number().nonnegative(),
  transport: moveTransport,
});
export type SetupMoveOpened = z.infer<typeof setupMoveOpened>;

export const SETUP_MOVE_STATES = [
  "none",
  "waiting_confirmation",
  "seeding",
  "ready",
  "switching",
  "switched",
  "finished",
  "cancelled",
  "rolled_back",
  "failed",
] as const;

export const setupMoveEligibility = z.object({
  eligible: z.boolean(),
  personal: z.boolean(),
  reason: z.string().nullable(),
});
export type SetupMoveEligibility = z.infer<typeof setupMoveEligibility>;

export const setupMoveStatus = z.object({
  state: z.enum(SETUP_MOVE_STATES),
  moveId: z.string().optional(),
  phase: z.string().optional(),
  bytesDone: z.number().nonnegative().default(0),
  bytesTotal: z.number().nonnegative().default(0),
  snapshotsRestored: z.number().int().nonnegative().default(0),
  error: z.string().nullable().default(null),
  source: z.string().optional(),
  organization: z.object({ id: z.string(), name: z.string() }).optional(),
  checkPhrase: z.string().optional(),
  transport: moveTransport.optional(),
  spaces: setupMoveOpened.shape.spaces.optional(),
  /** After the switch, for the banner (section 11.3). */
  movedFrom: z.object({ moveId: z.string(), source: z.string(), at: z.string() }).optional(),
});
export type SetupMoveStatus = z.infer<typeof setupMoveStatus>;

// -- the source's routes for the target (sections 3.3 to 6) ---------------------------------------------------------

export const moveHelloInput = z.object({
  /** The target's Ed25519 public key for this move, base64 (raw 32 bytes). */
  targetKey: z.string().min(1),
  /** Its X25519 public key, base64, for what the source seals to it (an `s3` bucket's keys, section 4.2). */
  targetBoxKey: z.string().min(1),
  turnpanelVersion: z.string(),
  platform: z.string(),
  arch: z.string(),
  freeBytes: z.number().nonnegative(),
  sandbox: z.object({ containers: z.boolean(), vms: z.boolean() }),
  name: z.string().optional(),
  publicAddresses: z.array(z.string()).optional(),
});
export type MoveHelloInput = z.infer<typeof moveHelloInput>;

export const moveRepository = z.object({
  kind: z.enum(["rest", "s3"]),
  /** `s3`: sealed to `targetBoxKey`, base64: `{ endpoint, region, bucket, prefix, pathStyle, accessKeyId, secretAccessKey, organizationPath }`. */
  sealed: z.string().optional(),
});

export const moveHelloAnswer = z.object({
  moveId: z.string(),
  organization: z.object({ id: z.string(), name: z.string() }),
  sizeBytes: z.number().nonnegative(),
  spaces: setupMoveOpened.shape.spaces,
  transport: moveTransport,
  repository: moveRepository.optional(),
  checkPhrase: z.string(),
});
export type MoveHelloAnswer = z.infer<typeof moveHelloAnswer>;

export const moveStateAnswer = z.object({
  state: moveState,
  confirmed: z.boolean(),
  snapshots: z.array(moveSnapshot),
  switchAt: z.string().nullable(),
  switchRequested: z.boolean(),
  /** The snapshot the target restores and starts from at the switch. */
  finalSnapshot: z.string().nullable(),
  undoRequested: z.boolean(),
  /**
   * The source's own critical health checks: the target's health gate (section 6.3) fails only on critical checks the
   * source doesn't have too (a machine without VMs is critical on `node.virtualisation` before and after a move).
   */
  sourceCritical: z.array(z.string()).default([]),
});
export type MoveStateAnswer = z.infer<typeof moveStateAnswer>;

export const moveProgressInput = z.object({
  restoredSnapshot: z.string(),
  bytes: z.number().nonnegative(),
  errors: z.array(z.string()).default([]),
});

export const moveStartedInput = z.object({
  healthy: z.boolean(),
  checks: z
    .array(z.object({ id: z.string(), status: z.string(), detail: z.string().optional() }))
    .default([]),
  spaces: z.array(z.object({ id: z.string(), started: z.boolean() })).default([]),
});

export const moveStartedAnswer = z.object({ startTunnel: z.boolean(), state: moveState });
