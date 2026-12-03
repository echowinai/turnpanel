-- A job's background tasks (docs/specs/job-events.md `task.updated`, jobs.md section 3), as JSON: the running ones
-- and those that ended in the latest turn. Null when there are none.
alter table jobs add column tasks text;
