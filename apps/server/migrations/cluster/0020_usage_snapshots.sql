-- The last usage reading of each of a person's harness accounts (harnesses.md section 9, "Snapshots"), so the Usage
-- widget, `harnesses.usage` and jobs have numbers at once after a restart instead of waiting for a slow or rate
-- limited provider. `scope` is '' for a sign-in kept for the person, else the space it is kept in. `account_key` is
-- the saved account's id, or `signin:<signed_in_at>` for a harness whose accounts TurnPanel doesn't list. `reading`
-- is the row `harnesses.usage` gave (windows, resets, note), never a credential; `checked_at` is when it was fetched.
create table usage_snapshots (
  person_id text not null references people (user_id) on delete cascade,
  harness text not null,
  scope text not null default '',
  account_key text not null,
  reading text not null,
  checked_at text not null,
  updated_at text not null,
  primary key (person_id, harness, scope, account_key)
);
