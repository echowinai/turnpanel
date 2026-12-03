-- One-time sign-in links (identity.md section 6): `turnpanel setup` and `turnpanel signin-link` on the node print
-- one, for a person who can't sign in from where they are yet. Shell access to the node is what vouches for it, as
-- for `turnpanel users reset`. Only the token's hash is kept.
create table signin_links (
  token_hash text not null primary key,
  person_id text not null,
  created_at text not null,
  expires_at text not null,
  used_at text
);
