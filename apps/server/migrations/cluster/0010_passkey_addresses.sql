-- A passkey belongs to the address it was made on (identity.md section 3). Better Auth's `passkey` table doesn't
-- record it, so the host name the passkey was made on is kept alongside, for the profile's list. A passkey made
-- before this table has no row and is listed without an address.
create table passkey_addresses (
  passkey_id text not null primary key references "passkey" ("id") on delete cascade,
  address text not null
);
