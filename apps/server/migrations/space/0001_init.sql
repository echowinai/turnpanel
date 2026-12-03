-- Space database (docs/specs/data-schemas.md section 3). Lives on the home node only and is never replicated.
-- Times are ISO strings in UTC. JSON columns are validated by the caller with the zod schema in packages/api.

create table space_settings (
  key text not null primary key,
  value text not null
);

create table linux_users (
  user_id text not null primary key,
  uid integer not null unique,
  username text not null unique
);

create table jobs (
  id text not null primary key,
  title text,
  harness text not null,
  model text,
  owner_id text not null,
  created_by text not null,
  status text not null,
  parent_job_id text references jobs (id) on delete set null,
  workdir text,
  permission_mode text,
  last_seq integer not null default 0,
  archived_at text,
  created_at text not null,
  updated_at text not null
);
create index jobs_status_idx on jobs (status);
create index jobs_owner_idx on jobs (owner_id, updated_at);
create index jobs_parent_idx on jobs (parent_job_id);

-- Append-only (job-events.md); seq is dense per job.
create table job_events (
  job_id text not null references jobs (id) on delete cascade,
  seq integer not null,
  id text not null unique,
  at text not null,
  turn_id text,
  kind text not null,
  data text not null,
  primary key (job_id, seq)
) without rowid;
create index job_events_turn_idx on job_events (job_id, turn_id);

create table job_blobs (
  id text not null primary key,
  job_id text not null references jobs (id) on delete cascade,
  bytes integer not null,
  path text not null
);
create index job_blobs_job_id_idx on job_blobs (job_id);

create table pending_requests (
  id text not null primary key,
  job_id text not null references jobs (id) on delete cascade,
  kind text not null check (kind in ('approval', 'question')),
  for_person text,
  created_at text not null,
  resolved_at text
);
create index pending_requests_open_idx on pending_requests (job_id) where resolved_at is null;

create table secrets (
  id text not null primary key,
  name text not null,
  scope text not null check (scope in ('space', 'person')),
  user_id text,
  mode text not null check (mode in ('proxy', 'env', 'file', 'broker')),
  binding text not null default '{}',
  ciphertext blob not null,
  nonce blob not null,
  created_by text,
  created_at text not null,
  updated_at text not null,
  last_used_at text,
  check ((scope = 'person') = (user_id is not null))
);
-- A name is unique within its scope; coalesce makes the space scope (null user) participate.
create unique index secrets_name_scope_idx on secrets (name, scope, coalesce(user_id, ''));

create table env_vars (
  name text not null,
  value text not null,
  scope text not null check (scope in ('space', 'person')),
  user_id text,
  check ((scope = 'person') = (user_id is not null))
);
create unique index env_vars_name_scope_idx on env_vars (name, scope, coalesce(user_id, ''));

create table memory_index (
  path text not null primary key,
  name text not null,
  description text,
  kind text not null,
  pinned integer not null default 0 check (pinned in (0, 1)),
  updated_at text not null,
  content_hash text not null
);

-- The dimension (384) follows the memory embedder. If the embedder changes, a later migration
-- drops and recreates this table at the new dimension and the index is rebuilt from the files.
create virtual table memory_vectors using vec0(
  path text primary key,
  embedding float[384]
);

create table skills (
  id text not null primary key,
  name text not null unique,
  path text not null,
  current_revision integer not null default 0,
  review_policy text not null check (review_policy in ('apply', 'propose'))
);

create table skill_revisions (
  id text not null primary key,
  skill_id text not null references skills (id) on delete cascade,
  revision integer not null,
  status text not null check (status in ('applied', 'proposed', 'rejected')),
  author text not null,
  created_at text not null,
  patch text not null,
  unique (skill_id, revision)
);

create table automations (
  id text not null primary key,
  file text not null unique,
  definition_hash text not null,
  valid integer not null default 1 check (valid in (0, 1)),
  error text,
  enabled integer not null default 1 check (enabled in (0, 1)),
  next_run_at text,
  last_run_at text,
  webhook_secret_hash text,
  run_as_consent text,
  created_at text not null
);
create index automations_next_run_idx on automations (next_run_at) where enabled = 1;

create table automation_runs (
  id text not null primary key,
  automation_id text not null references automations (id) on delete cascade,
  started_at text not null,
  ended_at text,
  status text not null,
  job_id text references jobs (id) on delete set null,
  output_blob_id text
);
create index automation_runs_automation_idx on automation_runs (automation_id, started_at);

create table apps (
  id text not null primary key,
  version text not null,
  manifest text not null,
  grants text not null default '{}',
  installed_by text,
  installed_at text not null,
  enabled integer not null default 1 check (enabled in (0, 1))
);

create table app_person_storage (
  app_id text not null references apps (id) on delete cascade,
  user_id text not null,
  key text not null,
  value text not null,
  version integer not null default 1,
  primary key (app_id, user_id, key)
);

create table harness_installs (
  harness text not null primary key,
  version text not null,
  installed_at text not null,
  installed_by text
);

create table harness_logins (
  user_id text not null,
  harness text not null,
  account_label text,
  state text not null,
  checked_at text,
  primary key (user_id, harness)
);

create table host_folders (
  id text not null primary key,
  host_path text not null,
  mount_name text not null unique,
  mode text not null check (mode in ('ro', 'rw')),
  added_by text,
  added_at text not null
);

create table integrations (
  id text not null primary key,
  target text not null,
  route text not null,
  kind text not null,
  owner text not null,
  settings text not null default '{}',
  state text not null,
  last_used_at text,
  created_by text,
  created_at text not null
);

create table extensions_installed (
  extension_id text not null primary key,
  version text not null,
  source text not null,
  signature_ok integer not null check (signature_ok in (0, 1)),
  resources text not null default '[]',
  installed_by text,
  installed_at text not null
);

create table web_settings (
  provider text not null primary key,
  secret_id text
);
