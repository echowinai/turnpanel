-- Whether a connection needs sign-in because the server refused its stored key (integrations.md section 5). Kept
-- with the state so the page still offers a new key after a restart; any later change of state clears it.
alter table integrations add column key_refused integer not null default 0;
