import { ApiError, type moveTools } from "@turnpanel/api";
import type { ToolInput, ToolName, ToolOutput } from "../api/tools";

/**
 * The shapes the move screens read and send (docs/specs/migration.md sections 1, 3, 9 and 11). None is written out
 * here: every one is the input or output of a tool definition in `@turnpanel/api` (`tools/move.ts`), indexed in the
 * UI's tool map (`api/tools.ts`), or for the target's setup routes the zod schemas beside them, so the server and the
 * screens can't disagree.
 *
 * Every tool is a workspace tool (`POST /api/v1/tools/<name>`); the target's side is setup routes, because a fresh
 * install has no organization yet (section 9). Times are ISO strings, sizes are bytes.
 */

export type MoveToolName = Extract<ToolName, `move.${string}`>;
export type MoveInput<N extends MoveToolName> = ToolInput<N>;
export type MoveOutput<N extends MoveToolName> = ToolOutput<N>;

export type Move = moveTools.Move;
export type MoveState = moveTools.MoveState;
export type MoveTransport = moveTools.MoveTransport;
export type MoveStep = (typeof moveTools.MOVE_STEPS)[number];
export type MoveSnapshot = moveTools.MoveSnapshot;
export type MovePlan = moveTools.MovePlanView;
export type MoveErrorReason = (typeof moveTools.MOVE_ERROR_REASONS)[number];

// ---------- the target's setup routes (section 9) ----------

export const SETUP_MOVE_PATH = "/api/v1/setup/move";

/** `POST /api/v1/setup/move/open { code }`: what the code opened, after the handshake (section 3.3). */
export type SetupMoveOpened = moveTools.SetupMoveOpened;

/** `GET /api/v1/setup/move`: the move this fresh install follows; `none` when there is none. */
export type SetupMoveStatus = moveTools.SetupMoveStatus;
export type SetupMoveState = SetupMoveStatus["state"];

/** The source's API in moving or moved mode answers every other call with this (sections 6.1, 6.4). */
export interface MovingDetails {
  reason: "moving" | "moved";
  moveId: string;
  to?: string;
}

export const SETUP_MOVE_ROUTE = "/setup/move";

/** The details of an `ApiError` that says the source is moving (503) or moved (410), sections 6.1 and 6.4. */
export function movingDetails(error: unknown): MovingDetails | null {
  if (!(error instanceof ApiError)) return null;
  const d = error.details ?? {};
  if ((d.reason === "moving" || d.reason === "moved") && typeof d.moveId === "string")
    return { reason: d.reason, moveId: d.moveId, ...(typeof d.to === "string" ? { to: d.to } : {}) };
  return null;
}
