-- Account metadata does not contain credentials. Existing tokens and secret ids stay unchanged.
alter table github_accounts add column metadata text not null default '{}';
create table github_space_accounts (
  space_id text not null references spaces (id) on delete cascade,
  member_id text not null,
  owner_id text not null references people (user_id) on delete cascade,
  account_id text not null,
  primary key (space_id, member_id)
);
