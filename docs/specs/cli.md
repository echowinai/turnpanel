# The `turnpanel` CLI

One command-line program for people at a terminal, programs in a space, and admins on a server. Its tool commands are **generated from the registry** (api.md §5), so the CLI and MCP can't drift; a few hand-written commands cover the host and the account.

## 1. Where it runs and how it signs in

| Where | Credential | Set by |
|---|---|---|
| **Inside a space VM** (in a job, a `bin` program, an automation run) | The job or run token in `TURNPANEL_TOKEN`, with `TURNPANEL_URL=http://turnpanel.internal` | The guest agent, for every process a job or run starts |
| **A person's own machine** | A person API key (`tp_key_…`) from `turnpanel login` (device flow: the CLI shows a code, the person approves it in the browser and picks spaces and scope), stored in the OS keychain, or `~/.config/turnpanel/credentials` mode 0600 where there's none | The person |
| **On a node's host, as the service account** | Local admin socket, no API token: only for the host commands (§3) | The OS user that owns the service |

`TURNPANEL_URL` and `TURNPANEL_TOKEN` always win over stored credentials. `--space <id|name>` picks a space where a key covers several; inside a VM the space is implied.

## 2. Tool commands (generated)

```
turnpanel tools [--search <text>]           list tools this credential may call, the space's own included
turnpanel describe <tool>                   input and output schema, description
turnpanel call <tool> [--json '{…}' | -]    call any tool; input from the flag or stdin
turnpanel <namespace> <verb> [flags]        the same, with flags made from the schema
                                            e.g. turnpanel memory search --query "release"
```

Generated groups follow the registry: `jobs`, `memory`, `skills`, `files`, `automations`, `services` (such as `turnpanel services logs --id site`, services.md), `apps`, `secrets`, `models`, `activity`, `audit`, `web`, `browser`, `notify`, `extensions`, `keys`, `people` (such as `turnpanel people my-profile`, your own name and photo).

**The space's own tools** (decided 2026-10-31): a space's integrations (`int.<connection>.<tool>`, integrations.md §4) and its apps' tools (`apps.<appId>.<name>`, apps.md §5) are registry tools like any other, so `tools`, `describe`, `call` and the generated commands reach them. The CLI asks the server for them (`GET /api/v1/spaces/<space>/tools`, or `GET /api/v1/tools`, which lists the space a job's or run's token implies), since its own copy of the registry doesn't have them: inside a space, the space it runs in; elsewhere, the one `--space` names. A listing shows only what the credential may call, so another member's personal connection or a space the credential doesn't cover lists nothing. A program in a language that can't run the CLI does the same over HTTP: `POST $TURNPANEL_URL/api/v1/tools/<tool>` with the input as JSON and `Authorization: Bearer $TURNPANEL_TOKEN`. Agents are told both (`agent/guidance.ts`), so the scripts they write use an integration through TurnPanel rather than asking for its credentials.

Shortcuts kept from the proposal (9.18): `turnpanel ask "<prompt>"` (`agent.ask`), `turnpanel notify "<title>"` (`notify.send` with the words as its title, of the kind `note` unless `--id` names another; `--priority`, `--body`, `--to` and `--roles` as the tool takes them), `turnpanel jobs` (list), `turnpanel state get|set <key> [value]` (a `shared:` storage namespace named after the program: implied for a program an automation runs, otherwise `--namespace shared:<program>`).

`turnpanel forward <space> <port> [--local-port <port>] [--allow-lan]` (vm-networking.md §5a) forwards a port from a space to this computer until Ctrl+C: it records the forward for this run (`ports.forward`, with a device id of its own), listens on `127.0.0.1` (every interface only with `--allow-lan`) on the space's port or the next free one, carries each connection through the port's tunnel, and stops the forward when it ends. For any TCP service, where a browser can only open the HTTP preview.

`turnpanel actions run <id> ['{"param": "value"}']` (`actions.run`, actions.md §4) does an action in the signed-in person's open TurnPanel window, such as `turnpanel actions run files.open '{"file": "/work/report.pdf"}'`; `--id` and `--params` work too. With no window open it prints the link instead. `turnpanel actions list [--search <words>]` is the generated command.

## 3. Host commands (hand-written)

Run on a node's machine by the service account, or with `sudo -u`. They talk to the running server over its **admin socket**: a Unix socket at `<data>/node/admin.sock` (a named pipe on Windows), mode 0600 in a 0700 folder and owned by the service account, serving these commands and nothing else. Reaching the socket is not enough: every request carries the admin key from `<data>/node/admin.key` (0600), and the server checks on every request that the socket is still 0600 and owned by the account it runs as, so a loosened mode refuses commands instead of opening them. The request is `POST /admin/run` with `{command, args}`; the answer is lines of JSON (`out`, `err`, `exit`), so a long command such as `cluster join` or `logs --follow` prints as it goes. The contract is `packages/api/src/admin.ts`.

| Command | Does |
|---|---|
| `turnpanel status [--json]` | Version, listeners, front door, spaces and their VMs, cluster membership, account connection. With `--json` (decided 2026-11-11, for programs such as TurnPanel Cloud's fleet agent): `{ version, healthy, overall, node, publicUrl, account: { connected }, tunnel: { state, address?, lastError? } }`, `healthy` while no Health check is critical, `tunnel` from the tunnel manager (reaching.md §4) in the add-on's states (addon.md §7): `off` (turned off, or this node isn't the front door), `connecting` (starting, or on and waiting for the add-on), `connected`, `error`; `address` when on, `lastError` when not connected, from the admin socket, so it works with no direct listener (reaching.md §1); off the node's machine it falls back to the health route's `{ url, status, version, healthy }`. On the node's machine it also has `backups: { targets: [{ id, kind, lastRun: { at, state, snapshotId? } \| null, lastOkAt }] }`, this node's last run per backup target (backups.md §5) |
| `turnpanel doctor [--json]` | Runs the Health checks (health.md) and prints them. With `--json`: `{ overall, checkedAt, checks: [{ id, status, scope, spaceId, title, detail }] }`, exit 0 whenever the checks ran (the checks say how things are) |
| `turnpanel setup` | Creates the organization owner from the node's shell: asks for name, email and password (the password without echo, or as the first line of standard input with `--name` and `--email`; never on the command line), then prints a one-time sign-in link that opens the rest of onboarding (identity.md §6); `--organization <name>` names the organization too, and `--computer <name>` this node's computer (its super space, "Computer" until named; added 2026-11-12). `turnpanel setup --owner-turnpanel <userId> --email <email> --name <name> [--organization <name>] [--computer <name>]` makes an owner who signs in with that TurnPanel account and has no password, asks nothing, and exits 3 with "already has an owner" when there is one (identity.md §6) |
| `turnpanel setup-link` | Prints a fresh one-time setup link while no owner exists (none where `sign_in_methods` is only `turnpanel`: the owner is made with `turnpanel setup` there, identity.md §3) |
| `turnpanel signin-link <email>` | A one-time link that signs that person in from any computer, for an hour (identity.md §6) |
| `turnpanel users list`, `turnpanel users reset <email>` | Recovery: a password reset link for a person, printed, for when email isn't set up (identity.md). Refused where `sign_in_methods` has no `password`; `signin-link` is the way in there |
| `turnpanel sessions revoke --turnpanel-user <userId>` | Ends every session of the person linked to that TurnPanel account (identity.md §6); exit 0, saying so, when nobody here is linked to it. A TurnPanel Cloud computer's fleet agent runs it when the account is banned or signs out everywhere |
| `turnpanel identities unlink --turnpanel-user <userId>` | Removes that TurnPanel account's link, keeping the person; exit 0 when there is none. Run by the fleet agent for a deleted account |
| `turnpanel secrets rotate-key` | Re-encrypts secrets under a new node key (secrets.md §4). The new key is staged next to the old one, every space's secrets, automation webhook secrets and this node's wrapped copy of the organization key are re-encrypted, and only then does the new key replace the old; a rotation cut short finishes at the next start. Sign-in cookies and job tokens are derived from the key, so people sign in again after the next restart. Needs a key file or the OS keychain, not a systemd credential |
| `turnpanel cluster join <invite>`, `turnpanel cluster approve <node>`, `turnpanel cluster leave` | cluster.md |
| `turnpanel audit verify`, `turnpanel audit export --from … --to … --format jsonl\|ocsf\|csv` | audit.md §8 |
| `turnpanel backup create [--space <id>] [--out <file>] [--passphrase <words>]`, `turnpanel backup restore <file>` | Encrypted backups of `/data` or one space (cluster.md §6). Restoring a space works on the running node; a backup of the whole data folder is restored before the server starts, into an empty folder, with `turnpanel-server restore <file>`. `turnpanel backup restore --target <file.json> --snapshot <id\|latest> [--organization <id>]` restores everything from a backup target's repository into an empty data folder before the server starts (backups.md §7.4); it runs `turnpanel-server restore --target` |
| `turnpanel backup paths --json` | What a restore point holds, as host paths (backups.md §4): `{ include, exclude, databases, spaces }` |
| `turnpanel move start\|confirm\|status\|switch\|cancel\|undo\|finish\|cleanup\|address-done\|export\|receive` | Moving the organization to another machine (migration.md §10) |
| `turnpanel backups run --target <id> [--wait] [--json]` | Back up now (backups.md §5) over the admin socket, with no API token; `--json` prints `{ runId, state, snapshotId?, error? }`, and with `--wait` it exits 1 when the run failed. Off the node's machine it calls `backups.run` |
| `turnpanel logs [--space <id>] [--follow]` | Local logs (health.md §3) |
| `turnpanel report` | Builds a "Report a problem" bundle (health.md §4) |
| `turnpanel account connect`, `turnpanel account disconnect` | The TurnPanel account connection (config-and-air-gap.md §4), over the admin socket: connect prints the sign-in link and code, waits for approval and records the connection as the owner's (shell access stands in for them); disconnect turns every account feature off. Both are audited (`account_connection.changed`) |
| `turnpanel service install\|uninstall\|start\|stop` | The Linux server's background service (distribution.md §3). The desktop app has none, so on macOS and Windows it says so and does nothing. Not through the admin socket, so it works while the server is down: it drives the machine's service manager itself. Linux: `systemctl` on `turnpanel.service` (and `turnpanel-web.service` when installed), or `systemctl --user` for a user install, as root for the system one; uninstall removes the units and keeps the program and data. Without root it runs nothing and says to use `sudo` (`apps/cli/src/service.ts`) |

## 4. Harness commands

`turnpanel connect <harness>` and `turnpanel disconnect <harness>` register or remove TurnPanel's MCP server in a harness's own config using its recipe (harnesses.md). `turnpanel login` first if there's no credential.

## 5. Output

- **Human output** by default on a terminal: tables and short lines, no colour when `NO_COLOR` is set or output isn't a TTY.
- **`--json`** prints the tool's output object exactly; **`--jsonl`** for streams (`jobs follow`, `logs --follow`). Programs should always use one of these.
- **Exit codes:** 0 success, 1 tool error (the error object on stderr, as JSON with `--json`), 2 usage error, 3 not signed in or forbidden, 4 unavailable (space offline, air-gapped), 5 rate limited.
- Errors are the API's error object (api.md §8): `code` for programs, `message` for people.

## 6. Distribution

A single static binary per platform (built from the same TypeScript with Node's single executable applications, or Bun if the spike prefers it), shipped in every artifact, and available on its own for people's machines (Homebrew, a tarball, `npm i -g @turnpanel/cli`). In every space it is on `PATH` from the base image as `apps/cli` bundled into one JavaScript file (`pnpm -C apps/cli bundle`, `/usr/lib/turnpanel/turnpanel.mjs`), run with the image's Node, so it needs no binary per CPU; its version is in the image's manifest. The Linux tarball runs `apps/cli/dist` with its own Node. It talks only to the API, so any CLI version that knows the registry version range works with any server in it.

## 7. Audit

The CLI is a client: what it does is audited by the broker as the credential's principal, with `via: "cli"` and the CLI version in the actor (audit.md §2).

### Upload a local file (ticket #178)

`turnpanel files upload <local-file> <destination> [--space <id|name>] [--upload-id <id>]` reads the local file in bounded chunks through the same `files.write` upload contract as the UI and SDK. Progress goes to stderr; the completed path goes to stdout. Ctrl+C cancels and removes staging. Network drops retry automatically; reuse an upload ID with the same source and destination to resume within the server's session lifetime. The default per-file limit is 1 GB.
