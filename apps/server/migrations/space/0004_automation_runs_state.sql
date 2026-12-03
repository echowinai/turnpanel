-- What an automation run needs beyond data-schemas.md's first columns: why it started, when it was
-- due, how it ended, and which attempt it was (automations.md §5, §6).
alter table automation_runs add column trigger text;
alter table automation_runs add column scheduled_for text;
alter table automation_runs add column reason text;
alter table automation_runs add column exit_code integer;
alter table automation_runs add column attempt integer not null default 1;

-- The `shared:<program>` storage behind `turnpanel state get|set` (cli.md §2).
create table program_state (
  namespace text not null,
  key text not null,
  value text not null,
  updated_at text not null,
  updated_by text,
  primary key (namespace, key)
);
