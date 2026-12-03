-- foreign_keys: off
-- A third kind of space, `local` (decided 2026-10-26): it runs on its node's host like Computer, with folders of
-- its own like a regular space. SQLite can't change a check constraint in place, so the table is rebuilt; the
-- migration runner turns foreign keys off around it, so the rows that point at spaces stay as they are.
create table spaces_new (
  id text not null primary key,
  name text not null,
  icon text,
  kind text not null check (kind in ('regular', 'super', 'local')),
  home_node_id text not null references nodes (id),
  resources text not null default '{}',
  network_policy text not null default '{}',
  image_version text,
  created_at text not null,
  created_by text,
  archived_at text
);
insert into spaces_new (id, name, icon, kind, home_node_id, resources, network_policy, image_version, created_at, created_by, archived_at)
  select id, name, icon, kind, home_node_id, resources, network_policy, image_version, created_at, created_by, archived_at from spaces;
drop table spaces;
alter table spaces_new rename to spaces;
create index spaces_home_node_id_idx on spaces (home_node_id);
