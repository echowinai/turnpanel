-- A person's GitHub account (secrets.md section 6): who GitHub knows them as, and which of their secrets for every
-- space holds the token (`person_secrets`, named GH_TOKEN, environment delivery). The token itself is only there.
create table github_accounts (
  person_id text not null primary key references people (user_id) on delete cascade,
  secret_id text not null,
  github_id integer not null,
  login text not null,
  name text,
  signed_in_at text not null
);
