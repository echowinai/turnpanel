-- The jobs each person pinned to the top of their job list (docs/specs/jobs.md section 3, "Pins"). An archived or
-- deleted job drops out.
create table job_pins (
  user_id text not null,
  job_id text not null references jobs (id) on delete cascade,
  pinned_at text not null,
  primary key (user_id, job_id)
);
create index job_pins_job_idx on job_pins (job_id);
