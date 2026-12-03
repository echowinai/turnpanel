import { ApiError } from "@turnpanel/api";
import { etaWords } from "../backups/format";
import { formatBytes, pluralise } from "../design/format";
import type { Move, MoveErrorReason, MoveState, MoveStep, MoveTransport } from "./types";

/** The words each way of carrying the data gets on the plan (section 11.2, step 1). */
export const TRANSPORTS: Record<Exclude<MoveTransport, "cloud">, { label: string; line: string }> = {
  direct: {
    label: "Directly",
    line: "The other machine copies from this one over the internet or your network. Nothing else is needed.",
  },
  s3: {
    label: "Through a bucket",
    line: "Both machines use an S3-compatible bucket, such as the one you back up to. Builds on your backups.",
  },
  file: {
    label: "With a file",
    line: "Make one file on this machine and carry it to the other one. This organization stops while you do.",
  },
};

/** A word for where a move is, for a status chip. */
export const STATE_WORDS: Record<MoveState, string> = {
  paired: "Code given",
  seeding: "Copying",
  ready_to_switch: "Ready to switch",
  switching: "Switching",
  switched: "Moved",
  finished: "Finished",
  rolled_back: "Rolled back",
  failed: "Stopped",
  cancelled: "Cancelled",
};

/** The switch's steps (section 6), in the words the progress list shows. */
export const STEP_WORDS: { step: MoveStep; label: string }[] = [
  { step: "quiescing", label: "Pausing jobs, automations and spaces here" },
  { step: "final_snapshot", label: "Copying the last changes" },
  { step: "target_starting", label: "Starting on the other machine and checking it" },
  { step: "address", label: "Moving the address" },
  { step: "switched", label: "Done" },
];

/** A move that has ended one way or another; nothing more happens to it. */
export const isOver = (m: Pick<Move, "state">): boolean =>
  m.state === "finished" || m.state === "rolled_back" || m.state === "failed" || m.state === "cancelled";

/** The move this organization has going, if any: the newest that isn't over (`move.list` is newest first). */
export const activeMove = (moves: readonly Move[]): Move | undefined => moves.find((m) => !isOver(m));

/** Plain words for a move's error, from `details.reason` (section 9), else the server's message. */
export function moveErrorWords(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : "Something went wrong.";
  return reasonWords(error.details?.reason as string | undefined, error.details ?? {}) ?? error.message;
}

/** The words for one of section 9's reasons, with the details some of them carry; undefined for another reason. */
export function reasonWords(
  reason: MoveErrorReason | string | undefined,
  d: Record<string, unknown> = {},
): string | undefined {
  switch (reason) {
    case "multi_node":
      return "This organization runs on more than one node. A move takes one machine at a time: move its spaces off the other nodes first, then move this one.";
    case "not_fresh":
      return "The machine receiving the move already has an organization. A move only goes to a fresh install of TurnPanel, so nothing is ever merged.";
    case "too_small":
      return typeof d.needBytes === "number" && typeof d.freeBytes === "number"
        ? `The machine receiving the move needs ${formatBytes(d.needBytes)} free and has ${formatBytes(d.freeBytes)}. Free some space there, or use a bigger machine.`
        : "The machine receiving the move doesn't have enough free space for this organization.";
    case "target_older":
      return typeof d.need === "string"
        ? `The machine receiving the move runs an older TurnPanel. Update it to ${d.need} or later, then use the code again.`
        : "The machine receiving the move runs an older TurnPanel. Update it, then use the code again.";
    case "already_paired":
      return "Another machine already used this code. Cancel this move and start again if that wasn't you.";
    case "bad_check_phrase":
      return "Those words don't match. Check what the other machine shows and type them again.";
    case "wrong_state":
      return "The move changed in the meantime. The page now shows where it is.";
    case "transport_unavailable":
      return "That way of moving isn't available here (air-gapped mode allows a direct move on your network or a file).";
    case "source_unreachable":
      return "This machine can't reach the TurnPanel the code is from. Check that it's running and reachable, then try again.";
    case "snapshot_failed":
      return "Copying the data failed. Nothing changed here; you can try again.";
    case "restore_failed":
      return "The other machine couldn't restore the copy. Nothing changed here; you can try again.";
    case "health_gate":
      return "The other machine didn't start healthy, so the move was rolled back. Everything runs here again.";
    case "address_transfer":
      return "The address couldn't be moved, so the move was rolled back. Everything runs here again.";
    default:
      return undefined;
  }
}

/** "4.20 GB of 12.6 GB, about 3 minutes left". */
export function copyWords(p: { bytesDone: number; bytesTotal: number; etaSeconds?: number | null }): string {
  const bytes = p.bytesTotal
    ? `${formatBytes(p.bytesDone)} of ${formatBytes(p.bytesTotal)}`
    : p.bytesDone > 0
      ? formatBytes(p.bytesDone)
      : "Starting";
  return [bytes, etaWords(p.etaSeconds ?? null)].filter(Boolean).join(", ");
}

/**
 * "about 3 minutes": the last catch-up's size at a typical copy speed, plus a restart (section 11.2, step 4). Before
 * any catch-up, the final copy is small (only what changed since the seed), so two minutes stands in for it.
 */
export function downtimeWords(move: Move): string {
  const last = [...move.snapshots].reverse().find((s) => s.phase === "catchup");
  const restart = 90;
  const seconds = (last ? Math.max(30, Math.round(last.bytes / 50_000_000)) : 120) + restart;
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `about ${pluralise(minutes, "minute")}`;
}

/** "Nov 14, 3:04 PM": a day and a time, which a switch and an undo deadline need. */
export const whenWords = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/** "until Nov 14, 3:04 PM". */
export const untilWords = (iso: string) => `until ${whenWords(iso)}`;

/** "Copied 3 times, the last 4 minutes ago" style summary of the catch-ups. */
export function snapshotsWords(move: Move): string {
  const n = move.snapshots.length;
  if (n === 0) return "Nothing copied yet";
  return `${pluralise(n, "copy", "copies")} made, the last ${formatBytes(move.snapshots[n - 1]?.bytes ?? 0)}`;
}
