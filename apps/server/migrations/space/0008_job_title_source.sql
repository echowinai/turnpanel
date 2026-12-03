-- How a job's title came to be (docs/specs/jobs.md section 3, Titles): first_line, harness, generated or manual.
-- A manual title is never replaced by an automatic one.
alter table jobs add column title_source text not null default 'first_line';
