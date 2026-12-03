-- The options chosen for a harness's own model (effort, fast mode), as JSON, so a later process starts with them
-- too (docs/specs/harnesses.md section 3, Models). Null when none were chosen.
alter table jobs add column model_options text;
