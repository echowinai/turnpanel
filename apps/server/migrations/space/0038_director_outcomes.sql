-- Outcome-driven goals, time-series measurements and experiment cycles in a Director space (director.md).
create table director_outcomes (
  id text not null primary key,
  title text not null,
  description text not null,
  status text not null default 'active',
  space_ids text not null default '[]',
  metric_name text not null,
  metric_unit text not null,
  direction text not null default 'increase',
  baseline_value real not null,
  current_value real not null,
  target_value real not null,
  measure_mode text not null,
  measure_spec text not null,
  check_interval_minutes integer not null default 1440,
  next_check_at text,
  deadline_at text,
  budget_usd real,
  boundaries text not null,
  context text,
  autonomy text not null default 'propose_each_cycle',
  stalled_cycles integer not null default 0,
  max_stalled_cycles integer not null default 3,
  created_at text not null,
  updated_at text not null
);

create index director_outcomes_due
  on director_outcomes(status, next_check_at)
  where status = 'active' and next_check_at is not null;

create table director_outcome_measurements (
  id text not null primary key,
  outcome_id text not null references director_outcomes(id) on delete cascade,
  value real not null,
  delta real not null,
  source_kind text not null,
  source_ref text,
  note text,
  recorded_at text not null
);

create index director_outcome_measurements_by_outcome
  on director_outcome_measurements(outcome_id, recorded_at desc);

create table director_outcome_cycles (
  id text not null primary key,
  outcome_id text not null references director_outcomes(id) on delete cascade,
  cycle_number integer not null,
  hypothesis text not null,
  plan text not null,
  status text not null default 'proposed',
  space_id text,
  job_ids text not null default '[]',
  automation_ids text not null default '[]',
  app_ids text not null default '[]',
  before_value real,
  after_value real,
  learnings text,
  created_at text not null,
  completed_at text
);

create unique index director_outcome_cycles_number
  on director_outcome_cycles(outcome_id, cycle_number);
