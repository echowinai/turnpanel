-- One-time repairs of stored data that run in the background after a space opens (jobs.md, ticket #134).
-- A row means the repair finished in this database, so a restart doesn't run it again.
create table startup_repairs (
  name text not null primary key,
  completed_at text not null
);
