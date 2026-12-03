-- Cluster directory (docs/specs/data-schemas.md section 2).
-- Times are ISO strings in UTC. JSON columns are validated by the caller with the zod schema in packages/api.
-- Raft tables are not here: the Raft implementation owns them.

create table workspace (
  id text not null primary key,
  name text not null,
  created_at text not null,
  settings text not null default '{}'
);

create table workspace_settings_managed (
  key text not null primary key,
  source text not null check (source in ('env', 'file'))
);

create table account_connection (
  id text not null primary key,
  account_email text not null,
  plan text,
  features text not null default '{}',
  token_secret_id text,
  connected_by text not null,
  connected_at text not null,
  checked_at text
);

create table nodes (
  id text not null primary key,
  name text not null,
  public_key text not null unique,
  cert_fingerprint text not null,
  platform text not null,
  arch text not null,
  capabilities text not null default '{}',
  voter integer not null default 0 check (voter in (0, 1)),
  witness integer not null default 0 check (witness in (0, 1)),
  addresses text not null default '[]',
  joined_at text not null,
  joined_by text,
  -- A removed node's row stays so its key is refused forever.
  removed_at text
);

create table node_keys (
  node_id text not null primary key references nodes (id) on delete cascade,
  wrapped_data_key blob not null
);

-- Better Auth tables (core, emailOTP, passkey, admin, apiKey, deviceAuthorization).
-- Names, quoting and types follow the generator output recorded in docs/spikes/storage.md.
-- The organization plugin is not used, so there is no organization/member/invitation table
-- and no session.activeOrganizationId column.

create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "role" text, "banned" integer, "banReason" text, "banExpires" date);

create table "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade, "impersonatedBy" text);

create table "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);

create table "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);

create table "passkey" ("id" text not null primary key, "name" text, "publicKey" text not null, "userId" text not null references "user" ("id") on delete cascade, "credentialID" text not null, "counter" integer not null, "deviceType" text not null, "backedUp" integer not null, "transports" text, "createdAt" date, "aaguid" text);

create table "apikey" ("id" text not null primary key, "configId" text not null, "name" text, "start" text, "referenceId" text not null, "prefix" text, "key" text not null, "refillInterval" integer, "refillAmount" integer, "lastRefillAt" date, "enabled" integer, "rateLimitEnabled" integer, "rateLimitTimeWindow" integer, "rateLimitMax" integer, "requestCount" integer, "remaining" integer, "lastRequest" date, "expiresAt" date, "createdAt" date not null, "updatedAt" date not null, "permissions" text, "metadata" text);

create table "deviceCode" ("id" text not null primary key, "deviceCode" text not null, "userCode" text not null, "userId" text, "expiresAt" date not null, "status" text not null, "lastPolledAt" date, "pollingInterval" integer, "clientId" text, "scope" text);

create index "session_userId_idx" on "session" ("userId");
create index "account_userId_idx" on "account" ("userId");
create index "verification_identifier_idx" on "verification" ("identifier");
create index "passkey_userId_idx" on "passkey" ("userId");
create index "passkey_credentialID_idx" on "passkey" ("credentialID");
create index "apikey_configId_idx" on "apikey" ("configId");
create index "apikey_referenceId_idx" on "apikey" ("referenceId");
create index "apikey_key_idx" on "apikey" ("key");
create unique index "deviceCode_deviceCode_uidx" on "deviceCode" ("deviceCode");
create unique index "deviceCode_userCode_uidx" on "deviceCode" ("userCode");

-- TurnPanel's own people and access tables.

create table people (
  user_id text not null primary key references "user" ("id") on delete cascade,
  role text not null check (role in ('owner', 'admin', 'auditor', 'member')),
  short_id text not null unique,
  created_at text not null,
  removed_at text
);
-- Exactly one owner.
create unique index people_one_owner on people (role) where role = 'owner';

create table identities (
  user_id text not null references "user" ("id") on delete cascade,
  provider text not null,
  subject text not null,
  primary key (provider, subject)
);
create index identities_user_id_idx on identities (user_id);

create table spaces (
  id text not null primary key,
  name text not null,
  icon text,
  kind text not null check (kind in ('regular', 'super')),
  home_node_id text not null references nodes (id),
  resources text not null default '{}',
  network_policy text not null default '{}',
  image_version text,
  created_at text not null,
  created_by text,
  archived_at text
);
create index spaces_home_node_id_idx on spaces (home_node_id);

create table space_members (
  space_id text not null references spaces (id) on delete cascade,
  user_id text not null references "user" ("id") on delete cascade,
  role text not null check (role in ('viewer', 'member', 'admin')),
  added_by text,
  added_at text not null,
  primary key (space_id, user_id)
);
create index space_members_user_id_idx on space_members (user_id);

create table api_key_scopes (
  -- Better Auth apikey.id; the key row is removed by Better Auth, so the scope row follows it.
  key_id text not null primary key references "apikey" ("id") on delete cascade,
  scope text not null check (scope in ('read', 'act', 'manage')),
  space_ids text not null default '[]'
);

create table rail_layouts (
  user_id text not null primary key references "user" ("id") on delete cascade,
  "order" text not null default '[]',
  more text not null default '[]'
);

create table notifications (
  id text not null primary key,
  user_id text not null references "user" ("id") on delete cascade,
  type text not null,
  space_id text references spaces (id) on delete cascade,
  title text not null,
  body text,
  link text,
  source text,
  created_at text not null,
  read_at text
);
create index notifications_user_created_idx on notifications (user_id, created_at);
create index notifications_created_at_idx on notifications (created_at);

create table notification_preferences (
  user_id text not null references "user" ("id") on delete cascade,
  type text not null,
  push integer not null default 1 check (push in (0, 1)),
  app integer not null default 1 check (app in (0, 1)),
  email integer not null default 0 check (email in (0, 1)),
  quiet_hours text,
  primary key (user_id, type)
);

create table push_subscriptions (
  id text not null primary key,
  user_id text not null references "user" ("id") on delete cascade,
  endpoint text not null unique,
  keys text not null,
  device_label text,
  created_at text not null,
  last_ok_at text
);
create index push_subscriptions_user_id_idx on push_subscriptions (user_id);

create table integration_templates (
  id text not null primary key,
  target text not null,
  route text not null,
  settings text not null default '{}',
  created_by text
);

create table extension_catalog (
  extension_id text not null,
  version text not null,
  package blob not null,
  published_by text,
  published_at text not null,
  primary key (extension_id, version)
);

create table space_moves (
  space_id text not null references spaces (id) on delete cascade,
  from_node text not null references nodes (id),
  to_node text not null references nodes (id),
  state text not null,
  started_at text not null,
  finished_at text,
  error text,
  primary key (space_id, started_at)
);

create table models (
  id text not null primary key,
  node_id text not null references nodes (id) on delete cascade,
  name text not null,
  source text not null,
  bytes integer,
  context_length integer,
  capabilities text not null default '{}',
  state text not null check (state in ('downloading', 'ready', 'failed')),
  keep_loaded integer not null default 0 check (keep_loaded in (0, 1)),
  added_by text,
  added_at text not null
);
create index models_node_id_idx on models (node_id);

create table workspace_secrets (
  id text not null primary key,
  name text not null unique,
  mode text not null,
  binding text not null default '{}',
  ciphertext blob not null,
  nonce blob not null,
  space_ids text not null default '[]',
  created_by text,
  created_at text not null,
  updated_at text not null,
  last_used_at text
);

-- identity.md section 6: invitations and one-time setup links. Only hashes of the tokens are stored.
create table invitations (
  id text not null primary key,
  email text not null,
  role text not null check (role in ('admin', 'auditor', 'member')),
  spaces text not null default '[]',
  token_hash text not null unique,
  created_by text not null references "user" ("id"),
  created_at text not null,
  expires_at text not null,
  accepted_at text
);
create index invitations_email_idx on invitations (email);

create table setup_links (
  token_hash text not null primary key,
  created_at text not null,
  expires_at text not null,
  used_at text
);
