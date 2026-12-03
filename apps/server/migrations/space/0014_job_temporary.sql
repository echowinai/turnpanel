-- A job that archives itself once it settles (docs/specs/jobs.md section 3, "Temporary jobs"): 1, else null.
alter table jobs add column temporary integer;
