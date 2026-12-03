-- Models (docs/specs/models.md): what a model file is beyond the columns of the first migration,
-- the workspace's and spaces' model providers (no secret values; keys live in the secret stores),
-- and each node's hardware benchmark.

-- JSON: { file, parts, mmproj, sha256, quantisation, architecture, kvBytesPerToken, repo }.
alter table models add column details text not null default '{}';
create unique index models_node_name_idx on models (node_id, name);

-- A provider the workspace (space_id null) or one space may use. `secret_name` names the key in the
-- workspace secrets (space_id null) or the space's secrets; the value is never here.
create table model_providers (
  id text not null primary key,
  name text not null,
  kind text not null check (kind in ('openai_compatible', 'anthropic', 'openrouter', 'google')),
  base_url text not null,
  secret_name text not null,
  space_id text,
  models text not null default '[]',
  created_by text,
  created_at text not null,
  updated_at text not null,
  last_used_at text
);
create unique index model_providers_scope_name_idx on model_providers (coalesce(space_id, ''), name);

-- The latest hardware benchmark per node, and measured tokens per second per model (JSON).
create table node_benchmarks (
  node_id text not null primary key references nodes (id) on delete cascade,
  result text not null,
  measured_at text not null
);
