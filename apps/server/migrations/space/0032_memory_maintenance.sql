create table memory_maintenance (
  job_id text references jobs(id) on delete cascade,
  seq integer not null,
  created_at integer not null,
  next_attempt_at integer not null,
  attempts integer not null default 0,
  status text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  prompt text,
  reply text,
  unique (job_id, seq)
);
create unique index memory_maintenance_review on memory_maintenance(seq) where job_id is null;
create index memory_maintenance_pending on memory_maintenance (next_attempt_at) where status = 'pending';

create table memory_forgotten (
  name text primary key,
  forgotten_at integer not null
);

create table memory_revisions (
  id integer primary key,
  name text not null,
  content_hash text not null,
  saved_at text not null,
  content text not null
);
create index memory_revisions_by_name on memory_revisions(name, id desc);
