-- One-time wakes a Director sets for itself, in its private space (director.md section 6.1).
create table director_wakes (
  id text not null primary key,
  job_id text not null,
  kind text not null,
  reason text not null,
  space_id text,
  target text,
  due_at text not null,
  on_expiry text not null default 'quiet',
  status text not null default 'pending',
  matched text,
  note_id text,
  created_at text not null,
  ended_at text,
  ended_reason text
);

create index director_wakes_waiting
  on director_wakes(status, due_at)
  where status in ('pending', 'matched');
