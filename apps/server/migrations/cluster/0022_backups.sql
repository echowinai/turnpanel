-- Backups to S3-compatible stores (backups.md). A target is a place backups go; its secret access key and the
-- repository password are organization secrets (`backup.target.<id>.secret_key`, `backup.repo.<id>.password`), never
-- here. A managed target (`kind` managed) mirrors the machine's managed target file (`backup_managed_target_file`):
-- `managed` holds the file's non-secret fields as JSON. `recovery_key_id` is the restic key slot of the recovery key
-- (its words are shown once, never kept). `bytes_used` is the repository's size at the last `restic stats`.
-- `last_check_at`, `check_slice`, `last_prune_at` and `last_verify_at` schedule the daily check, the weekly prune
-- and the weekly verification (backups.md section 6).
create table backup_targets (
  id text primary key,
  name text not null,
  kind text not null check (kind in ('s3', 'managed')),
  endpoint text,
  region text,
  bucket text,
  prefix text not null default '',
  path_style integer not null default 0,
  access_key_id text,
  managed text,
  recovery_key_id text,
  bytes_used integer,
  created_by text,
  created_at text not null,
  last_ok_at text,
  last_error text,
  last_check_at text,
  check_slice integer not null default 0,
  last_prune_at text,
  last_verify_at text
);

-- One plan per target (backups.md section 5). `schedule`, `retention` and `scope` are JSON (packages/api
-- backupSchedule, backupRetention, backupScope).
create table backup_plans (
  target_id text primary key references backup_targets (id) on delete cascade,
  enabled integer not null default 1,
  schedule text not null,
  retention text not null,
  scope text not null,
  updated_by text,
  updated_at text not null
);

-- Each run on each node (backups.md section 6). `state`: queued, running, ok, partial, failed, cancelled.
-- `trigger`: schedule, manual, retry, catch_up. `progress` is JSON while it runs. `snapshot_id` is the
-- `backup_snapshots` row it made. A failed run's `next_retry_at` is when it is tried again (twice: 10 and 30
-- minutes later).
create table backup_runs (
  id text primary key,
  target_id text not null references backup_targets (id) on delete cascade,
  node_id text not null,
  trigger text not null,
  attempt integer not null default 1,
  started_at text not null,
  finished_at text,
  state text not null,
  bytes_added integer,
  files integer,
  error text,
  snapshot_id text,
  progress text,
  next_retry_at text
);
create index backup_runs_by_target on backup_runs (target_id, started_at);

-- The index of restore points (backups.md section 4), rebuilt from the repository when it is missing. `restic_id`
-- changes when the snapshot is re-tagged (pinning). `spaces` is the manifest's space list without paths; `manifest`
-- the whole manifest.json, which browsing and restoring read to map a space's paths.
create table backup_snapshots (
  id text primary key,
  target_id text not null references backup_targets (id) on delete cascade,
  restic_id text not null,
  node_id text not null,
  run_id text,
  at text not null,
  bytes_added integer,
  bytes_total integer,
  spaces text not null default '[]',
  manifest text,
  status text not null check (status in ('ok', 'partial', 'failed')),
  verified_at text,
  pinned integer not null default 0,
  unique (target_id, restic_id)
);
create index backup_snapshots_by_target on backup_snapshots (target_id, at);
