-- A person's harness accounts (harnesses.md section 6, decided 2026-10-27): a person signs in to a harness once and
-- every space uses it. `credential` is the sign-in TurnPanel keeps (Claude Code's token, Codex's auth.json), sealed
-- under the workspace data key with `harness-account:<person>:<harness>:<space>` as its associated data, and null
-- when the sign-in stays in a home folder (Cursor, whose rows name their space). `space_id` is '' for a sign-in that
-- counts in every space. `version` goes up with every new credential, so a node writing back a refreshed copy never
-- replaces a newer one. Replaces the space databases' `harness_logins`.
create table harness_accounts (
  person_id text not null references people (user_id) on delete cascade,
  harness text not null,
  space_id text not null default '',
  state text not null check (state in ('signed_in', 'signed_out', 'pending', 'unknown')),
  account_label text,
  credential blob,
  nonce blob,
  version integer not null default 0,
  checked_at text,
  signed_in_at text,
  updated_at text not null,
  primary key (person_id, harness, space_id)
);

-- Secrets that belong to a person in every space (secrets.md section 1, "Personal, workspace-wide"): provider API keys
-- for harnesses, saved once. Sealed under the workspace data key with `person-secret:<id>` as associated data.
create table person_secrets (
  id text not null primary key,
  person_id text not null references people (user_id) on delete cascade,
  name text not null,
  mode text not null,
  binding text not null default '{}',
  ciphertext blob not null,
  nonce blob not null,
  created_at text not null,
  updated_at text not null,
  last_used_at text,
  unique (person_id, name)
);
