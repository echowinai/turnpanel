-- A job can wait on an MCP elicitation as well as an approval or a question (job-events.md section 2, "People in
-- the loop"). SQLite can't change a check constraint, so the table is made again with its rows.
create table pending_requests_next (
  id text not null primary key,
  job_id text not null references jobs (id) on delete cascade,
  kind text not null check (kind in ('approval', 'question', 'elicitation')),
  for_person text,
  created_at text not null,
  resolved_at text
);
insert into pending_requests_next (id, job_id, kind, for_person, created_at, resolved_at)
  select id, job_id, kind, for_person, created_at, resolved_at from pending_requests;
drop table pending_requests;
alter table pending_requests_next rename to pending_requests;
create index pending_requests_open_idx on pending_requests (job_id) where resolved_at is null;
