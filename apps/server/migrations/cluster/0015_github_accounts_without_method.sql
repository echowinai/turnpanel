-- Rebuilds github_accounts in the shape 0013 now makes. An earlier draft of 0013 also had a required `method`
-- column (a device sign-in that was dropped for tokens), and a database made from it couldn't save a sign-in.
-- On a database made from the current 0013 this changes nothing.
create table github_accounts_rebuilt (
  person_id text not null primary key references people (user_id) on delete cascade,
  secret_id text not null,
  github_id integer not null,
  login text not null,
  name text,
  signed_in_at text not null
);
insert into github_accounts_rebuilt (person_id, secret_id, github_id, login, name, signed_in_at)
  select person_id, secret_id, github_id, login, name, signed_in_at from github_accounts;
drop table github_accounts;
alter table github_accounts_rebuilt rename to github_accounts;
