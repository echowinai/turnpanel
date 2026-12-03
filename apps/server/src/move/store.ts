import { ApiError, type moveTools } from "@turnpanel/api";
import type { Database } from "../storage/database.js";
import { NONCE_MS } from "./code.js";

/** A `machine_moves` row (cluster database), as migration 0025 makes it. */
export interface MoveRow {
  id: string;
  state: moveTools.MoveState;
  transport: moveTools.MoveTransport;
  backup_target_id: string | null;
  code_hash: string;
  code_expires_at: string;
  source_key: string;
  undo_hours: number;
  created_at: string;
  created_by: string;
  target_key: string | null;
  target_box_key: string | null;
  target_info: string | null;
  paired_at: string | null;
  confirmed_at: string | null;
  switch_at: string | null;
  switch_requested_at: string | null;
  switched_at: string | null;
  downtime_seconds: number | null;
  undo_until: string | null;
  undo_requested_at: string | null;
  final_snapshot: string | null;
  moved_to: string | null;
  progress: string | null;
  snapshots: string;
  steps: string;
  s3_key_id: string | null;
  error_code: string | null;
  error_message: string | null;
  finished_at: string | null;
  updated_at: string;
}

type Snapshot = moveTools.MoveSnapshot;
type Step = { step: (typeof moveTools.MOVE_STEPS)[number]; at: string; ok: boolean };

/** Which states may follow which (section 1.1). */
const NEXT: Record<moveTools.MoveState, moveTools.MoveState[]> = {
  paired: ["seeding", "cancelled", "failed", "switching"],
  seeding: ["ready_to_switch", "failed", "cancelled", "seeding"],
  ready_to_switch: ["switching", "seeding", "cancelled", "failed"],
  switching: ["switched", "rolled_back", "failed"],
  switched: ["finished", "rolled_back"],
  finished: [],
  rolled_back: [],
  failed: [],
  cancelled: [],
};

export const ACTIVE_STATES: moveTools.MoveState[] = [
  "paired",
  "seeding",
  "ready_to_switch",
  "switching",
  "switched",
];

export class MoveStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => Date = () => new Date(),
  ) {}

  insert(row: Omit<MoveRow, "updated_at" | "snapshots" | "steps"> & Partial<MoveRow>): MoveRow {
    const full: MoveRow = {
      snapshots: "[]",
      steps: "[]",
      ...row,
      updated_at: this.now().toISOString(),
    } as MoveRow;
    const cols = Object.keys(full);
    this.db.run(
      `insert into machine_moves (${cols.join(", ")}) values (${cols.map(() => "?").join(", ")})`,
      cols.map((c) => (full as unknown as Record<string, unknown>)[c] as string | number | null),
    );
    return this.require(row.id);
  }

  get(id: string): MoveRow | undefined {
    return this.db.get<MoveRow>("select * from machine_moves where id = ?", [id]);
  }

  require(id: string): MoveRow {
    const row = this.get(id);
    if (!row) throw new ApiError("not_found", "There is no such move.");
    return row;
  }

  list(limit = 20): MoveRow[] {
    return this.db.all<MoveRow>("select * from machine_moves order by created_at desc, id desc limit ?", [
      limit,
    ]);
  }

  /** The move that isn't over yet, if any: one at a time. */
  /**
   * Deletes the moves made before `at` with their nonces, and says which: on a machine an organization moved to, those
   * are the source's, copied with it (target.ts forgetSourceMoves does it at the switch since 2026-11-14).
   */
  forgetBefore(at: string): string[] {
    const ids = this.db
      .all<{ id: string }>("select id from machine_moves where created_at <= ?", [at])
      .map((r) => r.id);
    for (const id of ids) {
      this.db.run("delete from machine_move_nonces where move_id = ?", [id]);
      this.db.run("delete from machine_moves where id = ?", [id]);
    }
    return ids;
  }

  /** The newest move in any state. */
  latest(): MoveRow | undefined {
    return this.db.get<MoveRow>("select * from machine_moves order by created_at desc limit 1");
  }

  active(): MoveRow | undefined {
    return this.db.get<MoveRow>(
      `select * from machine_moves where state in (${ACTIVE_STATES.map(() => "?").join(", ")}) order by created_at desc limit 1`,
      ACTIVE_STATES,
    );
  }

  patch(id: string, change: Partial<MoveRow>): MoveRow {
    const keys = Object.keys(change).filter((k) => k !== "id");
    if (keys.length) {
      this.db.run(
        `update machine_moves set ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? where id = ?`,
        [
          ...keys.map((k) => (change as Record<string, unknown>)[k] as string | number | null),
          this.now().toISOString(),
          id,
        ],
      );
    }
    return this.require(id);
  }

  /** Moves a move to `to`, refusing a change section 1.1 doesn't allow (`conflict`, reason `wrong_state`). */
  transition(id: string, to: moveTools.MoveState, change: Partial<MoveRow> = {}): MoveRow {
    const row = this.require(id);
    if (row.state !== to && !NEXT[row.state].includes(to)) {
      throw new ApiError(
        "conflict",
        `A move that is ${row.state.replace(/_/g, " ")} can't become ${to.replace(/_/g, " ")}.`,
        {
          reason: "wrong_state",
          state: row.state,
        },
      );
    }
    return this.patch(id, { ...change, state: to });
  }

  snapshots(row: MoveRow): Snapshot[] {
    return JSON.parse(row.snapshots || "[]") as Snapshot[];
  }

  addSnapshot(id: string, s: Snapshot): MoveRow {
    const row = this.require(id);
    return this.patch(id, { snapshots: JSON.stringify([...this.snapshots(row), s]) });
  }

  markRestored(id: string, snapshotId: string): MoveRow {
    const row = this.require(id);
    const at = this.now().toISOString();
    const list = this.snapshots(row).map((s) =>
      s.id === snapshotId && !s.restoredAt ? { ...s, restoredAt: at } : s,
    );
    return this.patch(id, { snapshots: JSON.stringify(list) });
  }

  steps(row: MoveRow): Step[] {
    return JSON.parse(row.steps || "[]") as Step[];
  }

  step(id: string, step: Step["step"], ok = true): MoveRow {
    const row = this.require(id);
    return this.patch(id, {
      steps: JSON.stringify([...this.steps(row), { step, at: this.now().toISOString(), ok }]),
    });
  }

  /** Records a nonce; false when it was seen in the last 10 minutes (a replayed request). */
  useNonce(moveId: string, nonce: string): boolean {
    const now = this.now().getTime();
    this.db.run("delete from machine_move_nonces where seen_at < ?", [now - NONCE_MS]);
    try {
      this.db.run("insert into machine_move_nonces (nonce, move_id, seen_at) values (?, ?, ?)", [
        nonce,
        moveId,
        now,
      ]);
      return true;
    } catch {
      return false;
    }
  }

  view(row: MoveRow, opts: { checkPhrase?: string } = {}): moveTools.Move {
    const info = row.target_info ? (JSON.parse(row.target_info) as moveTools.Move["target"]) : null;
    const awaiting = Boolean(row.paired_at && !row.confirmed_at && row.state === "paired");
    return {
      id: row.id,
      state: row.state,
      transport: row.transport,
      createdAt: row.created_at,
      createdBy: row.created_by,
      target: info,
      ...(awaiting && opts.checkPhrase ? { checkPhrase: opts.checkPhrase } : {}),
      awaitingConfirmation: awaiting,
      progress: row.progress ? (JSON.parse(row.progress) as moveTools.Move["progress"]) : null,
      snapshots: this.snapshots(row),
      switchAt: row.switch_at,
      switchedAt: row.switched_at,
      downtimeSeconds: row.downtime_seconds,
      undoUntil: row.undo_until,
      undoHours: row.undo_hours,
      movedTo: row.moved_to,
      error: row.error_code ? { code: row.error_code, message: row.error_message ?? "" } : null,
      steps: this.steps(row),
    };
  }
}
