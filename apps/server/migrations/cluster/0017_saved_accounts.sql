-- A person's several accounts with a harness or GitHub (harnesses.md section 6, "Several accounts"; secrets.md
-- section 6). `service` is a harness id or 'github'. The account in use (`active` 1) keeps its credential where it
-- always has (`harness_accounts`, or the person's GH_TOKEN secret), so its `credential` here is null; the others keep
-- theirs here, sealed under the workspace data key with `saved-account:<person>:<service>:<id>` as associated data.
-- `position` is the order automatic switching follows; `rotation` 0 leaves an account out of it. `limited_until` is
-- set while an account is out of usage as far as TurnPanel saw, so switching passes over it.
create table saved_accounts (
  id text not null primary key,
  person_id text not null references people (user_id) on delete cascade,
  service text not null,
  name text,
  account_label text,
  meta text not null default '{}',
  credential blob,
  nonce blob,
  active integer not null default 0,
  rotation integer not null default 1,
  position integer not null default 0,
  limited_at text,
  limited_until text,
  signed_in_at text,
  created_at text not null,
  updated_at text not null
);
create index saved_accounts_by_person on saved_accounts (person_id, service, position);

-- Whether a person switches accounts automatically for a service. Off unless they turn it on.
create table account_rotation (
  person_id text not null references people (user_id) on delete cascade,
  service text not null,
  enabled integer not null default 0,
  updated_at text not null,
  primary key (person_id, service)
);
