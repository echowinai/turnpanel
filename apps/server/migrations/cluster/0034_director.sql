-- foreign_keys: off
-- Director (director.md, decided 2026-12-11): a fourth kind of space, `director`, one per organization admin who turns
-- Director on, reachable only by `owner_person_id`. `created_via` marks a space Director made. SQLite can't change a
-- check constraint in place, so the table is rebuilt; the runner turns foreign keys off around it.
create table spaces_new (
  id text not null primary key,
  name text not null,
  icon text,
  kind text not null check (kind in ('regular', 'super', 'local', 'director')),
  home_node_id text not null references nodes (id),
  resources text not null default '{}',
  network_policy text not null default '{}',
  image_version text,
  created_at text not null,
  created_by text,
  archived_at text,
  sandbox text not null default 'vm' check (sandbox in ('vm', 'container')),
  owner_person_id text,
  created_via text check (created_via is null or created_via in ('director'))
);
insert into spaces_new (id, name, icon, kind, home_node_id, resources, network_policy, image_version, created_at, created_by, archived_at, sandbox)
  select id, name, icon, kind, home_node_id, resources, network_policy, image_version, created_at, created_by, archived_at, sandbox from spaces;
drop table spaces;
alter table spaces_new rename to spaces;
create index spaces_home_node_id_idx on spaces (home_node_id);
create unique index spaces_director_owner_idx on spaces (owner_person_id) where kind = 'director';

-- An organization admin's Director (director.md §10, §14).
create table director_settings (
  person_id text not null primary key,
  space_id text,
  job_id text,
  enabled integer not null default 0,
  paused_reason text check (paused_reason is null or paused_reason in ('person', 'budget', 'lost_access', 'organization')),
  harness text not null default 'pi',
  model text,
  model_options text not null default '{}',
  permission_mode text,
  budget_usd_month real,
  heartbeat_minutes integer default 60,
  answer_after_minutes integer default 10,
  budget_warned_period text,
  created_at text not null,
  updated_at text not null
);
