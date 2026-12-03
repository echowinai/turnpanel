# Moving an organization to another machine

Decided 2026-11-13. "Move to another machine": an organization, everything in it, from the machine it runs on (the **source**) to a machine with nothing on it yet (the **target**), with a few minutes of downtime at a moment the admin picks, the same address afterwards where TurnPanel can move it, and an undo. It is a core feature of every edition (editions.md §0: Server Edition, and Enterprise built on it): self-hosted to self-hosted, self-hosted to TurnPanel Cloud, TurnPanel Cloud to self-hosted, and TurnPanel Cloud between its own computers (changing size, tier, location or provider) all run this engine. TurnPanel Cloud adds only what it alone has: making the target, R2 as the transfer store, moving its addresses and the bill (turnpanel-private docs/specs/cloud-migration.md).

It is not a space move between the nodes of a cluster (cluster.md §6, which keeps the organization where it is and moves one space) nor a space migration (space-migration.md, which makes a new space). It reuses the backup engine (backups.md): restic snapshots, the restore of everything into an empty data folder with re-keying (backups.md §7.4), and its layout (§4 there). No em dashes in what people read; fictional data in tests.

## 1. Words and states

- **Move:** one transfer of an organization, with an id `mov_` + ULID. The **source** drives it and keeps its state; the target follows.
- **Pairing:** how the target is told where the source is and is let in (§3). The admin creates the move on the source, which gives a **move code**; the code is entered on the target.
- **Transport:** where the snapshots go between them (§4): `direct` (the target pulls from the source), `s3` (an S3-compatible bucket), `file` (a file carried by hand), `cloud` (TurnPanel Cloud's R2, only when the control plane runs the move).
- **Seed:** the first full snapshot and its restore on the target, while the source keeps running. **Catch-up:** later snapshots that bring the target closer (any number, each small). **Final:** the last snapshot, taken with the source quiet, at the switch.
- **Switch:** the moment the target takes over (§6). **Undo window:** how long after the switch the move can be undone (§7); 24 hours by default (1 hour to 7 days, `move.start`'s `undoHours`).

### 1.1 States

The source's `machine_moves.state` (cluster database), and the only state anyone reads:

| State | Means | Next |
|---|---|---|
| `paired` | The move exists and has a code; no target has used it yet | `seeding`, `cancelled` |
| `seeding` | A target has used the code; the seed and catch-ups run | `ready_to_switch`, `failed`, `cancelled` |
| `ready_to_switch` | The target holds a restored copy at most a catch-up behind | `switching` (at the chosen time or now), `seeding` (a catch-up), `cancelled` |
| `switching` | Source quiet, final snapshot, target restoring and starting, address moving | `switched`, `rolled_back`, `failed` |
| `switched` | The target is the organization; the source is in moved mode (§6.4) and keeps everything for the undo window | `finished`, `rolled_back` (undo) |
| `finished` | The undo window ended (or the admin finished early); the source's data is set aside (§7.3) | |
| `rolled_back` | The switch failed or was undone; the source is the organization again | |
| `failed` | Stopped before the switch with an error; nothing changed on the source | |
| `cancelled` | Cancelled by an admin before the switch | |

A move before `switching` never changes the source's organization. `failed` and `cancelled` leave the target as a fresh install again (§5.4).

### 1.2 What moves

Everything a full restore point holds (backups.md §4), taken by the same engine:

- **The organization:** the cluster database, the node identity (`<data>/node/node.json`, its keys and certificates), `<data>/secrets/` (ciphertext under the organization data key), the app databases, the audit log (`<data>/node/audit/`), and the node secret key carried as `org/.node-secret-key` exactly as backups carry it, only to re-key (§5.3).
- **Every space** with its database, folders and disks (a container's data folder, a VM's data disk image), and Computer's work folder; shared host folders whose "Back up this folder" is on (backups.md §4).
- **People, API keys, devices, invitations, harness sign-ins** (sessions too, but they are signed with a key each machine keeps to itself, so people sign in once more on the target, with the same password, §5.3) (they live in the databases and in members' homes in the spaces), **automations and their schedules**, **apps and their data**, **extensions** (installed again from their sources on the target, as a restore does).
- **The account connection and the tunnel licence** when they are organization secrets (self-hosted). Where the machine's configuration gives them (`account_device_token_file`, `tunnel_licence_file`: TurnPanel Cloud), they belong to the machine, not the organization, and don't move (§8).

### 1.3 What doesn't

- **Machine configuration:** `turnpanel.toml` and every setting the configuration manages (config-and-air-gap.md), listeners and ports, HTTPS certificates, Caddy's configuration, trusted proxies. The target keeps its own; the move's report lists the source's that differ, so the admin can set them.
- **What a restore point leaves out** (backups.md §4): base images (the target downloads them), models, run state, caches, logs older than 7 days, `node/addon/` binaries.
- **Shared host folders** whose backup is off, and **files local spaces' jobs wrote outside their folders** (space-runtime.md §8). The plan lists both before anything starts.
- **Other nodes.** A move takes a single-node organization. One with other nodes is refused (`conflict`, details `{ reason: "multi_node", nodes: [...] }`): its nodes move one at a time with the cluster engine (§12).

### 1.4 Size and fit

The plan (`move.plan`, §9) measures what will move (`restic` reads the sizes the layout lists, backups.md §4, without reading file contents) and the target says its free space when it pairs (§3.3). A target with less free space than the measured size plus 20% (restic's staging and the restored copy coexist during the switch, §5.3) is refused at pairing (`conflict`, `{ reason: "too_small", needBytes, freeBytes }`). The `direct` transport also needs that much free on the source, for its local repository (§4.1); `move.plan` says so.

## 2. Who can move

- **On the source:** the organization **owner** creates, switches, undoes and cancels a move (`move.*` tools, access `manage` restricted to the owner in the handler, as ownership transfer is). Admins can read its state.
- **On the target:** only an **empty** install accepts a move: no space but Computer, no Computer work or files, no connected tools, credentials, invitations or additional people. A single setup owner (including Personal's automatic owner) and setup preferences are allowed, with explicit replacement guidance. Before an owner exists, receive from the machine itself or with the setup link's token (identity.md §6). Once an owner exists, receiving requires that owner's browser session. It is also available from the shell (`turnpanel move receive`, §10). A target with an organization in it refuses (`conflict`, `{ reason: "not_fresh" }`): a move never merges organizations.
- **Air-gapped** organizations (config-and-air-gap.md) may use `direct` (on their own network) and `file`; `s3` only to an endpoint the air-gap allow-list has; `cloud` never.

## 3. Pairing

### 3.1 The move code

`move.start` on the source answers a **move code**, shown once (with "Copy"), valid for 24 hours and for one target:

```
tpmove1.<base64url(JSON)>.<base64url(HMAC-SHA256(secret, JSON))[:16]>
```

The JSON: `{ v: 1, moveId, org: <name>, source: [<url>...], key: <source move public key, Ed25519, base64>, secret: <32 random bytes, base64url>, transports: ["direct"|"s3"|"file"...], exp }`.

- `source`: the URLs the target may reach the source at, best first: its public address (reaching.md §3.1: your domain or the tunnel's own name (addon.md §7)), then its direct listener's own addresses when it has them. Every URL must be HTTPS except a private (RFC 1918, ULA) or Tailscale address, which the admin is warned about and which is still safe (§3.4).
- `key`: a fresh Ed25519 key pair made for this move; the private half stays in the source's secret store (`move.<moveId>.key`, sealed) until the move ends.
- `secret`: 256 bits from the CSPRNG. Everything else is derived from it with HKDF-SHA256 (`salt = moveId`):
  - `info "turnpanel-move auth"` → the **auth key** (HMAC requests both ways, §3.2);
  - `info "turnpanel-move restic"` → the **move password**, 32 bytes as base64url, restic's password for the move's repository (§4);
  - `info "turnpanel-move check"` → the 6-word **check phrase** both screens show (§3.3).

The code is a credential: it is never logged, sent only to the target's screen or shell, and kept on the source only as `HMAC-SHA256(auth key, "code")`. It can be shown again (`move.code { moveId }`) until a target uses it; that also rotates it (a new secret and key, the old code dead).

### 3.2 Authenticating each side

No trust on first use: the target trusts the source because the code names the source's key, and the source trusts the target because it holds the secret.

- **Target to source.** Every request from the target to the source's move routes (`/api/v1/move/*`, §4.1 and §5) carries `Authorization: TurnPanelMove <moveId>:<timestamp>:<nonce>:<HMAC-SHA256(auth key, method \n path \n timestamp \n nonce \n sha256(body))>`. The source refuses a timestamp more than 5 minutes off, a nonce it has seen in the last 10 minutes, and any request for a move not in `paired`, `seeding`, `ready_to_switch` or `switching`, all as `401` with no detail.
- **Source to target.** The source signs every answer that carries a decision (`/hello`, `/state`, `/started`) with the move key: header `X-TurnPanel-Move-Signature: <Ed25519 over the body>`. The target refuses an answer whose signature doesn't verify against `key` from the code. Snapshot data needs no signature: restic authenticates every blob with the move password.
- **Binding to one target.** The first `/hello` that verifies records the target's own Ed25519 key (`targetKey`, made by the target for this move) and its fingerprint in `machine_moves.target_key`; from then on every target request also carries `X-TurnPanel-Move-Target: <Ed25519 signature over the auth header>`, and a second target using the same code is refused (`conflict`, `{ reason: "already_paired" }`).

### 3.3 The handshake

1. On the target (setup's "Move from another TurnPanel", §11.1, or `turnpanel move receive --code ...`), the code is parsed and its HMAC checked (a mistyped code fails here, with "That code isn't complete. Copy it again.").
2. The target calls `POST <source>/api/v1/move/hello` with `{ targetKey, turnpanelVersion, platform, arch, freeBytes, sandbox: { containers, vms }, name? }`. It tries the `source` URLs in order and uses the first that answers.
3. The source checks: the move's state, its version against the target's (the target's `turnpanelVersion` must be the same or newer: older is `conflict`, `{ reason: "target_older", need }`), that the target can run what the spaces need (a VM space on a target without VMs is listed, not refused: it becomes a container space only through a space migration later, so the plan says the space will not start there), and the fit (§1.4). It answers, signed: `{ moveId, organization: { id, name }, sizeBytes, spaces: [{ id, name, sandbox, bytes, startsOnTarget }], transport, repository? (§4), checkPhrase }`.
4. Both screens show the **check phrase**; the admin confirms on the source ("The other machine shows: …") within 10 minutes, or the move goes back to `paired` with a new code. Only then does the source enter `seeding`. This is the step that defeats a code read over a shoulder.

Audit (audit.md): on the source `move.created`, `move.paired` (target fingerprint, platform, address it came from), `move.confirmed`, `move.code_rotated`; on the target `move.received` (moveId, source URL).

## 4. Transports

All four carry restic snapshots taken by the backup engine (backups.md §6: consistent database copies, the manifest, tags `turnpanel`, `org:<id>`, `move:<moveId>`, `phase:seed|catchup|final`), into one repository per move whose password is the move password (§3.1). The target restores with `restic restore --overwrite if-changed --delete` into its staging folder (§5.3), so a catch-up rewrites only what changed. Snapshots are taken on the source with the same memory limits as backups (backups.md §2).

### 4.1 `direct`: the target pulls from the source

The source is the machine already reachable at the organization's address; the target may be anywhere (behind a home router, no address of its own). So the target pulls.

- The source keeps the move's repository locally at `<data>/move/<moveId>/repo` (0700, the service account) and serves it **read-only** at `GET|HEAD <source>/api/v1/move/restic/...`, implementing restic's REST backend protocol v2 read side (`GET /config`, `GET /keys/`, `GET /<type>/` listings, `GET|HEAD /<type>/<name>` with `Range`) for this move only. Writes, deletes and lock creation are `405`: the target opens it with `restic --no-lock`.
- restic on the target reaches it as `rest:<source>/api/v1/move/restic/` with the auth header of §3.2 added by a local forwarding proxy in the target's server (restic's `rest` backend sends only Basic auth, so the target's server runs a loopback proxy on a random port that adds the headers and forwards; restic's `RESTIC_REPOSITORY` is `rest:http://127.0.0.1:<port>/`).
- Limits: only while the move is `seeding`, `ready_to_switch` or `switching`; at most 4 concurrent requests per move; responses stream from disk. The route is served on the proxy listener and the direct listener alike (it is "from outside", reaching.md §1).
- The local repository is removed when the move ends (§7.3) or fails.

### 4.2 `s3`: through a bucket

- The source names one of its backup targets (`move.start { transport: "s3", targetId }`); a bucket for the move alone is added as a backup target first (Settings > Backups, `backups.targets.add`), so there is one way to give, check and keep a bucket's keys. The move's repository is **the target's backup repository** (backups.md §3), so the seed is incremental on the existing backups; the move adds a key slot with the move password (`restic key add`), which `move.finish`, `cancel` and `failed` remove (`keyRemove`).
- The handshake's answer gives the target `repository: { kind: "s3", endpoint, region, bucket, prefix, pathStyle, accessKeyId, secretAccessKey, organizationPath }`, encrypted to the target's key (X25519 from the Ed25519 `targetKey`, sealed box). The admin may give read-only keys for this (the plan suggests it).

### 4.3 `file`: carried by hand

For an air-gapped target or one that can reach nothing: `move.start { transport: "file" }`.

- The file is **the move's restic repository as an uncompressed tar** (`<org>-<date>.tpmove`), written to `<data>/move/<moveId>/` and offered as a download (or `turnpanel move export --out <path>`), plus a 200-byte trailer `{ moveId, organization, snapshot, bytes, sha256 }`. restic's own format, rather than core's older `turnpanel backup create` stream (cluster.md §6): one restore path for every transport, restic's per-blob authentication, and the seed's deduplication.
- With a file there are no catch-ups: taking the file **is** the final snapshot. `move.start` with `file` therefore asks for the switch at once: the source goes quiet (§6.1), writes the file, and enters moved mode; the undo (§7) is the source coming back. The admin loads the file on the target (setup's "Move from another TurnPanel" → "From a file", or `turnpanel move receive --file <path> --code <code>`; the code supplies the password and the check phrase).

### 4.4 `cloud`: TurnPanel Cloud's R2

Only when TurnPanel Cloud's control plane runs the move (turnpanel-private cloud-migration.md): the move's repository is a prefix in R2 the control plane names, with short-lived credentials it hands each side through the fleet agent (source read-write, target read-only). Core reads them from the file the setting `move_repository_file` names: `{ moveId, repository, regionHint, credentialsFile }`, `credentialsFile` as a managed backup target's (backups.md §3), read before every restic command. `move.start { transport: "cloud" }` is refused (`transport_unavailable`) without that file; its `moveId`, when given, becomes the move's id (the control plane's and core's are then the same). The target reads the repository from its own `move_repository_file` (its read-only credentials, refreshed by its agent for the move's whole life) rather than from the source's sealed copy, whose credentials expire within 6 hours while a catch-up can come days later; without that file it falls back to the sealed copy. Otherwise exactly `s3`.

## 5. Seeding, catch-up and the target's restore

### 5.1 Seeding

The source takes the seed snapshot as soon as the move is confirmed (`seeding`), then a catch-up every 30 minutes while the move waits (`ready_to_switch`), and one right before the switch. Each run is the backup engine's snapshot (`BackupService.snapshot`, the pipeline a scheduled run uses, backups.md §6) into the move's repository, tagged `move:<moveId>` and `phase:<seed|catchup|final>`, and recorded in `machine_moves.snapshots` and `progress` rather than as a `backup_runs` row: the move's repository isn't a backup target, and the Backups page shouldn't list it. A failed seed is tried again twice (10 and 30 minutes later), then the move is `failed` with the error; a failed catch-up is tried at the next interval.

### 5.2 The target follows

The target polls `GET <source>/api/v1/move/state` (signed answer: `{ state, snapshots: [{ id, phase, at, bytes }], switchAt?, switchRequested }`) every 15 seconds and restores each new snapshot it hasn't. After a restore it reports `POST <source>/api/v1/move/progress` `{ restoredSnapshot, bytes, errors[] }`; the source enters `ready_to_switch` after the first restore of the seed that reports no errors.

### 5.3 Where the target restores

Into `<data>/.move-staging/snap/` (`restic restore --overwrite if-changed --delete --no-lock`), kept between seed and catch-ups, with the target's own state in `<data>/.move-target.json` (0600: the move id, the code's secret, the target's keys, the snapshots restored). A target restart during seeding keeps both and carries on. At the switch the final restore is assembled into `<data>/.restore-staging/`, the folder setup's restore uses (backups.md §7.4), re-keyed (below), and only then marked `READY` (§6.3). The target stays a fresh install showing the move's progress page until the switch: nothing in the staging folder runs.

**Node identity is kept.** The organization arrives with its node id, its node keys and certificates and its audit chain: the target **is** that node from the switch on. This keeps every device link, API key, the audit log's signatures and the tunnel's device id (`tp2-<nodeId>`, addon.md §7) valid, and is what setup's restore already does. It is safe because the source never runs that node again after the switch except by undo (§7), which first stops the target (§7.2): two copies never serve at once. Re-keying is setup's restore's (backups.md §7.4): the organization data key is unwrapped with `org/.node-secret-key` and wrapped again under the target's own node secret key, which never leaves the target. **Sessions don't survive:** their cookies are signed with the node's session key, which is derived from the machine's own secret key and so differs on the target. Everyone signs in once more after the switch, with the same password; API keys, device links and harness sign-ins keep working.

**Progress and ownership (settled 2026-11-14).** The target's `bytesDone`/`bytesTotal` are those of the snapshot it is restoring: restic's restored plus skipped (already in place) bytes out of restic's own total, never going backwards, and equal at the end of each restore (until restic reports, the total is the source's size estimate). Files keep their owners; one owned by a host id outside the space's namespace mapping comes back as the space's `nobody`, as backups restore it (backups.md §2).

**After the switch.** The target keeps asking the source for undo or finish only at the source's addresses that aren't now its own (the organization's address serves the target from the switch), quietly: the source being out of reach then is expected, logged, not shown as an error. When the source reports `finished`, the target's state becomes `finished` and it stops asking.

### 5.4 Cancelling and failing before the switch

`move.cancel` (source) or a `failed` move: the source stops serving the repository and removes it (or the key slot, `s3`), tells the target (`state: "cancelled"` in its next poll), and the target empties its staging folder and shows "The move was cancelled on <source>." with "Start again" (setup's first page). The target's own fresh organization was never touched.

## 6. The switch

`move.switch { moveId, at?: "now" | <ISO time> }` on the source, from `ready_to_switch`. A scheduled switch waits for `at` (and shows a countdown on both sides and a banner to everyone signed in on the source from 30 minutes before: "This organization moves to another machine at 14:00. It will be unavailable for a few minutes."). Then, in this order, each step recorded in `machine_moves.steps` (JSON) so a restart of either side carries on:

### 6.1 Source goes quiet (`quiescing`)

1. Stop new jobs and turns everywhere (the job queue refuses with `unavailable`, "This organization is moving"), interrupt running turns after 60 seconds' notice to their owners (jobs.md §6's interrupt), pause every automation (no new runs; running ones are interrupted the same way), stop every space's VM or container, close app sessions.
2. Put the server's API into **moving mode**: everything but sign-in, the move routes, `GET` of the move's state and health answers `503` `unavailable` with `details: { reason: "moving", moveId }`; the UI shows a full-page "Moving to another machine" with progress.

### 6.2 Final snapshot (`final_snapshot`)

The backup engine's snapshot with every database copied at one moment (nothing writes any more), tagged `phase:final`. The target restores it (`--overwrite if-changed --delete`) and reports.

### 6.3 Target starts (`target_starting`)

The source answers the target's poll with `switchRequested: true` and the final snapshot id. The target, after restoring it:

1. Writes `READY` in the staging folder and exits with code 75; its service starts it again and the server puts the staging folder in place (backups.md §7.4), re-keying the node (§5.3).
2. Starts as the organization with every space and automation **resumed** (unlike setup's restore, which pauses them: a move's spaces were stopped for minutes, not restored from the past), each space starting as at any start. `workspace.settings.moved_from` is `{ moveId, source, at }`, which the app's banner reads (§11.3).
3. Runs the **health gate**: `turnpanel doctor` checks with no `critical` result, every space that ran on the source started (or is listed as not starting, §3.3), the databases open and pass `quick_check`. A `critical` check the source itself already had right before the switch (the source sends their ids as `sourceCritical` in its `/state` answer) doesn't fail the gate: the gate is about what the move broke, not what was broken before. It then reports `POST <source>/api/v1/move/started` `{ healthy, checks, spaces: [{ id, started }] }`; a rollback names the failing checks. A gate that fails, or no report within 30 minutes, rolls the switch back (§7.1).

### 6.4 Address and the source (`address`, then `switched`)

- **Self-hosted with the tunnel:** the tunnel licence is an organization secret, so it arrived with the data. The source stops its tunnel first (`tunnel.stop`, addon.md §7), then tells the target to start it (the `started` answer says `startTunnel: true`); the relay accepts the target as the same device (§5.3). The address follows with no broker change.
- **Your own domain:** the public address is `public_url` (reaching.md §3.1), which moved with the organization. The source's page and the move's report give the DNS change: the domain's A/AAAA records now point to the target's address (the target reports its public addresses in `/hello`), or, if the domain is CNAMEd to the tunnel's own name (addon.md §7), nothing to change. Until the change spreads, people reach the target at its own addresses.
- **Licences that differ** (a TurnPanel Cloud computer, which gets its licence from configuration, §8): the address moves through the broker's transfer (§8.2), which TurnPanel Cloud's control plane runs. The source then waits in the `address` step (at most 30 minutes, then rollback, §7.1) until `turnpanel move address-done <moveId>` (host command, run by Cloud's fleet agent once the transfer is made) says the name now points at the target.
- The source then enters **moved mode** (`switched`): its server answers every page with "This organization moved to <target address> on <date>." and a link, every API call with `410` `gone` `{ reason: "moved", to }`, keeps the move routes for the undo, and starts nothing. Its tunnel stays stopped. Its data folder is untouched until the move finishes (§7.3).

Audit: `move.switch_requested` (who, when), `move.switched` (snapshot, bytes, downtime seconds), on the target `move.started` and `organization.moved_in` (the first event in its continued chain).

## 7. Undo, rollback and finishing

### 7.1 Rollback during the switch

A failure in `switching` (the final snapshot fails, the target's restore fails, the health gate fails or times out, the address step fails): the source answers the target's next poll with `state: "rolled_back"`, which makes the target stop the organization, move the staging copy aside into `<data>/.move-aborted-<time>/` and become a fresh install again), the source restarts its tunnel, leaves moving mode, starts its spaces and automations, and records `rolled_back` with the reason. Downtime: the switch's time plus a restart.

### 7.2 Undo after the switch

`move.undo { moveId }` on the source (owner), during the undo window. The target's changes since the switch are **lost**; the confirmation says so with what the target has done since (its jobs, files and messages counted from the target's `/api/v1/move/state`, which the target serves for the source after the switch with the same signed scheme reversed). Order: the target stops its organization (it polls the source's move state every 30 seconds while `switched` and stops on `undo_requested`, then confirms with `POST <source>/api/v1/move/undone`; or the source's admin confirms it is unreachable and turned off), the address comes back (the target stops its tunnel, the source starts its own; for Cloud, the transfer back), the source leaves moved mode and resumes. A target that can't be reached is not assumed stopped: the undo then needs the admin to tick "The other machine is turned off" (two machines serving the same organization would diverge).

To keep the target's later work instead, the admin moves back: a new move from the target to the source (the source is then wiped first with "Start fresh" on its moved page, because a target must be fresh).

### 7.3 Finishing

At the end of the undo window, or `move.finish { moveId }` earlier: the source's state becomes `finished` and the move's local repository and `s3` key slot are removed. Its moved page offers "Delete the old data and start fresh" (`move.cleanup`, typed confirmation of the organization's name): the running server holds the databases open, so cleanup leaves a marker (`<data>/.move-cleanup`) and the next start moves the data folder to `<data>/.moved-<moveId>/` (deleting it, or setting aside what it can't delete yet, as setup's restore does) and comes up as a fresh install, for another organization or for receiving a move. TurnPanel Cloud deletes the source computer itself (cloud-migration.md).

## 8. Addresses between different licences

### 8.1 When it applies

Only when source and target hold different tunnel licences: a TurnPanel Cloud computer (licence from `tunnel_licence_file`, one per computer) on either side. Self-hosted to self-hosted needs none of this (§6.4).

### 8.2 The broker's transfer

The tunnel broker (turnpanel-private apps/tunnel-broker) gains one licensed pair and one admin route. A transfer moves a name and every custom hostname on it from licence A to licence B in one D1 transaction; B must hold no name (or the call says `replace: true` and B's name is released in the same transaction); the relay of the name closes A's agents (`4008`) so they re-resolve and find nothing, and B's agent connects.

| Route | Who | Body | Answer |
|---|---|---|---|
| `POST /v1/tunnel/transfer/offer` | licence A (Bearer) | `{ toLicenceKeyHash? , expiresInSeconds?: 60..3600 }` | `{ offer: "tpto1.<...>", expiresAt }`: an opaque one-time token the broker keeps only as its SHA-256, with A, its name, the expiry and `toLicenceKeyHash` (SHA-256 of B's key), which binds it to one licence (as built 2026-11-13: stored rather than MAC'd, so it is single-use without a second broker secret). `404 no_tunnel`, `409 managed_endpoint`, `429 rate_limited` (5 open offers per licence), `400` for bounds |
| `POST /v1/tunnel/transfer/accept` | licence B (Bearer) | `{ offer, replace?: boolean }` | `{ endpoint: { subdomain, hostname }, domains: [hostname...] }`. `410 offer_expired` (also when A no longer holds the offered name), `409 offer_used`, `409 has_name` (without `replace`), `403 wrong_licence`, `404 offer_not_found`, `409 same_licence`, `409 managed_endpoint` when either side is a Cloud licence (those go through the admin route) |
| `POST /admin/endpoints/:subdomain/transfer` | admin token (Cloud's control plane) | `{ fromLicence, toLicence, replace?: boolean }` | the same answer; `409 not_holder` when `fromLicence` doesn't hold the name; the name's Cloud flag becomes the receiving licence's kind |

Custom hostnames keep their payment and their Cloudflare custom hostname (they belong to the name). The transfer is recorded in the broker's log with both licence ids.

### 8.3 The add-on and core

The add-on gains (0.2.3), behind feature `tunnel-transfer`: `POST /v1/tunnel/transfer/offer { licence, toLicenceKeyHash?, expiresInSeconds? }` and `POST /v1/tunnel/transfer/accept { licence, offer, replace? }`, answering the broker's bodies (addon.md §7), with the broker's code in `details.reason` of a refusal. Core's client: `AddonClient.tunnelTransferOffer(licence, { toLicenceKeyHash?, expiresInSeconds? })` and `tunnelTransferAccept(licence, offer, { replace? })` (apps/server/src/addon/client.ts). Core uses them only when the move's handshake says the licences differ and neither is managed (a self-hosted organization moving to a new account's licence is the one such case: the source offers bound to the target's licence hash from `/hello`, the target accepts at §6.4). Managed licences are left to the control plane.

## 9. Tools (`packages/api/src/tools/move.ts`)

| Tool | Who | Input | Output |
|---|---|---|---|
| `move.plan` | owner, admins read | `{ transport?: "direct" \| "s3" \| "file", targetId? }` | `{ sizeBytes, sourceFreeBytes, needsSourceBytes, spaces: [{ id, name, sandbox, bytes }], notMoved: [{ what, why }], configDiffers: [...], blockers: [{ reason, detail }] }` (§1.2 to §1.4) |
| `move.start` | owner | `{ transport, targetId? (`s3`), undoHours?: 1..168 }` | `{ move, code }` (the code once, §3.1) |
| `move.code` | owner | `{ moveId }` | `{ code }`: rotates it (§3.1); `conflict` once paired |
| `move.confirm` | owner | `{ moveId, checkPhrase }` | `{ move }` (§3.3) |
| `move.get` | owner, admins | `{ moveId }` | `{ move }` |
| `move.list` | owner, admins | `{}` | `{ moves: [move] }`, newest first, at most 20 |
| `move.switch` | owner | `{ moveId, at?: "now" \| string }` | `{ move }` |
| `move.cancel` | owner | `{ moveId }` | `{ move }`; before `switching` only |
| `move.undo` | owner | `{ moveId, targetOff?: boolean }` | `{ move }`; `switched` within the window |
| `move.finish` | owner | `{ moveId }` | `{ move }` |
| `move.cleanup` | owner, on a moved source | `{ moveId, confirmName }` | `{ removedBytes }` |

`move` is `{ id, state, transport, createdAt, createdBy, target: { fingerprint, platform, arch, address?, turnpanelVersion } | null, checkPhrase? (while confirming), progress: { phase, snapshot?, bytesDone, bytesTotal, etaSeconds } | null, snapshots: [{ id, phase, at, bytes, restoredAt? }], switchAt, switchedAt, downtimeSeconds, undoUntil, error: { code, message } | null, steps: [{ step, at, ok }] }`.

Error codes (in `details.reason` of an `ApiError`): `multi_node`, `not_fresh`, `too_small`, `target_older`, `already_paired`, `bad_check_phrase`, `wrong_state`, `transport_unavailable` (air-gapped, §2), `source_unreachable`, `snapshot_failed`, `restore_failed`, `health_gate`, `address_transfer`.

The target's side is setup routes, not tools (it has no organization yet), as setup's restore's are (backups.md §10):

- `POST /api/v1/setup/move/open { code }` → `{ moveId, organization, source, checkPhrase, spaces, sizeBytes, transport }` (§3.3; the target's key is made here),
- `POST /api/v1/setup/move/open-file?code=<code>` (or the header `X-TurnPanel-Move-Code`; the setup token as `?setupToken=` or `X-TurnPanel-Setup-Token`) with the `.tpmove` upload as the body (`application/octet-stream`, streamed to disk),
- `GET /api/v1/setup/move` → `{ state, phase, bytesDone, bytesTotal, snapshotsRestored, error, source, organization }`, and after the switch `{ state: "switched", movedFrom }` for the banner,
- `POST /api/v1/setup/move/abandon {}` (back to a fresh install, §5.4).

Their schemas are in `packages/api` (`setupMoveOpenInput`, `setupMoveStatus`, ...). The source's routes for the target (`/api/v1/move/hello`, `/state`, `/progress`, `/started`, `/undone`, `/restic/...`) are HTTP routes with the §3.2 scheme, their bodies schemas in the same file.

## 10. CLI (cli.md §3, host commands over the admin socket)

| Command | Does |
|---|---|
| `turnpanel move start [--transport direct\|s3\|file] [--target <id>] [--undo-hours <n>] [--json]` | `move.start`; prints the code |
| `turnpanel move confirm <moveId> <check phrase> [--json]` | `move.confirm` |
| `turnpanel move status [<moveId>] [--json] [--follow]` | `move.get` / `move.list` |
| `turnpanel move switch <moveId> [--at <time>]`, `cancel`, `undo [--target-off]`, `finish`, `cleanup --confirm-name <name>` (all but `cleanup` take `--json`, printing the move) | the tools |
| `turnpanel move address-done <moveId>` | The address was moved outside TurnPanel (TurnPanel Cloud's control plane, §6.4); the switch carries on |
| `turnpanel move export <moveId> --out <path>` | the `file` transport's file (§4.3) |
| `turnpanel move receive --code <code> [--file <path>] [--follow] [--json]` | on a fresh target: the setup routes, from the shell; prints the check phrase (`--json`: `SetupMoveOpened`). With `--follow` it waits through the switch's restart and then prints `move owner-link`'s link |
| `turnpanel move plan [--transport <t>] [--json]` | `move.plan` (TurnPanel Cloud's fleet agent reports `sizeBytes`) |
| `turnpanel move target-status [--json]` | this machine as a target: `SetupMoveStatus` (the setup route's answer), for TurnPanel Cloud's fleet agent |
| `turnpanel move owner-link [--json]` | after a move arrived here: a one-time sign-in link (once, an hour, as `signin-link`'s) for the organization's first owner. A TurnPanel Cloud organization signs in with TurnPanel only, and that setting and its account token stay with the Cloud computer, so moved out to the owner's machine this is how they get in; then they connect the TurnPanel account again or set a password (settled 2026-11-14) |

## 11. Screens

### 11.1 Setup: "Move from another TurnPanel"

Setup's first page (screens.md §3) offers three ways: create an organization, restore from a backup (backups.md §7.4), **move from another TurnPanel**. The last: a box for the move code (or "From a file" with an upload), then the source's organization name, address and the **check phrase** in large type ("Confirm on <source> that it shows these words"), then the move's progress (the seed's bytes, each catch-up, "Ready: the switch happens on <source>"), then during the switch the steps, then the organization's sign-in page.

### 11.2 Settings > Move to another machine (organization owner; "Data" group)

1. **Plan:** what moves, its size, what doesn't (§1.3) and the blockers, and the transport choice (direct, a bucket, a file) with one line each.
2. **Code:** the move code with Copy, "Use it on the other machine in Setup > Move from another TurnPanel, or `turnpanel move receive`", and its expiry.
3. **Confirm:** the check phrase field when a target pairs.
4. **Seeding:** progress, then "Ready to switch" with **Switch now**, **Switch at…** (date and time, with the organization's time zone), and Cancel. An estimate of the downtime (the last catch-up's duration plus a restart).
5. **Switched:** where it went, **Undo** (until the time shown) and **Finish now**.

### 11.3 After the move

On the target, a banner to admins for 7 days: "Moved from <source> on <date>. Check the settings that belong to a machine: <list>." (§1.3). On the source, the moved page (§6.4).

## 12. The cluster engine (phase 3, outline)

For two machines that can reach each other over node links (cluster.md §4): the target joins the organization as a node (`cluster join`), each space moves with the space move (cluster.md §6: pause, copy, switch, start; one space unavailable at a time, not the whole organization), the target becomes the front door and primary (reaching.md §3, cluster.md §3), and the source leaves (`cluster leave`). Computer can't move this way (it belongs to its node); its work folder is copied as files and the source's Computer is left behind. `move.start { transport: "cluster" }` will run it with the same states (§1.1), `seeding` being the space moves and `switching` the front-door handover. Not in the first release.

## 13. Tests

- Unit: the code format and HMAC, HKDF derivations, the auth scheme (replay, skew, wrong key, second target), state transitions and their refusals, the plan's sizes and blockers, the read-only REST backend (every method, ranges, 405 for writes), file trailer, rollback and undo paths, re-keying with the node id kept; with the fake restic.
- Integration with the real restic and two server processes on two data folders (one machine, two ports): direct seed, two catch-ups, scheduled switch, health gate pass and fail (rollback), undo, finish and cleanup; `s3` against MinIO; `file`.
- End to end (cloud-migration.md §10 for Cloud): two machines (two Flatcar QEMU VMs or two Linux hosts), with container spaces holding subordinate-uid files, a running automation, a signed-in session and a tunnel address: after the switch the session still works at the same address, files keep their owners, the automation runs on the target, the source shows its moved page; then undo, then a move back.

## 14. Build plan

Work packages, each with its own PRs and tests, in this order of dependency. The interfaces between them are the sections named; a package that needs to change one changes this file in the same PR.

| WP | What | Repo, likely files | Depends on | Done when |
|---|---|---|---|---|
| **WP1 Move engine** | `machine_moves` (migration), states and steps (§1.1, §6, §7), pairing and auth (§3), handshake, the move's snapshots (§5.1), the read-only restic REST route and the target's forwarding proxy (§4.1), `s3` key slots (§4.2), `file` export and import (§4.3), the target's staging, restart and re-keying with the node id kept (§5.3), quiesce and moving mode (§6.1), moved mode (§6.4), rollback, undo, finish, cleanup, tools (§9), setup routes, CLI (§10), audit events | core: `apps/server/src/move/*` (new), `apps/server/src/backups/{service,restic,setup-restore}.ts`, `packages/api/src/tools/move.ts`, `apps/cli`, migrations, `docs/specs/{migration,backups,cli}.md` | none | §13's unit and integration tests pass: two servers on one machine move with `direct`, `s3` (MinIO) and `file`, including rollback, undo and finish |
| **WP2 Screens** | Setup's "Move from another TurnPanel" (§11.1), Settings > Move to another machine (§11.2), moving and moved pages, banners (§11.3) | core: `apps/ui/src/setup/*`, `apps/ui/src/settings/Move*.tsx` (new), `docs/specs/screens.md` | WP1's tool and route schemas (can start on them with fakes) | UI tests for every state; screenshots light and dark |
| **WP3 Address transfer** | Broker routes (§8.2), add-on endpoints and feature `tunnel-transfer` (§8.3), core's use of them | private: `apps/tunnel-broker/src/{index,tunnels}.ts`, a migration; `addon/src/tunnel/*`; core `apps/server/src/addon/client.ts`, `apps/server/src/move/address.ts` | none (core's use after WP1) | broker tests (offer, accept, replace, expiry, wrong licence, Cloud licences refused on `/v1`, admin route with custom hostnames), add-on e2e against a local broker |
| **WP4 Cloud orchestration** | cloud-migration.md: the control plane's move Workflow, R2 move prefixes and credentials, receiving mode, fleet agent actions, address transfer by admin route | private: `apps/cloud/src/{move,provision,desired}.ts`, `fleet-agent/src/*`, `docs/specs/cloud-protocol.md` | WP1 (core's tools and CLI the agent drives), WP3 (admin transfer) | control plane tests with fake agents; agent tests; a move between two real Cloud computers (Vultr to HostHatch) |
| **WP5 Portal and billing** | "Change size or location" on the computer page, the plan and price difference, scheduling, progress, undo; Stripe subscription change with proration; admin fleet view | private: `apps/web/app/routes/account/computer.tsx`, `apps/web/app/lib/{cloud,cloud.server,cloud-billing.server}.ts`, `apps/web/app/routes/admin/fleet*.tsx` | WP4's internal API (cloud-migration.md §6) | web tests; screenshots |
| **WP6 End to end** | §13's end-to-end test on two Flatcar QEMU VMs (self-hosted to self-hosted, with a tunnel address), then Cloud: Vultr to HostHatch and back, and self-hosted into Cloud | core `images/` e2e scripts; private `images/cloud/e2e/` | WP1 to WP5 | the runs pass and their logs are kept with the release |


## Receiving after setup (ticket #183)

Welcome offers **Move from another TurnPanel** in every variant, including Personal, independently of owner creation. Settings > **Move or import** offers **Import a move**, explains eligibility, and sends populated targets to a separate fresh installation or new Cloud instance without deleting data. `GET /api/v1/setup/move/eligibility` exposes the shared target eligibility decision. Both target open routes and final activation enforce it. While receiving, other API writes are held so setup cannot create work behind the importer.

Personal accepts an organization with exactly one owner and no other people (including removed accounts) or invitations. It keeps that owner's identity, data and keys; the existing loopback Personal session opens as that owner without sign-in. It never folds team members into the owner. Decrypted snapshots are checked before reporting a seed ready and before activation. Teams receive on Server or Cloud instead. Sandbox types and boundaries are preserved; unsupported sandboxes are explained and a file cannot be activated on an incompatible runtime. Migrate the space on the source or choose a compatible destination.

For a `.tpmove` file, the corresponding move code is required to decrypt it. This is distinct from a backup restore. `open-file` decrypts into move staging and returns source identity, size and spaces in `waiting_confirmation` with `transport: file`. This step survives reload. No online phrase is required: the person checks the source then explicitly posts `POST /api/v1/setup/move/import-file`. Only this action activates staging and restarts. Abandon before activation removes staging only. File failures leave the target unchanged and explain Undo on the already paused source. Code moves retain the source phrase, catch-ups, source-controlled switch and undo. Setup-link credentials are preserved through receive navigation and requests.

File checks also reject snapshots newer than the target. Shared host folder snapshots are refused with guidance to move their contents into a space on the source first, because recreating arbitrary host paths would change access boundaries. File archives are checked for traversal paths and links before extraction. The explicit shell `move receive --file ... --code ...` request checks the file, prints its authenticated organization identity and activates it through the same `importFile` operation.

Compatibility refusals after a code seed are terminal: the target stops polling and reports `errors` to the source. A source receiving restore errors fails the pre-switch move without marking the snapshot restored, or rolls back when already switching. Cancelling an active copy queues cleanup, aborts its restore, and removes staging only after the writer exits. Setup-link tokens survive both Stop and Start again redirects.
