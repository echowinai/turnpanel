# Space migration

Copying what a space holds into a **new** space, chosen fresh: another runtime (VM, container or local), another node, other resources. It is how a space changes what runs it (decided 2026-11-01): a space's sandbox stays fixed at creation (space-runtime.md §9.1), and instead of converting a space in place, an organization admin makes a new one and migrates into it. The source space is never changed by a migration and is not archived by it, except by a switch (§5.1), which archives it as its very last step; otherwise the admin archives it once the new space is right.

A migration is not a move (cluster.md §6). A move takes the whole space, history included, to another node and keeps its identity. A migration makes a different space with a new id and copies a chosen part of the old one into it, leaving behind what can't or shouldn't follow, and says so before it starts.

For an identity-preserving VM conversion across nodes, use the explicit `convertToContainer` option on `spaces.move` (cluster.md §6). The new-space workflow below continues to copy only selected material.

## 1. What is migrated and what is not

This table is the contract. The plan (§3) lists every row for the actual space, with sizes and counts, and the new space keeps the final report (§6).

### 1.1 Migrated

| What | How | Notes |
|---|---|---|
| **Space files** (`/space`): memory, skills and their revisions, automation files, app folders, instruction files, everything else in it | Copied as files | Left out: `/space/.system/` (TurnPanel's own: quarantine, caches). The memory index, search index and skills table are rebuilt from the files in the new space, as at any start. Skill revisions are copied with their status, so a proposed revision is still proposed. |
| **Shared work** (`/work`) | Copied as files. **Optional** (on by default) | Ownership follows §4. Folders that can be rebuilt are left out by default (§1.3). Git worktrees are repaired when the path to `/work` changes (§4). |
| **Members' homes** (`/home/<user>`) | Copied as files. **Optional, per person** (on by default for every member who has one) | Always left out: harness sign-in files, TurnPanel's login homes, harness session stores, caches (§1.3). |
| **Settings**: description, default harness and model, sub-agent list, idle timeout, concurrent job limit, instruction files | As they are | |
| **Environment file** (`space.env.toml`: packages, setup script, variables) | Copied, then applied by the new space as at any start | In a local space packages and the setup script are not run (it has no image); the report lists them as not applied. |
| **Members and roles** | As they are | A local space takes organization admins only (identity.md §2): other members are not added, and the plan names them before anything starts. |
| **Space secrets and environment variables**, the space's and each person's own in the space | Re-encrypted for the new space (secrets.md §4) | Values never leave ciphertext. Organization secrets made available to the old space are made available to the new one too (`workspace_secrets.space_ids`), listed in the plan, and can be unticked. |
| **Harness installs** | **Installed again** in the new space, at the same versions, from `harness_installs` | Binaries are never copied: the new space may be another platform (a VM's Linux build doesn't run on a Mac host). A harness the new runtime can't install is listed as not installed. |
| **Apps** | Their folders come with `/space`; each app is installed again with the same manifest, grants and enabled state | Each app's own database and `app_person_storage` are copied. |
| **Program state** (`program_state`, behind `state.get` and `state.set`) | Copied | It is data the space's apps and programs keep, not history. |
| **Extensions** | Installed again from the source each was installed from, at the same version | One whose source can't be reached (air gap, removed from the catalogue) is listed as not installed. |
| **Automations** | Their files come with `/space`; each is copied **turned off**, unless the admin chose to hand over (§5) | So a schedule or a webhook never runs in both spaces. |
| **Integrations** | Copied with their settings and secrets, **turned off**, unless the admin chose to hand over (§5) | A webhook integration gets a new address; space links (integrations.md §4) need linking again, since their key names the old space. The report names each one that needs something done outside TurnPanel. |
| **Network policy, resources, GPU, shared folders** | Copied where the new runtime has them | A container has no GPU; a local space has no network policy, resources or shared folders (space-runtime.md §8). Each one dropped is listed. A shared folder is attached to the new space only after the share check of space-runtime.md §5 passes there. |
| **Browser and web search settings** (not its data, §1.2) | As they are | |

### 1.2 Not migrated

| What | Why |
|---|---|
| **Jobs**: their events, transcripts, blobs, approvals, questions, pins, search | Space migration leaves job history in the old space. Individual settled jobs can be moved separately with jobs.move (jobs.md §10), which restarts their harness from the transcript and optionally copies workspace folders. |
| **Harness sessions** (Codex's `~/.codex/sessions`, Claude Code's `~/.claude/projects`, pi's and others' session folders) | They are the jobs' other half; nothing could resume them. |
| **Automation runs** | History, as jobs are. |
| **Harness sign-ins** | They belong to the person, are kept by TurnPanel and already reach every space (harnesses.md §6); the files in homes are left out so a stale copy can't shadow the kept one. |
| **The agent browser's data** (cookies, site sign-ins, the profile) | Sign-ins to outside sites are the person's to make again; copying them would carry sessions into a space that may have other members or no sandbox. |
| **The system package layer and harness binaries** | Rebuilt by the new space from its environment file and its installs. |
| **Audit history** | It stays where it was written. The migration itself is recorded in both spaces (§6). |
| **Notifications and per-person UI state** (job pins, the open job, drafts) | Tied to the old space's jobs. |
| **The space's identity** (its id, its address, API keys scoped to it, MCP links other spaces made to it) | The new space is another space. Keys and links that reach the old space keep reaching it; the report lists them so the admin can make new ones. |

### 1.3 Left out of copied folders

- **Always, from homes:** every path in the harness catalogue's `credentialPaths` (Codex's `.codex/auth.json`, Cursor's, Grok's and the others), `.turnpanel-login/`, the harness session stores of §1.2, `.cache/`.
- **Always, anywhere:** sockets, device files and named pipes.
- **By default, from `/work` and homes ("Leave out folders that can be rebuilt", one switch, on):** `node_modules/`, Python virtual environments (a folder with `pyvenv.cfg`), Rust's `target/` next to a `Cargo.toml`, `.next/`, `.turbo/`, `__pycache__/`. These are often large, and between platforms they are wrong, not just stale (native modules, interpreters with absolute paths). The plan shows how much the switch saves. The report says to rebuild them.

## 2. Who, from where, to where

- **Who:** organization admins only (`workspace_admin`). A migration creates a space, which only they can do, and it reads every member's home.
- **From:** any space they can reach: a regular space (VM or container), a local space, or Computer.
- **To:** always a new space, made by the migration itself, with the same choices as the New space dialog (screens.md §1): name, icon, where it runs (VM, container, or this computer), node and resources. Migrating into an existing space is not supported (no merging: names, settings and members would clash). Computer is never a target.
- **Platforms:** everywhere a space of the target kind can be made. A local target needs the same confirmation as creating one (`hostRisksAccepted`), and the dialog adds: "Files from the old space, scripts and git hooks included, will run on this computer with no sandbox."

## 3. The plan

`space.migrate.plan { spaceId, target: { name, icon, runtime, nodeId?, resources?, hostRisksAccepted? }, options: { work, homes: [personId], leaveOutRebuildable, organizationSecrets: [secretId], handOver, stopRunningJobs, archiveSource } }` changes nothing and answers (`homes` and `organizationSecrets` left out mean all of them; `stopRunningJobs`, off by default, is the admin's confirmation of §4's "stopped after the admin confirms": without it `space.migrate` refuses with `conflict`, naming the running jobs in `details.runningJobs`):

- each row of §1.1 with what it holds (counts, sizes), and each row that does not apply to this target with why (a container has no GPU; a local space keeps admins only);
- each row of §1.2 that has something in it, with its count (for example "312 jobs stay in Alpha");
- the bytes to copy, the bytes the rebuildable switch leaves out, and whether the target's disk fits them (a VM's data disk size; for a container, the node's free space, since its disk isn't enforced; for a local space, the host's free space). A plan that doesn't fit is refused by `space.migrate` with `conflict`;
- the people who won't be members of the target, the harnesses and extensions that won't install, the integrations that will need work outside TurnPanel.

The plan is what the admin confirms, and `space.migrate` takes the same input and checks again (the space may have changed in between).

## 4. Copying files

- **From a VM or container space:** if stopped, ask the person to start it before migrating its files. Copy through its guest agent, with two new methods: `fs.pack { root, exclude }`, which streams a tar of a folder in 512 KiB pieces (the `fs.read` limit, guest-agent.md §2), and `fs.unpack { root }`, its reverse in the target. Packing runs as root in the guest so every member's files are read. A container's data folder is owned by subordinate uids the server can't read (space-runtime.md §9.3), so it is packed through its agent too, never read from the host.
- **From a local space or Computer:** the server reads the folders on the host itself.
- **Ownership** travels as people, not numbers: the tar names each file's owner by the TurnPanel person behind the Linux user (`linux_users`), or as the space. In a VM or container target, a file a member owned belongs to that member's user there (made first, guest-agent.md §4); files under `/work` and `/space` get the shared group and modes from the agent as at any boot (guest-agent.md §4); anything else belongs to root. On the host every file belongs to the service account, as everything there does.
- **Paths:** `/work`, `/space` and homes stay at those paths between VMs and containers. To or from a local space they are host folders (space-runtime.md §8). Where the path to `/work` changes, every git repository found under `/work` and homes with linked worktrees gets `git worktree repair`, which rewrites the absolute `gitdir` paths worktrees keep. Symbolic links are copied as they are; ones that point into the old space's absolute folders are listed in the report.
- **Between nodes:** the move transfer (cluster.md §6): 4 MiB chunks over the node link, resumable, every file's SHA-256 checked before it is unpacked. Not built yet: today the new space is made on the old one's node, and `space.migrate.plan` refuses another node with `conflict` (migrate, then move the new space).
- **Automation files** are left out of the packed `/space` and written by the server, each with `enabled = false`, so a schedule never fires in the new space before it is turned off. **Extensions** are installed in the new space before `/space` lands, so what the old space changed in their resources comes with its files and overwrites the fresh copies.
- **Harness installs** go through `harnesses.install`, which installs the version this server's catalogue pins; where that differs from the old space's, the report says so.
- **Consistency:** the source is **paused** while its files are packed, as for a move (new jobs wait; running ones finish, or are stopped after the admin confirms). It resumes when packing ends, before the target starts. What changes in the old space after that doesn't reach the new one.

**Slow copies.** Show streamed archive bytes by folder and the final unpack work in the progress step. Archive sizes include headers and padding. For two sandboxes paths are unchanged, so relay the pieces without scanning for worktree repairs. Timeouts apply to individual transfer requests (guest-agent.md §2). A stalled copy fails and resumes the source. Retry after a failed or interrupted copy first stops the target, removes its unpublished storage and prepares empty storage under the same space id. This also fences writers on older guests and excludes files removed from the source since the last attempt. Retry starts from a new paused snapshot. A failed cleanup leaves the record for recovery and cannot publish the copy.

## 5. Handing over

`handOver: true` (off by default) makes the new space take over the old one's running parts at the end: the old space's automations and integrations are turned off, and the new space's are turned on where they were on in the old. Without it both spaces end with the old one's on and the new one's off, and the admin turns them on when ready. Nothing else in the old space changes either way. A handover error reverses the toggles in reverse order before reporting failure. Once final handover begins it cannot be cancelled.

### 5.1 Switching to a container

Before either switch, explain that Codex in a container requires Always allow because the nested sandbox is unavailable (harnesses.md). Never change job permissions during conversion.

When the source cannot host containers, offer a move to an online container node through `spaces.move` with `convertToContainer` (cluster.md §6). This preserves the space ID, jobs, histories and disk contents. Explain the destination and downtime, keep the stopped VM disk for recovery, and show the move phase, elapsed time, copy progress in bytes when available, and any failure. Closing the dialog leaves the move running. Require explicit acknowledgement before leaving host folders behind. Never force running jobs to stop on the first attempt. A move back to a VM is not supported. Migrate to a new space remains a separate, same-node operation.

#### Same-node switch

A VM space on a node that can run containers (space-runtime.md §9.5) can be **switched to a container** from its Runtime settings (decided 2026-11-19, ticket #198). A switch is a migration with fixed choices, not a conversion: the space's sandbox still never changes (space-runtime.md §9.1), so the container is a new space that takes the old one's place.

- **The choices:** the target is a container on the space's own node, with the same name and icon and the old space's resources (`target.runtime: "container"`, `nodeId` its home node), and the options bring everything: `work`, every member's home, every organization secret, `leaveOutRebuildable: false` (the container runs the same Linux on the same machine, so `node_modules` and virtual environments still work there), `handOver: true` and `archiveSource: true`.
- **`archiveSource`** (off by default) archives the old space (`spaces.archive`) once everything else is done, at the end of `starting`. A migration that fails or is cancelled never gets there, so the VM space keeps running as it was, with its automations and integrations on. An archive that itself fails doesn't fail the migration: the new space is ready, and the report gets a `not_applied` warning saying the old space is still there to archive by hand. Computer can't be archived, so `archiveSource` for it is refused with `conflict`.
- **Rolling back:** a failed switch leaves the half-made container with the error, Retry and Delete (§6); Delete (`space.migrations.cancel`) removes it, and the VM space is as it was before the switch started.
- **Where neither the local node nor any connected destination can run containers** (macOS, Windows, a Linux server missing a prerequisite, a Docker deployment) the row is shown off, with the reason and its fix from `machine.get` `containers` (or "Containers can't run on <node>" from the node list), so the option is never a surprise.
- **Back to a VM:** there is no "Switch to a VM" row. Migrate (§7) already makes a VM space from a container, and the admin archives the container when the VM is right.

## 6. Running and the record

- **State:** a `space_migrations` row in the cluster directory (data-schemas.md §2): `planning`, `creating`, `pausing`, `copying`, `installing` (harnesses, apps, extensions), `starting`, `done`, `failed`, `cancelled`. It survives a restart on either node and carries on from its state, as a move does.
- **The new space** exists from `creating` on, shown in the rail with a "Migrating" chip and its progress to the admin who started it; nobody else is added until `done`. The same-name entry is staging. The directory binds it in the creation transaction, before boot. A second start cannot race planning or create another target for an unresolved failed switch. The starter sees only metadata and migration controls until success. The broker denies ordinary access, including for other admins, members, services and space identities. Only the migration's install calls can prepare the target. If the starter loses admin, another admin can see the entry to delete it. A failed boot or copy keeps the target id for Retry or Delete. Cancel removes only staging, and a failed deletion must be finished before starting again. The old space resumes in every case.
- **The report:** the plan's rows with what actually happened, kept in the new space's settings (`space_settings.migrated_from`: the old space's id and name, when, by whom, the report). Its General settings show "Migrated from Alpha on 1 Nov 2026" with the report behind it. The old space's General settings show "Migrated to Beta" while it exists.
- **Audit:** `space.migration_started`, `space.migration_finished` and `space.migration_failed`, recorded in both spaces, with the plan's options, `archiveSource` included (never file names or secret values).

## 7. Screens

**Migrate to a new space** is in Space settings, section Migrate (Machine group, arrows icon; every space has it, Computer and local spaces included), for organization admins. It is a dialog in three steps:

1. **The new space:** name, icon, runtime and resources. The copy stays on the source node. Link to Runtime for a move to a Linux container node.
2. **What to bring:** shared work (on), each member's home (on, one switch each with its size), "Leave out folders that can be rebuilt" (on, with what it saves), the organization secrets to make available (ticked), "Hand over automations and integrations when done" (off).
3. **Review:** the plan as two lists, "Comes along" and "Stays behind", each row in plain words with counts and sizes, then the warnings (members who won't be in a local space, what won't install, integrations that need work outside TurnPanel, a target too small). Migrate is off while the plan doesn't fit; for a local target the no-sandbox warning and its checkbox come first, as in the New space dialog.

The dialog says before Migrate: "Alpha pauses while its files are copied. Its jobs, their history and browser sign-ins stay in Alpha. Alpha isn't changed or archived."

## 8. Tools

| Tool | Access | Exposure |
|---|---|---|
| `space.migrate.plan` (§3) | workspace_admin | S |
| `space.migrate` (same input; answers the migration id and the new space's id) | workspace_admin | S |
| `space.migrations.get`, `space.migrations.cancel`, `space.migrations.retry` | workspace_admin | S |

## 9. Tests

Behavioural, through the registry with the fake runtime and fake guest agent:

- each row of §1.1 arrives in the new space and each row of §1.2 does not, for VM to container, VM to local and local to VM;
- sign-in files, login homes, session stores and caches never appear in the target, whatever the options;
- automations and integrations arrive turned off, and with `handOver` the old space's are off and the new space's on;
- a switch (§5.1) archives the VM space only once the container is done: one that fails leaves it running and unarchived, and Delete removes the half-made container;
- a local target without `hostRisksAccepted` is refused, and drops non-admin members as the plan said;
- a plan that doesn't fit is refused by `space.migrate`;
- ownership: a member's file in the old space is that member's in the target;
- a migration interrupted at each state carries on after a restart, and a failure leaves the old space running and unchanged;
- `fs.pack` and `fs.unpack` in the guest agent's Go tests, including owners, modes, links and the exclusions.
