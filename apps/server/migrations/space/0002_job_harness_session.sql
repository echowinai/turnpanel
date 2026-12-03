-- The harness's own session reference (pi's session id, Claude Code's session id), so a
-- later process can resume the conversation after the harness process stopped (jobs.md §3).
alter table jobs add column harness_session text;
