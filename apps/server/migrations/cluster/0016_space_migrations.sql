-- Space migration (space-migration.md §6, data-schemas.md §2): copying a space into a new one. A row survives a
-- restart, and the source's home node carries on from its state. `from_space` and `to_space` are plain ids, since
-- either may be deleted while the record stays. `progress` holds what is being done now and, after a failure, the
-- state Retry carries on from.
create table space_migrations (
  id text not null primary key,
  from_space text not null,
  to_space text,
  options text not null,
  plan text not null,
  state text not null check (state in ('planning', 'creating', 'pausing', 'copying', 'installing', 'starting', 'done', 'failed', 'cancelled')),
  progress text not null default '{}',
  report text,
  started_by text not null,
  started_at text not null,
  finished_at text,
  error text
);
create index space_migrations_from_idx on space_migrations (from_space);
create index space_migrations_to_idx on space_migrations (to_space);
