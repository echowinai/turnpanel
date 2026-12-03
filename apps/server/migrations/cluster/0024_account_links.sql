-- Pages on turnpanel.com the avatar menu links people to (screens.md section 1, added 2026-11-12), from the account
-- readout through the add-on (addon.md section 4): `links` is `{ account, computer }` as JSON, `computer` set for a
-- TurnPanel Cloud computer's connection; `account_user_id` is the TurnPanel account's id, so only the person linked
-- to that account is offered the computer's page.
alter table account_connection add column links text;
alter table account_connection add column account_user_id text;
