-- What a webhook automation remembers between calls (automations.md §3): the deliveries it already accepted, so a
-- sender's retry isn't run twice, and the job each group of calls continues (`trigger.group_by`). Rows expire or are
-- capped per automation; deleting the automation, or a group's job, deletes them.
create table automation_webhook_deliveries (
  automation_id text not null references automations (id) on delete cascade,
  key text not null,
  run_id text,
  received_at text not null,
  expires_at text not null,
  primary key (automation_id, key)
);
create index automation_webhook_deliveries_expiry_idx on automation_webhook_deliveries (expires_at);
create index automation_webhook_deliveries_run_idx on automation_webhook_deliveries (run_id);

create table automation_webhook_groups (
  automation_id text not null references automations (id) on delete cascade,
  key text not null,
  job_id text not null references jobs (id) on delete cascade,
  updated_at text not null,
  primary key (automation_id, key)
);
create index automation_webhook_groups_job_idx on automation_webhook_groups (job_id);
