-- Page personal reviews by immutable task id, even while the board's priorities and timestamps change.
create index inbox_tasks_pending on inbox_tasks(person_id, id)
  where status = 'needs_action' and resolved_at is null;
