alter table memory_maintenance add column reason text;
alter table memory_maintenance add column estimated_tokens integer;
alter table memory_maintenance add column changes text;
alter table memory_maintenance add column batch_run_id integer;

create table memory_learning_seen (
  scope text not null,
  evidence_hash text not null,
  reviewed_at integer not null,
  primary key (scope, evidence_hash)
);

create table memory_maintenance_budget (
  day integer primary key,
  estimated_tokens integer not null
);

alter table memory_index add column workdir text;
alter table memory_maintenance add column input_tokens integer;
alter table memory_maintenance add column output_tokens integer;
