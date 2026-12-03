-- Services (services.md, ticket #205): long-lived processes the server keeps running in the space. The definition is
-- JSON in the shape of `serviceDefinition`; the rest is the supervisor's state, kept so a restarted server knows what
-- was meant to run and what a VM still runs.
create table services (
  id text not null primary key,
  name text not null unique,
  definition text not null,
  desired text not null default 'running' check (desired in ('running', 'stopped')),
  status text not null default 'stopped',
  status_reason text,
  proc_id text,
  pid integer,
  started_at text,
  restart_count integer not null default 0,
  retries_in_a_row integer not null default 0,
  last_exit_code integer,
  last_exit_signal text,
  last_exit_at text,
  created_by text not null,
  created_at text not null,
  updated_by text,
  updated_at text not null
);
