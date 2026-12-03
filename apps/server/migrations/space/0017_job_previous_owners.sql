-- The people a job belonged to before it was taken over (jobs.md section 9, "Taking over a job"), as JSON
-- `[{ id, until }]`, oldest first. Null for a job that has only had one owner.
alter table jobs add column previous_owners text;
