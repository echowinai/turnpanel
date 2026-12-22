alter table director_settings add column delegate_job_decisions integer not null default 0 check (delegate_job_decisions in (0, 1));
