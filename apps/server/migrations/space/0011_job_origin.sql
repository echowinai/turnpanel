-- Where a job came from when nobody started it, as JSON: `{"kind":"harness_subagent","callId":...}` for a sub-agent
-- its parent's harness ran (docs/specs/jobs.md section 3, "Built-in sub-agents"). Null for every other job.
alter table jobs add column origin text;
