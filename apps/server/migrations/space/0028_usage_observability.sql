-- No historical scan in migrations. The bounded background backfill uses primary-key checkpoints.
create table usage_records (
  event_id text primary key, at text not null, job text not null,
  dimensions text not null, tokens text not null, price text, costs text not null,
  cost real not null, savings real not null, unpriced integer not null, gaps integer not null
);
create index usage_records_at on usage_records(at);
create table usage_rollups (
  hour text not null, dimension_key text not null,
  org text not null, space text not null, harness text not null, model text not null,
  account text not null, user text not null, automation text not null, app text not null,
  job text not null, root text not null, subagent text not null, speed text not null, status text not null,
  input real not null, cacheRead real not null, cacheWrite real not null, cacheWrite5m real not null,
  cacheWrite1h real not null, output real not null, reasoning real not null,
  toolCalls real not null, webSearchCalls real not null,
  costs text not null, cost real not null, savings real not null,
  calls integer not null, unpriced integer not null, gaps integer not null,
  primary key(hour, dimension_key)
);
create index usage_rollups_user_hour on usage_rollups(user, hour);
create index usage_rollups_job_hour on usage_rollups(job, hour);
create table usage_backfill (id integer primary key check(id=1), job text not null, seq integer not null, complete integer not null);
insert into usage_backfill values(1, '', 0, 0);
