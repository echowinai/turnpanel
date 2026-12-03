-- Restores from restore points (backups.md sections 7.2 and 7.3), so `backups.restore.status` answers after a restart.
-- `kind`: files or space; `mode`: new or replace for a space. `state`: running, done, failed. `items` is JSON
-- (`[{ path, keptAs? }]`) for files. `node_id` is the node that ran it: a restore still `running` there when that node
-- starts again was cut short, and is marked failed (a `replace` cut short after the current space was set aside puts
-- it back first).
create table backup_restores (
  id text primary key,
  node_id text not null,
  kind text not null check (kind in ('files', 'space')),
  mode text check (mode in ('new', 'replace')),
  snapshot_id text not null,
  space_id text not null,
  space_name text not null,
  state text not null check (state in ('running', 'done', 'failed')),
  step text not null,
  done integer not null default 0,
  total integer not null default 0,
  started_by text not null,
  started_at text not null,
  finished_at text,
  error text,
  items text,
  new_space_id text,
  new_space_name text,
  set_aside_space_id text
);
create index backup_restores_by_node on backup_restores (node_id, state);
