# Audit

Every action in an organization is recorded once, in an append-only, tamper-evident **audit log** with a stable schema that exports to the formats security teams already use. The **Activity** views people see in the UI are filtered views of this log, not a second record.

## 1. Principles

- **One record.** The audit log is the only place actions are recorded. Activity (per space, per organization), notifications history and "last used" times read from it. There is no separate activity table.
- **Complete by construction.** Every operation goes through the broker as a registry tool (api.md §5), and the broker writes the audit event, so a new tool is audited without anyone remembering to add it. Events that don't pass through a tool (sign-in, node changes, VM lifecycle, network connections) have one named emitter each (§4). A test fails if any registry tool can complete without an audit event.
- **Allowed and refused alike.** A denied call is recorded with its reason; a security team cares most about those.
- **No secrets or content.** Events never contain secret values, prompts, model answers, file contents or app data. They reference the job, file or secret by id and name; the content stays where it lives, under its own access rules (§6).
- **Tamper-evident.** Each node's log is a hash chain, anchored and signed on a schedule (§5). Nothing in TurnPanel can edit or delete an event; retention removes whole sealed segments only (§7).
- **Every edition records everything.** Server Edition records the full log and can export it. Enterprise adds streaming to security tools, longer retention controls, legal hold and the auditor role's extras (§8).

## 2. The event

```ts
interface AuditEvent {
  id: string;                 // aud_<ulid>
  time: string;               // ISO 8601, UTC, millisecond precision
  node: string;               // node_<ulid> that recorded it
  seq: number;                // per node, strictly increasing, no gaps
  workspace: string;

  actor: {
    type: "person" | "key" | "job" | "run" | "app" | "node" | "system";
    id: string;               // usr_, key_, job_, … ; "system" for the server itself
    person?: string;          // the person behind a key, job, run or app session
    via?: "session" | "key" | "job" | "run" | "app" | "cli" | "node_link" | "director"; // "director": the person's Director acted (director.md §13)
    job?: string;             // the Director job, when via is "director"
    ip?: string;              // the client address, as determined by the listener (api.md §2)
    userAgent?: string;
    harness?: string;         // for job actors
  };

  action: string;             // "<noun>.<verb>", from the action catalogue (§3)
  category: AuditCategory;    // §3
  outcome: "success" | "failure" | "denied";
  reason?: string;            // machine-readable code for failure or denial (api.md §8 codes)

  target?: {
    type: string;             // "space", "job", "secret", "person", "key", "file", "automation", "node", …
    id?: string;
    name?: string;            // a display name or path, never content
    space?: string;           // spc_ when the target is inside a space
  };

  context?: {
    space?: string;
    job?: string;
    run?: string;
    automation?: string;
    request?: string;         // correlates events from one API request
    approval?: string;        // apr_ when an approval decided it
  };

  details?: Record<string, unknown>;  // small, action-specific, redacted (§6)

  prevHash: string;           // hex SHA-256 of the previous event on this node
  hash: string;               // hex SHA-256 over this event's canonical JSON without `hash`
}
```

- **Canonical JSON** for hashing: keys sorted, no insignificant whitespace, UTF-8 (RFC 8785).
- **Identities are ids.** Names and emails aren't stored in events; they're resolved from the identity snapshot table (§6), which keeps the history of each person's display name and email so exports show who someone was at the time.

## 3. Action catalogue

Actions are `noun.verb`, listed in `packages/api` beside the tools, each with its category. Categories match OCSF classes for export (§8).

| Category | Examples of actions |
|---|---|
| `authentication` | `session.sign_in`, `session.sign_in_failed`, `session.sign_out`, `session.revoked`, `passkey.added`, `password.reset_requested`, `password.changed`, `turnpanel_signin.started`, `turnpanel_signin.refused` (Sign in with TurnPanel, identity.md §3.1), `sign_in_code.sent`, `sign_in_code.refused` (the emailed code after a password, identity.md §3.2) |
| `account` | `person.invited`, `person.joined`, `person.role_changed`, `person.invitation_revoked`, `person.profile_changed`, `person.removed`, `key.created`, `key.revoked`, `key.used` (first use per day per key), `harness.signed_in`, `harness.signed_out` (a person's harness account, harnesses.md §6), `github.signed_in`, `github.signed_out` (a person's GitHub account, secrets.md §6), `account.switched` (with `automatic` true when automatic switching did it), `account.removed`, `account.rotation_changed` (a person's several accounts with a harness or GitHub, harnesses.md §6), `turnpanel_account.linked`, `turnpanel_account.link_skipped`, `turnpanel_account.unlinked` (a person's linked TurnPanel account, identity.md §3.1) |
| `authorization` | `access.denied` (from the broker, with the tool and reason), `approval.requested`, `approval.resolved`, `consent.granted`, `consent.withdrawn` |
| `space` | `port.forwarded`, `port.forward_stopped` (vm-networking.md §5a, with the port and, when an agent asked, `requestedBy: "agent"`), `port.lan_shared` and `port.lan_unshared` (a forward shared on the person's local network, moved to another address of their computer, or taken back to it, with the port and `bindAddress` when it is one address; ticket #139; `requestedBy: "agent"` when the person approved an agent's request to share, ticket #140), `space.created`, `space.updated`, `space.archived`, `space.deleted`, `space.member_added`, `space.member_removed`, `space.moved`, `space.restarted`, `space.stopped`, `space.started`, `space.resources_changed`, `space.folder_shared`, `space.folder_unshared`, `space.network_policy_changed`, `space.env_changed` |
| `job` | `job.started`, `job.message_sent`, `job.stopped`, `job.task_stopped`, `job.message_edited`, `job.turn_retried`, `job.message_deleted`, `job.forked`, `job.taken_over`, `job.harness_switched`, `job.feedback_given`, `job.archived`, `job.deleted`, `job.harness_permission_changed` |
| `tool` | `tool.called` (registry tool calls: tool name, caller, outcome; inputs only as allow-listed fields, §6. Successful private search-history writes are omitted so the log does not disclose when a person opened something) |
| `data` | `file.written`, `file.deleted`, `file.downloaded`, `memory.saved`, `memory.forgotten`, `skill.edited`, `skill.revision_reviewed`, `harness_sync.ran`, `app.data_exported`, `space.exported`, `backup.browsed`, `backup.downloaded` (a restore point's folder listed or a file or folder downloaded, with the restore point, the space and the path, backups.md §7.1) |
| `secret` | `secret.created` and `secret.replaced` (with `copiedFrom` when copied from another space), `secret.deleted`, `secret.delivered` (to which job or run, by which mode), `secret.placeholder_blocked` |
| `automation` | `automation.created`, `automation.changed`, `automation.enabled`, `automation.disabled`, `automation.run_started`, `automation.run_finished`, `webhook.called`, `service.created`, `service.changed`, `service.started`, `service.stopped`, `service.deleted` (services.md) |
| `app` | `app.installed`, `app.updated`, `app.permission_granted`, `app.uninstalled`, `app.tool_called`, `app.copied` and `app.moved` (in both spaces, with the other space and app id, apps.md section 3b) |
| `extension` | `extension.installed`, `extension.updated`, `extension.removed`, `extension.published` |
| `integration` | `integration.connected` (with `copiedFrom` when copied from another space), `integration.reauthorized`, `integration.updated`, `integration.disconnected`, `integration.failed` |
| `browser` | `browser.started`, `browser.stopped`, `browser.control_taken`, `browser.control_returned`, `browser.handoff_requested`, `browser.handoff_resolved`, `browser.data_cleared`, `browser.tab_closed` |
| `voice` | `voice.session_started`, `voice.session_ended` |
| `model` | `model.downloaded`, `model.placed`, `model.removed`, `model.unloaded`, `hosted_model.used` (per job, with reported usage) |
| `network` | `egress.connection` (per connection: host, port, bytes, allowed or blocked; batched, §4), `preview.opened`, `tunnel.connected`, `tunnel.disconnected` |
| `system` | `node.joined`, `node.removed`, `node.offline`, `node.online`, `primary.elected`, `image.updated`, `onboarding.step` (a first-run setup page done, skipped or reopened: the page and the outcome, screens.md §3.3), `workspace.setting_changed`, `account_connection.changed`, `telemetry.changed`, `air_gap.changed`, `super_space.opened`, `audit.exported`, `audit.queried`, `audit.retention_changed`, `audit.chain_anchored`, `migration.v1_imported`, `push.subscribed`, `push.unsubscribed`, `health.report_created`, `health.report_sent`, `licence.installed`, `licence.expiring`, `licence.expired`, `module.loaded`, `node.key_rotated`, `backup.created`, `backup.restored` (files, a space or everything, with the restore point, the space, the mode and what was kept aside, backups.md §7; `failure` with the reason when it failed), `backup.restore_resumed` (a restored space's jobs and automations started) |

## 4. Emitters

| Events | Emitted by |
|---|---|
| Every registry tool call, allowed or denied | The broker |
| Sign-in and session events | Better Auth hooks |
| Node, primary and image events | The cluster and image managers |
| Space lifecycle, VM restarts, resource and folder changes | The space runtime (when initiated through a tool, the tool's event comes from the broker and the runtime adds only what the tool can't see, such as the restart itself) |
| Secret delivery and blocked placeholders | The egress proxy and the job launcher |
| Network connections | The egress proxy, batched every 10 seconds per space |
| Automation runs and webhook calls | The scheduler and the webhook listener |

Each emitter calls one `audit.record()` function in the server; nothing else writes to the log.

## 5. Storage and integrity

- **Per node, append-only:** `<data>/audit/<nodeId>/` holds segment files (`000001.jsonl`, one event per line) and an index database for queries. A segment is **sealed** daily or at 64 MB: its last hash, event count and time range are written to a seal record signed with the node key (Ed25519).
- **Hash chain:** each event's `prevHash` is the previous event's `hash` on that node; the first event of a node chains to the node's join record. A gap in `seq` or a broken hash is detectable by anyone with the log.
- **Cross-node anchoring:** each node's seals are replicated through the cluster directory, so another node holds evidence of every seal. Removing or rewriting a segment on one node is detectable from the others.
- **Verification:** `turnpanel audit verify` checks every chain, every seal signature and the cross-node anchors, and reports the first break.
- **Writes are durable before the action completes** for `authentication`, `account`, `authorization`, `secret` and `system` events (synchronous append, fsync); other categories are written within a second. If the audit log can't be written (disk full), the server refuses new actions with `unavailable` rather than acting unrecorded, and says why.
- **Clocks:** times come from the node's clock; each node records its clock offset against the primary in its seals, and a node whose offset exceeds 5 seconds raises a warning on the Health page.

### 5.1. Verification and recovery

To keep HTTP and readiness responsive with large logs, the server runs historical verification in a packaged Node worker. The writer flushes queued events and captures segment lengths, seals, directory anchors and its sequence and hash before starting. The worker reads 64 KiB blocks through that boundary, buffering at most one event plus a block and per-segment metadata. Event size follows the writer's JSON string limit. Concurrent appends and rotation belong to the next snapshot. Unexpected changes during a scan, including removal by retention, invalidate the result. A missing prefix without a trusted chain origin fails verification.

Each node checks its own files against its join record, writer head and available replicated directory seals. A local success does not attest to peer files or to delivery of a seal still awaiting replication. Run full verification on every node for cluster coverage. Manual `audit.verify`, `turnpanel audit verify`, doctor and CLI report require a full pass. Requests share one active verification per log. A full request arriving during an incremental pass waits for a subsequent full pass. Client disconnects do not cancel another caller's verification. The verification deadline is one hour, or longer for a log that could not be read in one at 4 MB/s, and starts at request time and includes queueing, worker startup and reading. Each log can queue one subsequent full pass. Callers with the same public key share that pass. Shutdown cancels the log's waiting or running work.

To avoid paying worker startup costs for every small log or diagnostic in a burst, one worker per process can handle successive snapshots with at most 256 KiB of segment data, 16 segments and 16 directory anchors. It handles one request at a time with at most 32 waiting in arrival order and exits after 150 ms idle. Each request carries its own snapshot, public key and request number. Only replies from the current worker for the active number count. Queue overflow and expiry fail closed. A worker error or cancellation of active work retires that worker before the next request. Larger snapshots, index repair and writer recovery use independent workers. Verification never falls back to the HTTP thread.

For small snapshots the worker also compares a SHA-256 digest of the previously verified event bytes and canonical seals before continuing. This catches same-size rewrites even when filesystem timestamps coincide. A mismatch requires an independent full pass.

Only a successful pass can advance the process-local checkpoint. It records the verified sequence, digest, signed segment count and open segment boundary. An incremental pass authenticates the boundary event again, continues the hash chain through new events and validates new seals. File identity, length and timestamps can invalidate a checkpoint and never establish trust. A key change, restart, unexpected change or failure requires a full pass. A known break stays critical until a full pass succeeds.

Scheduled checks normally pick up new events within 10 to 15 minutes plus scan time. Older edits that evade file change detection may remain undetected until the first scheduled pass due at least 24 hours after the last successful full pass, plus scheduling and scan time. Failures and downtime can extend that window. Manual verification independently rereads the history.

Startup recovers the writer from the last signed seal or the first and last complete events of the open segment, looking back one seal for an empty tail. Each synchronous boundary probe is limited to 256 KiB. A larger boundary record is inspected by a worker before the writer becomes available. Server readiness waits for that writer state because actions must be recorded with the correct sequence and hash. It never waits for historical verification or index repair.

A complete valid event lacking its newline gets the delimiter back. Recovery trims only an unfinished JSON object of at most 256 KiB after saving its exact bytes in an owner-only `.torn` file beside the segment. This includes a final split UTF-8 character in a string. A closed object followed by more bytes, invalid encoding, an oversized incomplete write or a change during worker inspection prevents startup and leaves the original segment for investigation.

A stale or missing query index is repaired in background batches while appends continue. Live events reach the chain at once, but their index rows wait in memory and are written about once a second, so the writer never competes with the repair worker for the database on every event. The repair has the same size-based deadline as verification. Queries and exports return `unavailable` until repair completes so partial results cannot escape. A persistent repair marker survives interruption and triggers retry on restart or demand. Identity snapshots remain separate.

## 6. Privacy and redaction

- **Never in an event:** secret values, prompts, model output, file contents, app data, webhook payloads, passwords, tokens, API key values.
- **Tool inputs** are recorded only through an allow-list per tool (for example `jobs.start` records harness, model and working folder, not the instruction; `files.write` records the path and size, not the bytes).
- **Identity snapshots:** `audit_identities` (person id, display name, email, valid from, valid to) is kept beside the log, outside the hash chain. When a person must be erased (a privacy request), their snapshot rows are replaced by a pseudonym; events keep the id and the chain stays valid.
- **Reading the log is audited** (`audit.queried`, `audit.exported`).

## 7. Retention

- **Default:** one year, configurable by organization admins (minimum 30 days). Retention deletes whole sealed segments past the period and records `audit.retention_changed` and the deletion as events.
- **Legal hold** (Enterprise): suspends deletion for the whole log or a date range until lifted.
- **Backups** include the audit log and its seals, encrypted like every backup.

## 8. Access and export

### Who can read

| Role | Can see |
|---|---|
| Organization owner and admins | The whole log |
| **Auditor** (an organization role with read-only access to the audit log and nothing else; Enterprise) | The whole log |
| Space admins | Their spaces' events, as the space's Activity |
| Members | Their own actions, and the space's Activity view (jobs, automations, changes to content), without `network` and `authorization` detail |

### Query and export

- `audit.query` (filters: time range, actor, action, category, outcome, space, target) and `audit.export` (a range as a file), for organization admins and auditors, through the UI, the API, the CLI (`turnpanel audit export --from … --to … --format ocsf`) and MCP keys with the right role.
- **Formats:**
  - **TurnPanel JSONL** (the event above, with seals), verifiable offline.
  - **OCSF** (Open Cybersecurity Schema Framework) events: `authentication` → Authentication (3002), `account` → Account Change (3001), `authorization` and `tool` → API Activity (6003), `space`, `app`, `automation`, `model` and `system` → Entity Management (3004), `network` → Network Activity (4001), `data` and `secret` → API Activity (6003) with the target as the resource. The mapping table lives in `packages/api` beside the catalogue.
  - **CSV** of the core columns, for spreadsheets.

### Streaming (Enterprise)

Events stream as they are written to one or more destinations, each with its format, filters and delivery state:
- HTTPS (generic JSON, Splunk HTTP Event Collector, Datadog Logs);
- syslog (RFC 5424 over TLS);
- an S3-compatible bucket (hourly JSONL or OCSF objects, with the seals).

Delivery is at-least-once with the event `id` for de-duplication, retries with backoff, and a backlog that survives restarts. A destination that falls behind or fails is shown on the Audit page and raises a notification to admins.

## 9. In the UI

- **Organization menu → Audit** (owner, admins, auditors): a searchable, filterable list with each event's details and its chain status; export; streaming destinations (Enterprise); retention; Verify.
- **Each space's Activity** (screens.md §2) is the space's slice of the log, shown in plain words ("Priya started a job with Claude Code", "The Weekly report automation ran (succeeded)").
- **Profile → My activity:** a person's own actions, including where their API keys were used.

## 10. What isn't audited

Inside a space's VM, what a harness or program does with its own tools (reading a file, running a command) isn't a TurnPanel action and isn't in the audit log; it is in the job's events (job-events.md) and governed by the harness. Its effects that cross TurnPanel's boundaries are audited: network connections, secret deliveries, registry tool calls, and file changes made through TurnPanel's tools.

`job.moved` records a settled job tree's transfer in both source and target spaces, with the source and target
space ids and job count. It contains no transcript, copied folder names or secret values (jobs.md §10).
