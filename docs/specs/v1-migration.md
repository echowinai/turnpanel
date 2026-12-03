# Migrating from v1

On first start, TurnPanel v2 finds a v1 install on the same machine and brings everything over, automatically and completely. This importer is the only v2 code that knows v1's formats; it is deleted when v1 support ends. Fixtures for every format below are fictional and live in `apps/server/src/import-v1/fixtures/`, with the importer in `apps/server/src/import-v1/`.

## 1. Finding v1

v1 keeps state in two places:
- **The agents tree:** `~/.turnpanel/agents/` (and `~/.turnpanel/profiles/<id>/agents/` for extra profiles). Each space is a folder with `agent.json`, instruction files, `conversations/`, `memory/`, `skills/`, `scripts/`, `apps/`, `files/`, `.state/`, `.system/`; child spaces sit under `agents/`.
- **Electron's application data folder** (on macOS `~/Library/Application Support/TurnPanel`; `%APPDATA%\TurnPanel` on Windows; `~/.config/TurnPanel` on Linux): `settings.json`, `users.json`, `secrets/`, `mcp-servers.json`, `schedules.json`, `skills.json`, `skill-revisions.json`, `models/`, `notifications.json`, `web-push-*.json`, `chat-attachments/`, `extensions/`, `state/` and others.

The importer runs when either exists and the v2 organization has no `migrated_from_v1` record. Headless v1 installs (the Linux service) are found at their configured data paths.

- **Older names and layouts** (decided 2026-10-31, after a Mac whose v1 data wasn't found). v1 was called ALEX until 2026-07-29 and moved its application data from `ALEX` to `TurnPanel` the first time a renamed version ran, so the `ALEX` folder is looked in too. Any one of `settings.json`, `users.json`, `schedules.json`, `mcp-servers.json`, `skills.json`, `notifications.json`, `api-keys.json`, `models/`, `secrets/` or `chat-attachments/` marks a folder as v1's. v1 before 2026-09-02 had no agents tree; its application data alone is still imported.
- **Where it looked:** `import.detect` lists every place it checked and what was there (`checked`), so a person told "nothing was found" can see why.
- **Folders by hand:** `import.detect` and `import.start` take v1's application data and agents tree as absolute paths (`appData`, `agentsRoot`) for an install kept elsewhere. Each must exist and look like v1's (the application data has one of the files above; the agents tree has `agent.json` or `agents/`). A start records them in the journal, so an interrupted import resumes from the same folders.

## 2. The procedure

1. **Survey:** read both locations without changing anything; write `<data>/migration/manifest.json` listing every file to import with its size and SHA-256. A file over 256 MiB (model weights) is hashed by its size and its first and last MiB, marked `partial`, so surveying doesn't read tens of gigabytes twice.
2. **Plan:** show the person a summary screen (screens.md §8): what will come over, how much disk it needs, what won't (§4), and where each v1 space will run.
3. **Import** in the order of §3, each step writing to a journal (`<data>/migration/journal.json`) so an interrupted import resumes at the step it stopped, and re-running a finished step is a no-op.
4. **Verify:** counts and hashes of imported items against the manifest.
5. **Report:** a page listing everything imported, anything skipped with the reason, and what each person needs to do (sign in to harnesses per space, set a password, review scripts moved into `bin`).
6. **Keep v1's data untouched** for 30 days after a verified import, then offer to delete it. Nothing is deleted without the person confirming.

## 3. What each piece becomes

### People and access

| v1 | v2 |
|---|---|
| The machine's owner (the TurnPanel account the app was signed in to, or the local owner) | The organization **owner**, with that email. Asked to set a password or passkey on first visit |
| `users.json` rows | People who had signed in become people with the same email and a `turnpanel-v1` identity recording the old account id (never used to sign in, identity.md §2), their roles, and their space grants as `space_members` (a grant covers the space and its sub-spaces). People who had only been invited become invitations that carry the same grants |
| Web sessions (`web-sessions.json`), emoji pairing | **Not carried over.** Each person receives a set-password link (emailed if SMTP is set up, otherwise shown to the owner to share) |
| The machine-wide web password | Not carried: v1 kept only a hash in a scheme Better Auth can't read, so the owner sets a new password or passkey (the report says so) |

### Spaces

| v1 | v2 |
|---|---|
| The root space (the owner's default assistant) | The node's **Super Space**, since it ran on the host and the owner may rely on that. The report says so and offers to turn it into a regular space instead |
| Every other space, and each extra profile's spaces | A **regular space** (a VM), keeping its name, icon, order, people and parent-child order as rail order |
| A space's instruction files, `memory/`, `skills/` | Copied into the space folder (`/space`) as they are |
| A space's `files/` (its default working folder) | Copied into `/work` when the server can write to the space's work folder; otherwise staged in `/space/import/files`, because `/work` is on a disk image the host can't write into, and the report says how to move them |
| Folders on the host that v1 jobs worked in | Listed in the report; an admin can share them into the space with one click (granted host folders) |
| `scripts/` and script state (`state/`) | Each script bundle copied unchanged into `/space/bin/<name>.d/` beside a small wrapper program `/space/bin/<name>`, because `bin` lists programs, which are files. The wrapper's first comment says "review: written for v1's Python SDK". Its state goes into the `turnpanel` state tool as `shared:<name>`; `shared:` namespaces keep their names |
| `apps/` and the app registry | Each web-runtime app's project files are copied into the space's `apps/<id>/` with a v2 `manifest.json` that asks for storage only, and its stored data goes into the app's key/value table. It is not installed: v2 builds, lints and asks for approval at install, so the report lists each app for review with the grants v1 had. View-tree apps are listed as needing conversion |
| `agent.json` settings | Space defaults where a v2 equivalent exists (default model); others (MARS sensitivity, hybrid, autonomy presets) are dropped and listed |

**On a node that can't run VMs** (Windows, Intel Macs, Linux without KVM), regular spaces are imported **parked**: their data is stored and visible, but they can't run until an admin moves them to a node that can (the report explains this). The root space still becomes the Super Space.

### Jobs

| v1 | v2 |
|---|---|
| Conversations with TurnPanel's own agent (`conversations/*.json`) | **Idle jobs** with harness `pi`, their messages converted to job events (`message.user`, `message.assistant`, `tool.*`), each event stamped with its message's time. Reasoning v1 kept inline in a reply (`<think>`) becomes `thinking` events, placed among the reply's tool calls by the offsets v1 stamped on them, and the reply keeps only the rest. v1's `file` tool calls take their category from the action (a read is `read`). The job keeps v1's model id as v1 stored it, and no permission mode. A notice at the end says where it came from. Sending a message continues the job from its last messages: pi gets them as a session of its own, the model id becomes the same model here or the space's default, and with neither the person is asked to choose one (jobs.md section 3). Helper chats keep their parent job |
| Coding-tool jobs (Claude Code, Codex and others) | Idle jobs for that tool with their transcripts; the harness sessions themselves aren't portable into the VM, so the report lists each tool to install and sign in to per space |
| `chat-attachments/` | The files a message carried are copied into the job's `/space/.jobs/<jobId>/attachments/` |
| Archived state and titles | Kept. Pinned state is not: v2 jobs have no pin, and the report says so |

### Secrets, models and integrations

| v1 | v2 |
|---|---|
| Provider keys and other secrets (the encrypted fields of `settings.json`, opened with v1's key: the macOS keychain item, a systemd credential, or the `secret-key` file) | **Organization secrets** made available to every imported space, re-encrypted with v2's keys, and each key's provider registered in the model manager. Keys for known model providers get **proxy** delivery. A value v1 encrypted with the operating system's own store (Windows, and Linux desktops) can't be opened outside v1's app, so the report lists it to enter again |
| MCP servers (`mcp-servers.json`) | A connection in every imported space (target `custom`), with bearer tokens and encrypted environment values as space secrets. OAuth tokens are not moved: they are tied to v1's address, so the connection asks to be authorized once |
| Downloaded models (`models/`) | **Embedding GGUFs registered in place** on this node without copying. Retired chat weights remain untouched in v1 and are reported as skipped. Keep original embedding files available or configure a permanent `memory_embedding_file` before removing v1 |
| Engines (`engines/`, `llama-bin/`) | Not imported; v2 ships its own engines |
| Retired local voice model folders | Left untouched in v1; reported as skipped |
| Schedules (`schedules.json`) | **Automation files** in their spaces (automations.md §9): agent instructions become job automations on pi with the schedule's model when it is a model that was imported; script runs become program automations on the copied `bin` program. Daily and weekly clock rules become cron in the same time zone, intervals become `every`, and webhooks get a new secret. A one-time run or a trigger v2 doesn't have (startup, state change, run settled, app event) is written switched off with no trigger and listed. They run as the member who created them (the owner when none), with consent recorded from the import |
| Skills metadata (`skills.json`, `skill-revisions.json`) | Each skill's revision history into `skill_revisions`, ending at the skill as it is now |
| Extensions | Listed in the report for reinstalling from the marketplace |
| Notification preferences | Carried over to the owner, who held the machine's choices, mapped onto v2's notification types |
| Web Push subscriptions | Not carried: they are tied to v1's push keys, so people are asked to allow notifications again |
| A paid tunnel's endpoint and licence | The licence is kept as an organization secret and the address is listed in the report. The account connection is made with a device link, after which the tunnel add-on connects with the same address |
| Telemetry choice | Telemetry starts **off**, and the person is asked once, because v2 sends a different set of events |
| The appearance and personal settings | Not carried: v2 keeps these in each browser, so there is nothing on the server to carry over |

## 4. What doesn't come over

Listed in the report, each with the reason:
- MARS models and settings, hybrid routing, and the command guard (removed).
- The API gateway's keys and settings, and the ROI calculator (removed).
- The agent browser's cookies and signed-in sites: v1's Chromium profile is tied to v1's app and can't be moved into a VM; agents sign in again.
- Web sessions (people sign in again, §3).
- Usage history and tool-usage statistics.
- The managed Python runtime and its packages.
- Developer settings, profiles' separate settings, and the beta agreement acceptance.

## 5. Tests

- A fixture for every v1 format above, at each shape v1 actually shipped (checked with `git tag --contains` in the v1 repository before writing a converter).
- End-to-end: a fictional v1 install with two people, three spaces (one with child spaces), conversations of both kinds, a script with state, a web app with storage, a schedule, a provider key, an MCP server and a downloaded model, imported and verified.
- Interruption at every step, then resume, gives the same result as an uninterrupted import.
