-- Sign in with TurnPanel (identity.md sections 2 and 3.1). Until now the only `turnpanel` identities were the ones the v1
-- importer wrote from v1 account ids, which prove nothing in a v2 workspace; they become `turnpanel-v1` so that
-- `turnpanel` is free for accounts linked through the sign-in flow. This runs before any real link can exist.
-- `label` and `linked_at` say which TurnPanel account a link is (its email at the time) and when it was made.
update identities set provider = 'turnpanel-v1' where provider = 'turnpanel';
alter table identities add column label text;
alter table identities add column linked_at text;
-- A person has at most one linked TurnPanel account; (provider, subject) is already unique, so an account links to one person.
create unique index identities_one_turnpanel on identities (user_id) where provider = 'turnpanel';
