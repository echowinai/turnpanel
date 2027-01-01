# Data schemas

TurnPanel stores structured state in SQLite: one **cluster directory** database per organization (replicated to every node) and one **space** database per space (on its home node). Files that people and agents edit (memory, skills, `bin` programs, instruction files) stay files in the space folder; the databases index them but don't replace them.

## 1. Conventions

- Driver: chosen by the storage spike (`node:sqlite` or `better-sqlite3`). WAL mode, `foreign_keys = ON`, `busy_timeout` 5 s.
- **Replication is below the modules.** The cluster database's connection records the rows each committed write changes (SQLite's session extension, through `node:sqlite`) once the cluster has a second node, and the cluster layer sends those changes through Raft (cluster.md section 3). Modules write the cluster database with `run`, `exec`, `transaction` or Better Auth's adapter as before and never call the cluster. `raft_*` tables, `schema_migrations` and `ee_migrations` are never recorded. A new directory table needs nothing more than its migration.
- **One migration system:** numbered SQL files per database kind (`migrations/cluster/0001_init.sql`, `migrations/space/0001_init.sql`), applied in order at startup inside a transaction, recorded in `schema_migrations`. A file whose first line is `-- foreign_keys: off` runs with foreign keys off, so it can rebuild a table other tables point at (SQLite can't change a check constraint in place); every reference is checked with `pragma foreign_key_check` before the transaction commits, and foreign keys are on again afterwards. A database newer than the code refuses to open with a clear error. No other code creates or alters tables.
- Ids are prefixed ULIDs (`docs/specs/README.md`). Times are ISO strings in UTC. JSON columns hold values validated by the zod schema of the same name in `packages/api`.
- Secrets are stored as AES-256-GCM ciphertext with a per-row nonce (§4). No plaintext secret is ever written to a database, log or backup.

## 2. Cluster directory (`<data>/cluster.db`)

Replicated through Raft: every write is ordered by the primary and applied in the same order on every node (the node that made it sees it at once). Reads are local. `raft_outbox` (changes this node made that the log has not confirmed yet) is local like `raft_log`.

### Organization

| Table | Columns | Notes |
|---|---|---|
| `workspace` | `id`, `name`, `created_at`, `settings` (JSON) | One row: the organization, on one machine or a whole cluster. `name` is what invitations call it, set at Server setup and in Settings > Organization (`settings.set` `name`), "Organization" until then. `settings.titleBarColour` holds the shared title bar preset id (`default` when absent; screens.md section 7). `settings.config` holds the organization settings changed in the UI by their config-file names, `settings.managedSeen` the managed values seen at the last start (secrets redacted), `settings.tunnel` the tunnel add-on's state, `settings.primaryAddress` the preferred public URL when selected by an admin (reaching.md §3.1), `settings.hostedModels.allowedSpaces` which spaces may use hosted models. `settings.voice` holds the switch for each voice mode and each person's voice settings (voice.md §1); no audio or transcript is stored anywhere. `settings.restored_from_backup` (`{ snapshotId, at }`) says the organization was restored from a restore point on a new machine (backups.md §7.4); the app's banner reads it |
| `workspace_settings_managed` | `key`, `source` (`env` or `file`) | Keys set by the deployment; shown read-only in the UI |
| `account_connection` | `id`, `account_email`, `plan` (cached), `features` (JSON, cached), `token_secret_id`, `connected_by`, `connected_at`, `checked_at` | The optional TurnPanel account connection. At most one row |

### Nodes

| Table | Columns | Notes |
|---|---|---|
| `nodes` | `id`, `name`, `public_key`, `cert_fingerprint`, `platform`, `arch`, `capabilities` (JSON: `vm`, `gpu`, `public`), `voter` (bool), `witness` (bool), `addresses` (JSON), `joined_at`, `joined_by`, `joined_signature`, `removed_at` | A removed node's key stays, marked removed, so it is refused forever. `cert_fingerprint` is the SHA-256 of the public key text. A witness has `witness = 1` and `voter = 0`. `joined_signature` is the approving node's Ed25519 signature over the entry |
| `node_keys` | `node_id`, `wrapped_data_key` | The organization data key (§4) wrapped for each node's key |

### Backups

| Table | Columns | Notes |
|---|---|---|
| `backup_targets` | `id`, `name`, `kind` (`s3`, `managed`), `endpoint`, `region`, `bucket`, `prefix`, `path_style`, `access_key_id`, `managed` (JSON), `recovery_key_id`, `bytes_used`, `created_by`, `created_at`, `last_ok_at`, `last_error`, `last_check_at`, `check_slice`, `last_prune_at`, `last_verify_at` | Places backups go (backups.md §3). The secret access key and the repository password are organization secrets, never here |
| `backup_plans` | `target_id`, `enabled`, `schedule`, `retention`, `scope` (JSON), `updated_by`, `updated_at` | One per target (backups.md §5) |
| `backup_runs` | `id`, `target_id`, `node_id`, `trigger`, `attempt`, `started_at`, `finished_at`, `state`, `bytes_added`, `files`, `error`, `snapshot_id`, `progress` (JSON), `next_retry_at` | Each run on each node (backups.md §6) |
| `backup_snapshots` | `id`, `target_id`, `restic_id`, `node_id`, `run_id`, `at`, `bytes_added`, `bytes_total`, `spaces` (JSON), `manifest` (JSON), `status`, `verified_at`, `pinned` | The index of restore points, rebuilt from the repository (backups.md §4) |
| `backup_restores` | `id`, `node_id`, `kind`, `mode`, `snapshot_id`, `space_id`, `space_name`, `state`, `step`, `done`, `total`, `started_by`, `started_at`, `finished_at`, `error`, `items` (JSON), `new_space_id`, `new_space_name`, `set_aside_space_id` | Each restore from a restore point (backups.md §7.2, §7.3), so its status outlives a restart; one still `running` when its node starts again is marked failed |

### People and access

Better Auth owns its tables (`user`, `session`, `account`, `verification`, `passkey`, `apikey`), created by our migrations, not its CLI. Session tokens are stored hashed (the storage spike confirms Better Auth's behaviour; if it stores them in clear, a hook hashes them). TurnPanel adds:

| Table | Columns | Notes |
|---|---|---|
| `director_settings` | `person_id` (key), `space_id`, `job_id`, `enabled`, `paused_reason`, `harness`, `model`, `model_options` (JSON), `permission_mode`, `budget_usd_month`, `heartbeat_minutes`, `answer_after_minutes`, `budget_warned_period`, `set_up_at`, `name`, `created_at`, `updated_at` | An organization admin's Director (director.md §10, §14) |
| `inbox_tasks` | `id` (`tsk_`), `person_id`, `title`, `description`, `kind`, `status`, `priority`, `created_by`, `space_id`, `job_id`, `outcome_id`, `link_route`, `response`, `due_at`, `resolved_at`, `created_at`, `updated_at` | Each person's Inbox Kanban backlog of items needing their decision, feedback, input or review (notifications.md §3a; cluster migration 0037) |
| `people` | `user_id` (Better Auth user), `role` (`owner`, `admin`, `auditor`, `member`), `short_id` (used for Linux user names), `created_at`, `removed_at` | `owner` is the person who set the organization up; there is exactly one. `auditor` reads the audit log and nothing else (audit.md §8) |
| `identities` | `user_id`, `provider`, `subject`, `label`, `linked_at` | `local` in Server Edition; `oidc:*`/`saml:*` later in Enterprise; `turnpanel`, a TurnPanel account linked by Sign in with TurnPanel (subject the account's id, `label` its email and name as JSON; unique per person as well as per account, identity.md §3.1); `turnpanel-v1` for the v1 account ids the importer recorded, never used to sign in. Migration 0009 renamed the importer's earlier `turnpanel` rows to `turnpanel-v1` |
| `passkey_addresses` | `passkey_id` (Better Auth `passkey`), `address` | The host name a passkey was made on (identity.md §3); Better Auth's table has no place for it. A passkey from before this table has no row |
| `space_members` | `space_id`, `user_id`, `role` (`viewer`, `member`, `admin`), `added_by`, `added_at` | The only source of who can reach a space |
| `api_key_scopes` | `key_id` (Better Auth `apikey`), `scope` (`read`, `act`, `manage`), `space_ids` (JSON) | Space-scoped keys (api.md §3) |
| `rail_layouts` | `user_id`, `order` (JSON space ids), `more` (JSON space ids) | Per person (screens.md §1) |
| `onboarding_steps` | `step` (primary key, a setup page id), `status` (`done` or `skipped`), `person_id`, `updated_at` | The organization's first-run onboarding (`onboarding.get` and `.set`, screens.md §3.3): what an admin did with each setup page, so the wizard resumes on any device; a page with no row is still to do, and `done` done means finished. Cluster migration 0030 |
| `person_preferences` | `person_id`, `key`, `value` (JSON), `updated_at` | Per person, one row per display preference (`preferences.get` and `.set`, screens.md §7); a preference with no row is at its default. Keys: `expandEdits` (default false), `prefillSuggestions` (default true), `walkthroughVersion` (nonnegative integer, default 0; tour completion/dismissal across devices). Cluster migration 0018 |
| `notifications` | `id`, `user_id`, `type`, `space_id`, `title`, `body`, `link`, `source` (JSON), `created_at`, `read_at` | Deleted after 90 days (notifications.md §6) |
| `notification_preferences` | `user_id`, `type`, `push`, `app`, `email`, `quiet_hours` (JSON), `popups` | Per person. The row with type `*` holds the person's quiet hours and pop-up choice (null is on) |
| `notification_deliveries` | `notification_id`, `channel` (`push`, `email`), `due_at`, `state`, `sent_at` | Waiting and finished push and email sends (notifications.md §3) |
| `push_subscriptions` | `id`, `user_id`, `endpoint`, `keys` (JSON), `device_label`, `created_at`, `last_ok_at` | Web Push, per device |
| `integration_templates` | `id`, `target`, `route`, `settings` (JSON, no secrets), `created_by` | integrations.md §2 |
| `extension_catalog` | `extension_id`, `version`, `package` (blob), `published_by`, `published_at` | The organization's private catalogue (extensions.md §3) |

Space roles: **viewer** reads; **member** reads, runs jobs and manages the space's content (memory, skills, automations, apps, instruction files); **admin** also manages the space's people, runtime (resources, folders, network), secrets and harness permission modes. Organization admins are admins of every space and are the only people who see Super Spaces and local spaces, or may be members of a local space (identity.md §2).

### Spaces

| Table | Columns | Notes |
|---|---|---|
| `spaces` | `id`, `name`, `icon`, `kind` (`regular`, `super`, `local`, `director`), `owner_person_id` (a `director` space's person, director.md §2; null otherwise), `created_via` (`director` or null), `home_node_id`, `resources` (JSON: `vcpus`, `memory_mib`, `disk_gib`, and `gpu` when an organization admin chose for the space; absent means the GPU where the node can give it), `network_policy` (JSON), `image_version`, `sandbox` (`vm`, `container`), `created_at`, `created_by`, `archived_at` | A `super` space exists for each node that has joined. `sandbox` is what runs a regular space (space-runtime.md §9), fixed at creation; it came in cluster migration 0012 with `vm` for every existing space, and Computer and local spaces keep `vm` unused. A `local` space runs on its home node's host (space-runtime.md §8); its `resources`, `network_policy` and `image_version` are kept but not used. `local` came in cluster migration 0007, which rebuilt the table to widen the check |
| `space_moves` | `space_id`, `from_node`, `to_node`, `convert_to_container` (0 or 1, default 0), `state` (`preparing`, `pausing`, `stopping`, `copying`, `switching`, `starting`, `done`, `failed`), `started_at`, `finished_at`, `error` | A move in progress survives restarts |
| `space_migrations` | `id`, `from_space`, `to_space`, `options` (JSON: the input of `space.migrate`), `plan` (JSON), `state` (`planning`, `creating`, `pausing`, `copying`, `installing`, `starting`, `done`, `failed`, `cancelled`), `progress` (JSON), `report` (JSON), `started_by`, `started_at`, `finished_at`, `error` | A migration into a new space (space-migration.md §6); survives restarts |

### Models (cluster-wide view)

| Table | Columns | Notes |
|---|---|---|
| `models` | `id`, `node_id`, `name` (unique per node), `source` (`hf:<repo>` or `file:<path>`), `bytes`, `context_length`, `capabilities` (JSON: `vision`, `tools`, `reasoning`, and `embedding` for the memory embedding model), `state` (`downloading`, `ready`, `failed`), `keep_loaded` (bool), `added_by`, `added_at`, `details` (JSON: files, projector, checksums, quantisation, cache bytes per token, repo) | Which node runs which model. Load state (loaded, loading) is live, not stored |
| `model_providers` | `id` (`prv_`), `name`, `label` (what the picker groups its models under), `kind` (`openai_compatible`, `anthropic`, `openrouter`, `google`), `base_url`, `secret_name`, `space_id` (null for the whole organization), `allowed_spaces` (JSON `"all"` or space ids, for an organization provider), `models` (JSON list of the models offered in the picker, each `{ id, name, contextLength, maxOutputTokens, tools, vision, reasoning, reasoningFormat, streaming, systemRole, price }`, models.md §1.1), `headers` (JSON `{ name, secret, value }`, `value` only when not secret), `responses_api` (bool), `keyed` (bool: saved with a key), `created_by`, `created_at`, `updated_at`, `last_used_at` | The key is the secret named `secret_name` and a secret header's value the secret `<secret_name>.header.<name>` (organization or the space's), never here |
| `provider_usage` | `space_id`, `model` (stable id), `provider`, `day` (UTC `YYYY-MM-DD`), `requests`, `prompt_tokens`, `completion_tokens`, `estimated_requests` | Tokens used on providers' models, for the usage views (models.md §1.1). Estimated requests reported no usage |
| `node_benchmarks` | `node_id`, `result` (JSON: memory bandwidth and tokens per second per model), `measured_at` | The latest hardware benchmark per node (models.md §9) |

### Organization secrets

| Table | Columns | Notes |
|---|---|---|
| `workspace_secrets` | `id`, `name`, `mode`, `binding` (JSON), `ciphertext`, `nonce`, `space_ids` (JSON: spaces it is made available to), `created_by`, `created_at`, `updated_at`, `last_used_at` | SMTP, DNS token, tunnel token and similar |
| `person_secrets` | `id`, `person_id`, `name`, `mode`, `binding` (JSON), `ciphertext`, `nonce`, `created_at`, `updated_at`, `last_used_at`; unique `(person_id, name)` | A person's secrets for every space (secrets.md §1); AAD `person-secret:<id>` |
| `github_accounts` | `person_id` (key), `secret_id`, `github_id`, `login`, `name`, `signed_in_at`, `scopes`, `expires_at` | A person's GitHub account (secrets.md §6): who GitHub knows them as, and the `person_secrets` row (`GH_TOKEN`) that holds the token. Scopes are nullable JSON and expiry is nullable: GitHub need not report either. No token here |
| `workspace_logo` | `id` (always 1), `content_type`, `data`, `version`, `updated_at` | The organization's logo (screens.md §7): one picture of up to 512 KiB, PNG, JPEG, WebP or SVG, checked by its bytes. `data` and `content_type` are null while there is none. `version` goes up with every set and removal (never back, even across a removal) and is the cache key in `/api/sign-in/logo?v=<version>`. Cluster migration 0014 |
| `harness_accounts` | `person_id`, `harness`, `space_id` (`''` for every space), `state`, `account_label`, `credential`, `nonce`, `version`, `checked_at`, `signed_in_at`, `updated_at`; key `(person_id, harness, space_id)` | A person's account with a harness (harnesses.md §6): state, and the sign-in TurnPanel keeps, sealed with AAD `harness-account:<person>:<harness>:<space>`; null for Cursor's, which stays in a home and has per-space rows. `version` goes up with every credential, so a refreshed copy is written back only over the version it was read at |
| `saved_accounts` | `id`, `person_id`, `service` (a harness id or `github`), `name`, `account_label`, `meta`, `credential`, `nonce`, `active`, `rotation`, `position`, `limited_at`, `limited_until`, `signed_in_at`, `created_at`, `updated_at` | A person's several accounts with a harness or GitHub (harnesses.md §6, "Several accounts"). The one in use (`active` 1) keeps its credential in `harness_accounts` or the GH_TOKEN secret, so its `credential` here is null; the others are sealed with AAD `saved-account:<person>:<service>:<id>`. `position` is the order automatic switching follows, `rotation` 0 leaves an account out, `limited_until` passes over one that ran out, and `bills_extra_at` is when a job saw it bill extra usage (cluster migration 0019) |
| `account_rotation` | `person_id`, `service`, `enabled`, `allow_paid`, `updated_at`; key `(person_id, service)` | Whether a person switches accounts automatically for a service; off unless they turn it on. `allow_paid` 1 lets it move to an account that bills extra usage; off unless they allow it (cluster migration 0019) |
| `usage_snapshots` | `person_id`, `harness`, `scope` (`''` for a sign-in kept for the person, else the space), `account_key` (the saved account's id, or `signin:<signed_in_at>` where accounts aren't listed), `reading` (JSON), `checked_at`, `updated_at`; key `(person_id, harness, scope, account_key)` | The last usage reading with numbers of each of a person's harness accounts, so `harnesses.usage` and the Usage widget have it at once after a restart (harnesses.md §9, "Snapshots"). `reading` is the row `harnesses.usage` gave without burn projections or whose account it is; never a credential. A failed refresh never replaces it; rows of accounts no longer kept are removed (cluster migration 0020) |

### Enterprise modules

| Table | Columns | Notes |
|---|---|---|
| `ee_migrations` | `module`, `version`, `name`, `applied_at` | Created by the Enterprise module runner when a module has migrations, and holds only what modules ran. Module tables are all named `ee_*` (editions.md §3) |

### Consensus

`raft_log`, `raft_state`: owned by the Raft implementation, never read by other code, never replicated or written through the directory. `raft_outbox` (`seq`, `changes`, `created_at`): row changes this node made that the log has not confirmed yet, kept so a restart or a lost primary loses nothing (cluster.md section 3).

### Audit anchors

| Table | Columns | Notes |
|---|---|---|
| `audit_seals` | `node_id`, `segment`, `first_seq`, `last_seq`, `last_hash`, `event_count`, `from_time`, `to_time`, `clock_offset_ms`, `signature` | Each node's signed seals, written through the directory as they are made, so every node holds evidence of every chain (audit.md section 5) |

## 3. Space database (`<data>/spaces/<spaceId>/space.db`)

Lives on the space's home node only, moves with the space, and is never replicated.

### Settings and members' Linux users

| Table | Columns | Notes |
|---|---|---|
| `memory_revisions` | `id`, `name`, `content_hash`, `saved_at`, `content` | Snapshots of accepted memory files. Forget removes the snapshots along with the file. |
| `director_outcomes` | `id`, `title`, `description`, `status`, `space_ids` (JSON), `metric_name`, `metric_unit`, `direction`, `baseline_value`, `current_value`, `target_value`, `measure_mode`, `measure_spec`, `check_interval_minutes`, `next_check_at`, `deadline_at`, `budget_usd`, `boundaries`, `context`, `autonomy`, `stalled_cycles`, `max_stalled_cycles`, `created_at`, `updated_at` | Outcome goals driven by Director (director.md §10, §14; space migration 0038) |
| `director_outcome_measurements` | `id`, `outcome_id`, `value`, `delta`, `source_kind`, `source_ref`, `note`, `recorded_at` | Append-only verified metric readings for an outcome |
| `director_outcome_cycles` | `id`, `outcome_id`, `cycle_number`, `hypothesis`, `plan`, `status`, `space_id`, `job_ids` (JSON), `automation_ids` (JSON), `app_ids` (JSON), `before_value`, `after_value`, `learnings`, `created_at`, `completed_at` | Experiment cycles linked to real jobs, automations and apps |
| `director_wakes` | `id`, `job_id` (the conversation), `kind` (`delay`, `job.finished`, `file.created`), `reason`, `space_id`, `target` (a job id or path), `due_at` (when a delay ends or an event wake expires), `on_expiry`, `status` (`pending`, `matched`, `fired`, `expired`, `cancelled`), `matched` (JSON: job status or path), `note_id`, `created_at`, `ended_at`, `ended_reason` | One-time wakes a Director sets for itself (director.md §6.1; space migration 0041) |
| `memory_forgotten` | `name` (primary key), `forgotten_at` | Deletion markers used by the curator to avoid recreating forgotten entries. |
| `memory_maintenance` | `job_id`, `seq` (unique per job, or per `schedule` when `job_id` is null), optional `schedule` (null for skills, or Director idle, daily or weekly, migration 0036), `created_at`, `next_attempt_at`, `attempts`, `status`, optional `prompt` and `reply` | Per-turn and scheduled background curator queue and history. Chat text expires after 30 days. The run is removed with its job. Batched and deferred rows carry a reason and the lead batch stores the token estimate, reported usage if available, and change summary. |
| `memory_learning_seen` | `scope`, `evidence_hash`, `reviewed_at` | Short-window deduplication by working folder, with no stored evidence text. |
| `memory_maintenance_budget` | `day`, `estimated_tokens` | Historical UTC-day estimates from before the maintenance gate was removed. |
| `space_settings` | `key`, `value` (JSON) | Keys: `description`, `default_harness_model` (`{ harness, model, modelOptions? }`: where a job starts when it names no harness, and its model when it names none either; absent means pi on its default; it replaced `default_harness` and `default_model` on 2026-10-26, space migration 0010), `subagent_harnesses` (`[{ harness, models: "all" | string[] }]`: the harnesses and models a job may start sub-agents on, jobs.md §3; absent means every installed harness and model, an empty list means none; no migration, since the key is simply absent in existing spaces), `fallback_model`, `background_model` (legacy provider), `background_agent` (absent for legacy, JSON null for Off, or signed-in admin and harness model selection), `permission_modes` (per harness), `harness_auto_updates` (boolean by harness, default off. Until first saved, explicit `latest` entries in `harness_channels` count as enabled, harnesses.md §6), `always_allow` (default on: whether jobs may use a mode that acts without asking, harnesses.md §7; added 2026-11-07, ticket #133, with no migration since an absent key means on), `automation_startup_grace_seconds` (default 120, 0 through 600; automations.md §10; absent in existing spaces means the default, no migration), `idle_timeout_minutes` (default 10), `concurrent_job_limit` (default 0, meaning no limit; it was 4 until 2026-11-03, ticket #69, and a 4 a space already stored is kept, since the Limits form saves every limit at once and a stored 4 cannot be told apart from a chosen one; no migration), `max_subagents` (default 0/unlimited, separate space-wide cap for TurnPanel sub-jobs; no migration since existing spaces have no key), `browser.cdp` (default off), `browser.max_tabs` (default 20), `auto_continue` (default on) and `auto_continue_limit` (default 5): jobs continue by themselves after a usage limit (harnesses.md §6, "Continuing by itself"), `browser.session` (internal restart bindings: target and tab ids, owner, device and viewport, watched tab, current tab per owner, popup opener ids and next tab id; no page contents or cookies; absent when the browser is stopped), `curator_enabled` (default on), `memory.inject` (default on), `memory.past_job_search` (default on), `harness_sync` (`{ skills, memory, harnesses, projectInstructions }`, skills and memory on by default, project instructions off; absent settings adopt these defaults and stored choices are preserved, memory-and-skills.md §10), `harness_sync.last_report` (the last sync's summary) and `harness_sync.state` (what earlier syncs saw: hashes of facts, the skills they wrote with their source, hash and owner home (so another person's same native path cannot overwrite them), and each Codex memories store's size and time; no content), `migrated_from` (`{ spaceId, name, migrationId, at, by, report }`, space-migration.md §6), `migrated_to` (`{ spaceId, name, migrationId, at }`), `restored_from` (`{ snapshotId, at, by, how, paused }`: the space came from a restore point, backups.md §7.3; while `paused` its automations don't run and its jobs don't continue by themselves; no migration, absent means it wasn't restored), `restore_set_aside` (`{ spaceId, until }`: an archived space a `replace` restore set aside from `spaceId`, deleted after `until`, backups.md §7.3; no migration) and `port_forwards` (`{ [personId]: { forwards: PortForward[], settings: { autoForward, agentAllowed, lanByDefault } } }`: each person's port forwards in the space and their settings, vm-networking.md §5a; added 2026-11-06, ticket #131, with no migration since an absent key means no forwards; a forward's `bindAddress` and the `lanByDefault` setting were added 2026-11-07, ticket #139, with no migration since an absent `bindAddress` reads as null, every interface, and an absent `lanByDefault` as off; a forward's `lanRequest`, `listenAddress` and `lanError` were added 2026-11-07, ticket #140, with no migration since absent ones read as null: nobody asked, not reported, no failure; optional `host` was added 2026-11-07, ticket #141: `server` executes on this node and `device` on the named desktop/CLI, absent retains a named device, or uses the server when no device claimed it. Server `execution` is live memory only and never persisted) |
| `linux_users` | `user_id`, `uid`, `username` | Stable per space (guest-agent.md §4) |

### Jobs

| Table | Columns | Notes |
|---|---|---|
| `jobs` | `id`, `title`, `harness`, `model`, `owner_id`, `created_by` (JSON ref), `status`, `parent_job_id`, `origin`, `temporary`, `tasks`, `workdir`, `permission_mode`, `title_source`, `model_options`, `last_seq`, `harness_session`, `previous_owners`, `desktop_service_id`, `archived_at`, `created_at`, `updated_at` | `desktop_service_id` is the optional job-wide sharing grant. Archive, ownership change and service authorization change or deletion clear it. `harness_session` is the harness's own session reference, used to resume after its process stopped. `origin` is null, or JSON `{ kind: "harness_subagent", callId }` for a sub-agent the parent's harness ran, or `{ kind: "app", appId }` for a job an app started (jobs.md section 3). `temporary` is 1 for a job that archives itself once it settles, else null. `tasks` is null, or the JSON list of the job's background tasks (jobs.md section 3). `previous_owners` is null, or the JSON list `[{ id, until }]` of who owned the job before a takeover, oldest first (jobs.md section 9). `title_source` is `first_line`, `harness`, `generated` or `manual`; only `manual` is protected from automatic titles (jobs.md §3) |
| `job_pins` | `user_id`, `job_id`, `pinned_at` | The jobs each person pinned to the top of their job list in this space (jobs.md §3, "Pins"), listed in `pinned_at` order. Archiving a job removes its pins, and deleting it cascades |
| `job_search` | `job_id`, `kind` (`title`, `user`, `assistant`), `text` | FTS5 over job titles and message text; filled by triggers on `jobs` and `job_events` (jobs.md §5a) |
| `job_events` | `job_id`, `seq`, `id`, `at`, `turn_id`, `kind`, `data` (JSON) | Primary key `(job_id, seq)`; indexed by `(job_id, turn_id)` and `(job_id, kind, seq)`, so a page of a thread and what it needs from before it are found without reading the whole job (job-events.md section 4, "Reading a thread"); append-only (job-events.md) |
| `job_blobs` | `id`, `job_id`, `bytes`, `path` | Large tool output stored as files under the space's data folder on the host |
| `startup_repairs` | `name`, `completed_at` | One-time repairs of stored jobs that run in the background once a space is open (jobs.md, "Nested helper ownership and recovery"); a row means the repair finished here and doesn't run again. Added 2026-11-07, ticket #134 |
| `pending_requests` | `id` (`apr_`), `job_id`, `kind` (`approval`, `question`), `for_person`, `created_at`, `resolved_at` | A projection of open approvals and questions for fast lookup; the events are the record |

### Secrets and environment

| Table | Columns | Notes |
|---|---|---|
| `secrets` | `id`, `name`, `scope` (`space`, `person`), `user_id` (for personal), `mode` (`proxy`, `env`, `file`, `broker`), `binding` (JSON: hosts, header template or placeholder variable, env name, file path), `ciphertext`, `nonce`, `created_by`, `created_at`, `updated_at`, `last_used_at` | vm-networking.md §4 |
| `env_vars` | `name`, `value`, `scope` (`space`, `person`), `user_id` | Plain configuration; a variable marked secret is a row in `secrets` instead |

### Memory, skills and files

| Table | Columns | Notes |
|---|---|---|
| `memory_index` | `path`, `name`, `description`, `kind`, `pinned`, `updated_at`, `content_hash`, `workdir`, `managed` (migration 0036, automatic archival eligibility for this exact file revision, default off) | Rebuilt from the memory files whenever they change; the files are the truth |
| `memory_vectors` | sqlite-vec virtual table keyed by `path` | Embeddings from the memory embedder |
| `skills` | `id`, `name`, `path`, `current_revision`, `review_policy` (`apply`, `propose`) | The files under `/space/skills/` are the truth for the current revision |
| `skill_revisions` | `id`, `skill_id`, `revision`, `status` (`applied`, `proposed`, `rejected`), `author` (JSON: person, harness, job), `created_at`, `patch` | Every edit, whether through `skills.edit` or a watched file change |

### Automations, apps, harnesses, folders

| Table | Columns | Notes |
|---|---|---|
| `automations` | `id`, `file` (path under `/space/automations/`), `definition_hash`, `valid`, `error`, `enabled`, `next_run_at`, `last_run_at`, `webhook_secret_hash`, `webhook_secret_ciphertext` and `webhook_secret_nonce` (the secret sealed under the node key, so a signature can be checked), `run_as_consent` (JSON: member and the definition hash they approved), `created_at` | The definition is the file (automations.md §1); this row is its state |
| `automation_webhook_deliveries` | `automation_id`, `key` (`id:<sha256 of the delivery id>` or `body:<sha256 of the body>`), `run_id`, `received_at`, `expires_at` | Webhook calls already accepted, so a sender's retry doesn't run twice (automations.md §3). The 500 most recently received per automation; expired rows go on the next write, and a run that doesn't succeed takes its row with it |
| `automation_webhook_groups` | `automation_id`, `key` (the `group_by` value, or `sha256:<hash>` for one over 200 characters), `job_id`, `updated_at` | The job each group of webhook calls continues; a group quiet for 30 days starts a new job. At most 500 per automation. Deleting the automation or the job deletes the row (indexed by `job_id`) |
| `automation_runs` | `id`, `automation_id`, `started_at`, `ended_at`, `status` (`queued`, `running`, `succeeded`, `failed`, `timed_out`, `skipped`, `stopped`, `interrupted`), `job_id`, `output_blob_id`, `trigger`, `scheduled_for`, `reason`, `exit_code`, `attempt` | `output_blob_id` names a file under the space's data folder, `blobs/<id>`. Deleting an automation deletes its rows; the audit log keeps the record |
| `services` | `id`, `name` (unique), `definition` (JSON, `serviceTools.serviceDefinition`), `authorization` (null for space access, `pending` for a draft, or the authorizing member ID), `pending_update` (nullable JSON with proposal ID, base revision, proposed definition, actor and time), `desired` (`running`, `stopped`), `status`, `status_reason`, `proc_id` (the guest agent's handle), `pid`, `started_at`, `restart_count`, `retries_in_a_row`, `last_exit_code`, `last_exit_signal`, `last_exit_at`, `created_by` and `updated_by` (JSON: the call's identity), `created_at`, `updated_at` | services.md §1. Logs are files beside the database, `services/<id>.log*` |
| `program_state` | `namespace` (`shared:<program>`), `key`, `value` (JSON, up to 64 KiB), `updated_at`, `updated_by` | Behind `state.get`, `state.set`, `state.delete` |
| `apps` | `id`, `version`, `manifest` (JSON), `grants` (JSON), `installed_by`, `installed_at`, `enabled` | Each app's own database is a separate file, `<data>/spaces/<spaceId>/apps/<appId>.sqlite`, opened only by the isolated app database worker. The built page of an installed app is `<data>/spaces/<spaceId>/apps/<appId>.build/` |
| `app_person_storage` | `app_id`, `user_id`, `key`, `value` (JSON), `version` | The host-enforced `person` scope |
| `app_home` | `user_id`, `app_id`, `set_at` | Each person's Home app in this space (apps.md §3a), one per person. Uninstalling the app cascades |
| `harness_installs` | `harness`, `version`, `installed_at`, `installed_by`, `acp_version` | What the Tools page shows. `acp_version` is the version of the harness's ACP package installed next to it (Claude Code's, Codex's; harnesses.md section 1), null for one with none; added 2026-11-14 (ticket #157, space migration 0026), null for installs before it, which the Tools page then offers to update |
| `host_folders` | `id`, `host_path`, `mount_name`, `mode` (`ro`, `rw`), `added_by`, `added_at`, `backup` | Shared folders, attached at boot. `backup` is "Back up this folder" (backups.md §4), off by default |
| `integrations` | `id`, `target`, `route`, `kind`, `owner` (`space` or a person), `settings` (JSON, no secrets), `state`, `last_used_at`, `created_by`, `created_at` | integrations.md §7. Linked-space connections always have owner `space`; space migration 0025 promotes existing personal links and their key secrets without changing the keys or ciphertext |
| `extensions_installed` | `extension_id`, `version`, `source` (JSON: where it came from without a version, and its name, description, licence and publisher, so it can be listed without the package), `signature_ok`, `resources` (JSON: id, kind, package path, destination in the space folder, hash on disk at install, the package's own hash), `installed_by`, `installed_at` | Unmodified resources are found by comparing hashes (extensions.md §2) |
| `web_settings` | `provider` (`turnpanel`, `byok:<name>`, `none`), `secret_id` | Overrides the organization's search provider for this space (web.md §2) |

### Activity and network

Neither has a table here. Everything that happened in the space, including network connections, is in the **audit log** (audit.md), and the space's Activity and Network views read from it.

## 4. The audit log

Not in either database: each node keeps its own append-only, hash-chained log in `<data>/audit/<nodeId>/`, with an index for queries, and replicates only its signed seals through the cluster directory (audit.md §5). `audit_identities` (person id, display name, email, valid from, valid to) sits beside it, outside the chain, so a person can be erased without breaking it.

## 5. Keys and encryption

- **Node key** (`<data>/node/node.key`): identity and TLS for node links.
- **Secret key** (outside `<data>`, architecture.md §3): encrypts this node's space databases' `secrets` rows and its backups.
- **Organization data key:** encrypts `workspace_secrets`, `person_secrets`, `harness_accounts` and `saved_accounts`; generated by the first node, wrapped for each node's key in `node_keys`, so every node can decrypt organization secrets and a removed node's wrapping is deleted.
- **Space moves** decrypt each space secret with the source node's secret key and re-encrypt it with the target's, inside the encrypted transfer.


Resumable built-in agents, their final states, superseded runs and bulk archiving follow
[jobs.md, Resumable built-in agents](jobs.md#resumable-built-in-agents-ticket-113).

Usage pauses add `jobs.resumes_at` (UTC text, nullable), exposed as `Job.resumesAt` and cleared when status leaves `paused_usage_limit`. The existing `origin` JSON for harness sub-agents also keeps the canonical call aliases and `agentId`, so resumed calls reuse a child across process restarts. No additional session or job-event storage is introduced.

### GitHub space choices (ticket #168)

Cluster migration 0027 adds `github_accounts.metadata` (non-secret host, method, avatar and optional CLI secret reference) and `github_space_accounts` (`space_id`, `member_id`, `owner_id`, `account_id`; primary key space/member). Empty member means an administrator-published shared account; a personal row overrides it. Account ids deliberately have no cascading foreign key: removing an explicit account leaves a binding that fails closed until the member chooses another. Existing PAT secret ids, ciphertext and nonces are unchanged. CLI credential state is a broker-only `person_secrets` value using the existing encryption/rotation/backup layer; inactive tokens and account names continue to live in `saved_accounts`.

### Usage observability (ticket #176)

Cluster migration 0028 adds usage_prices (model, speed, effective_at, rates JSON).
Space migration 0028 adds usage_records keyed by event ID, indexed hourly usage_rollups
keyed by hour and metadata combination, and usage_backfill with a job/sequence cursor.
These project the existing job event model through the existing storage layer. See [usage.md](usage.md).

### Job transfers between space databases

The storage layer moves a settled job tree with an attached-database transaction, including `jobs`,
`job_events`, `job_blobs`, `job_pins` and `pending_requests`. For this synchronous operation only, both files
use rollback journals so SQLite's super-journal commits them atomically; ordinary operation remains WAL.
Job ids and event sequences are retained. Harness sessions and background task state are cleared in the
destination. See jobs.md §10.

## Director public reads

`director_settings.delegate_job_decisions` is a member-specific boolean stored as 0 or 1, default 0.

`director_settings.public_reads` stores a JSON array of up to 32 exact spaceId and origin pairs per person, defaulting to an empty array. The public_reads_revision integer starts at zero and increments in the same conditional update as the list. Invalid stored data grants nothing (director.md §5.1).
