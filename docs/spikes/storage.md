# Storage spike: SQLite driver

Run on Node v24.18.0, macOS arm64, 2026-10-25. Prototypes live in the session scratchpad (`spike-storage/q1.mjs`, `q3.mjs`, `q4*.mjs`); nothing here touches the repo code.

## Recommendation

1. Use **`node:sqlite`** for the cluster directory and space databases. It passes every test `better-sqlite3` 13.0.3 passes, loads `sqlite-vec`, is accepted directly by Better Auth, and adds no native build step.
2. For per-app databases (apps.md), use **`node:sqlite` with `setAuthorizer`, `defensive: true`, `limits.attach = 0` and `allowExtension: false`**, one connection per app file in a worker thread. It denied ATTACH, VACUUM INTO, load_extension and non-allow-listed PRAGMAs in the test. `better-sqlite3` has no authorizer, so ATTACH escapes it. No WASM build is needed; apps.md can drop the WASM-first wording.
3. `node:sqlite` is "Stability 1.2 - Release candidate" in the Node 24 docs and printed no ExperimentalWarning on 24.18. Pin Node >= 24.18 (`setAuthorizer` needs 24.10, `limits` needs 24.15, `serialize` 24.16).
4. Better Auth session tokens are stored in clear. identity.md already allows a hook; it is not a trivial one (see Q3).
5. Fallback if `node:sqlite` regresses: `better-sqlite3` for the trusted databases only (same SQL, same extension), keeping app databases on `node:sqlite`.

## Q1. Pragmas, transactions, prepared statements, 10k inserts

Versions: `node:sqlite` bundles SQLite 3.53.1; `better-sqlite3` 13.0.3 bundles 3.53.4.

Command: `node q1.mjs`. Both drivers: `journal_mode=wal`, `foreign_keys=1`, `busy_timeout=5000` took effect; a violating insert threw `FOREIGN KEY constraint failed`; ROLLBACK left the row count unchanged; prepared statements with bound parameters worked.

| Driver                              | 10k inserts in one transaction |
| ----------------------------------- | ------------------------------ |
| `node:sqlite` (manual BEGIN/COMMIT) | 2.2 ms                         |
| `better-sqlite3` (`db.transaction`) | 3.7 ms                         |

Differences in ergonomics: `better-sqlite3` has `db.transaction()`, `db.pragma()` and `.get()` returns undefined for no row; `node:sqlite` needs our own small `transaction()` helper (BEGIN IMMEDIATE, COMMIT, ROLLBACK, savepoints for nesting) and returns `undefined` or a null-prototype object. The storage layer should wrap both behind one interface anyway ("one storage layer"). `better-sqlite3` is compiled with `SQLITE_DEFAULT_FOREIGN_KEYS=1`, FTS5, JSON1; `node:sqlite` also has FTS5 (tested: `create virtual table ... using fts5` works).

## Q2. sqlite-vec 0.1.9

Command: `node q1.mjs` (vec section). Both drivers printed `vec_version v0.1.9` and returned the right KNN result for `create virtual table v using vec0(path text primary key, emb float[4])` with `where emb match ? and k=2`: `[{"path":"a","distance":0},{"path":"c","distance":0.1414}]`.

- `better-sqlite3`: `sqliteVec.load(db)`.
- `node:sqlite`: `new DatabaseSync(file, { allowExtension: true })` then `db.loadExtension(sqliteVec.getLoadablePath())`. Without `allowExtension`, `loadExtension` throws `extension loading is not allowed`.
- Loading is per connection and the prebuilt binary comes from the `sqlite-vec-darwin-arm64` optional package. Linux and Windows packages exist upstream but were not run here.
- Open the space database with `allowExtension: true` only for the one load call: call `db.enableLoadExtension(false)` afterwards (method exists) so SQL `load_extension()` stays off. Not exercised for the app databases, which never enable it.

## Q3. Better Auth 1.7.13

Packages: `better-auth@1.7.13`, `@better-auth/passkey@1.7.13`, `@better-auth/api-key@1.7.13`. emailOTP, admin, organization and deviceAuthorization ship inside `better-auth/plugins`.

Driver acceptance (read from `@better-auth/kysely-adapter/dist/index.mjs`): it detects a `better-sqlite3` object (via `"aggregate" in db`), and `node:sqlite` `DatabaseSync` (dynamic import of `node:sqlite`, `instanceof DatabaseSync`, then its own `NodeSqliteDialect`). Both are passed directly as `database:`.

Run (`node q3.mjs node` and `node q3.mjs bs`): create tables from `ddl.sql` with plain `exec`, then `betterAuth({ database, emailAndPassword: { enabled: true }, plugins: [...] })`, then `auth.api.signUpEmail` and `signInEmail`. Both drivers: sign up and sign in succeeded and rows landed in `user`, `account`, `session`. Passwords are scrypt-hashed in `account.password`.

**Session tokens are stored in clear.** `select token from session` returned the same 32-char value that `signInEmail` returned (and that goes into the cookie, signed with the secret). There is no built-in option to hash them. Making this hashed means a `databaseHooks` pair (hash on create, plus a lookup path that hashes the cookie token before the query), which Better Auth does not support cleanly; plan on either accepting clear tokens in a file that is already `0600` and host-local, or a custom adapter wrapper on the `session` model. identity.md §1 should say which. Other secrets: API keys are hashed by default (`disableKeyHashing` false); emailOTP `storeOTP` defaults to plain, so set `storeOTP: "hashed"` to meet identity.md §3 ("stored hashed"); the device code and `verification.value` are stored as given.

DDL notes:
- Generated with `getMigrations(opts).compileMigrations()` from `better-auth/db/migration`, which targets the Kysely SQLite dialect.
- Dates are declared `date` (SQLite affinity NUMERIC) and Better Auth writes ISO strings; booleans are `integer`.
- Column names are camelCase and quoted, and ids are `text` (no autoincrement).
- Table names the plugins pick: `passkey`, `organization`, `member`, `invitation`, `apikey`, `deviceCode`. emailOTP adds no table (uses `verification`); admin adds columns to `user` (`role`, `banned`, `banReason`, `banExpires`) and `session` (`impersonatedBy`); organization adds `session.activeOrganizationId`. The organization plugin was used without teams or dynamic roles; enabling those adds tables. TurnPanel's own spaces and roles live in data-schemas.md §2, so consider whether the `organization` plugin is wanted at all.
- Better Auth did not run any DDL itself in the sign-up test, which confirms hand-written migrations work.

## Q4. Isolated app databases

Command: `node q4.mjs`, `q4b.mjs`, `q4c.mjs`, `q4d.mjs`.

**`node:sqlite`** exposes `setAuthorizer(cb)` (added 24.10), `enableDefensive`, `limits` (24.15, includes `attach`), and `allowExtension`. Test configuration: `defensive: true, allowExtension: false, limits: { attach: 0 }`, authorizer denying `SQLITE_ATTACH`, `SQLITE_DETACH` and any `SQLITE_PRAGMA` outside `foreign_keys, busy_timeout, user_version, table_info`:

```
DENIED ATTACH DATABASE '/tmp/evil.db' AS e     -> not authorized
DENIED VACUUM INTO '/tmp/evil2.db'             -> authorization denied
DENIED PRAGMA journal_mode=DELETE              -> not authorized
DENIED PRAGMA writable_schema=ON               -> not authorized
OK     PRAGMA user_version=3
DENIED select load_extension('x')              -> not authorized
OK     insert into t values(1)
```
No file appeared under `/tmp`. Caveats: the authorizer is a JS callback invoked at prepare time, so it only guards statements prepared on that connection (fine, it is the only connection); app code never gets the handle. Set WAL and busy_timeout before installing the authorizer, and allow-list `PRAGMA` names per call (the `a1` argument).

**`better-sqlite3`**: no authorizer or limits API (`'setAuthorizer' in db` is false). `ATTACH DATABASE '/tmp/evil-bs.db'` succeeded and created the file. `load_extension` is refused by default and defensive mode is on, but ATTACH escape alone rules it out for app databases.

**WASM (not needed, tested for completeness):**
- `node-sqlite3-wasm` 0.8.x uses a Node-fs VFS: `ATTACH '/private/tmp/wasm-evil.db'` created a real file. No authorizer exposed. Rejected. 10k inserts: 19 ms.
- `@sqlite.org/sqlite-wasm` 3.54.1 exposes `sqlite3_set_authorizer`, but under Node only has in-memory databases (ATTACH to a path failed with SQLITE_CANTOPEN); persistence would mean serialising the whole database through the host. 10k inserts: 44 ms. Not worth the complexity given `node:sqlite` works.

## Q5. node:sqlite status

`require('node:sqlite')` and `new DatabaseSync(...)` on v24.18.0 printed no warning (stderr was captured with `2>&1`). The Node v24.x docs (`doc/api/sqlite.md`) say `Stability: 1.2 - Release candidate`. `DatabaseSync` also has `backup`, `serialize`, `createSession` and `applyChangeset` available. Risk: API still can change before 2 (stable); mitigated by the storage-layer wrapper.

## Better Auth SQLite DDL (migration 0001 input)

Generated for emailOTP, passkey, admin, organization, apiKey and deviceAuthorization. Our migration should keep it verbatim, or normalise `date` to `text` (Better Auth writes ISO strings either way).

```sql
create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "role" text, "banned" integer, "banReason" text, "banExpires" date);

create table "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade, "impersonatedBy" text, "activeOrganizationId" text);

create table "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);

create table "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);

create table "passkey" ("id" text not null primary key, "name" text, "publicKey" text not null, "userId" text not null references "user" ("id") on delete cascade, "credentialID" text not null, "counter" integer not null, "deviceType" text not null, "backedUp" integer not null, "transports" text, "createdAt" date, "aaguid" text);

create table "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);

create table "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);

create table "invitation" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "email" text not null, "role" text, "status" text not null, "expiresAt" date not null, "createdAt" date not null, "inviterId" text not null references "user" ("id") on delete cascade);

create table "apikey" ("id" text not null primary key, "configId" text not null, "name" text, "start" text, "referenceId" text not null, "prefix" text, "key" text not null, "refillInterval" integer, "refillAmount" integer, "lastRefillAt" date, "enabled" integer, "rateLimitEnabled" integer, "rateLimitTimeWindow" integer, "rateLimitMax" integer, "requestCount" integer, "remaining" integer, "lastRequest" date, "expiresAt" date, "createdAt" date not null, "updatedAt" date not null, "permissions" text, "metadata" text);

create table "deviceCode" ("id" text not null primary key, "deviceCode" text not null, "userCode" text not null, "userId" text, "expiresAt" date not null, "status" text not null, "lastPolledAt" date, "pollingInterval" integer, "clientId" text, "scope" text);

create index "session_userId_idx" on "session" ("userId");

create index "account_userId_idx" on "account" ("userId");

create index "verification_identifier_idx" on "verification" ("identifier");

create index "passkey_userId_idx" on "passkey" ("userId");

create index "passkey_credentialID_idx" on "passkey" ("credentialID");

create index "member_organizationId_idx" on "member" ("organizationId");

create index "member_userId_idx" on "member" ("userId");

create index "invitation_organizationId_idx" on "invitation" ("organizationId");

create index "invitation_email_idx" on "invitation" ("email");

create index "apikey_configId_idx" on "apikey" ("configId");

create index "apikey_referenceId_idx" on "apikey" ("referenceId");

create index "apikey_key_idx" on "apikey" ("key");

create unique index "deviceCode_deviceCode_uidx" on "deviceCode" ("deviceCode");

create unique index "deviceCode_userCode_uidx" on "deviceCode" ("userCode");
```
