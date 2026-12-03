-- Reading a thread a page at a time (docs/specs/job-events.md section 4): the requests still open before a page,
-- the turns and usage before it, and the final message that supersedes a page's deltas are found by kind, so
-- none of them scans the job's whole history.
create index job_events_kind_idx on job_events (job_id, kind, seq);
