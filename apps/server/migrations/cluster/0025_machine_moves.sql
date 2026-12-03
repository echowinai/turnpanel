-- Moving the organization to another machine (migration.md). One row per move, kept on the source, which drives it.
-- `state` is section 1.1's; `steps` (JSON `[{ step, at, ok }]`) records the switch so a restart carries on;
-- `snapshots` (JSON `[{ id, phase, at, bytes, restoredAt }]`) the snapshots the move took and the target restored.
-- The code's secret and the source's move key are organization secrets (`move.<id>.secret`, `move.<id>.key`); the
-- code itself is kept only as its hash. `target_*` is the target that paired (section 3.2), `confirmed_at` when the
-- owner confirmed its check phrase (section 3.3).
create table machine_moves (
  id text primary key,
  state text not null check (state in ('paired', 'seeding', 'ready_to_switch', 'switching', 'switched', 'finished',
    'rolled_back', 'failed', 'cancelled')),
  transport text not null check (transport in ('direct', 's3', 'file', 'cloud')),
  backup_target_id text,
  code_hash text not null,
  code_expires_at text not null,
  source_key text not null,
  undo_hours integer not null default 24,
  created_at text not null,
  created_by text not null,
  target_key text,
  target_box_key text,
  target_info text,
  paired_at text,
  confirmed_at text,
  switch_at text,
  switch_requested_at text,
  switched_at text,
  downtime_seconds integer,
  undo_until text,
  undo_requested_at text,
  final_snapshot text,
  moved_to text,
  progress text,
  snapshots text not null default '[]',
  steps text not null default '[]',
  s3_key_id text,
  error_code text,
  error_message text,
  finished_at text,
  updated_at text not null
);
create index machine_moves_by_state on machine_moves (state);

-- Nonces of the target's signed requests (section 3.2), kept 10 minutes so a request can't be played again.
create table machine_move_nonces (
  nonce text primary key,
  move_id text not null,
  seen_at integer not null
);
