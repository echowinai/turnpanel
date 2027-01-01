# Services

**Desktop transition.** Preparing the optional desktop includes TurnPanel’s input and observation helpers. A viewer attaches a virtual pointer to the headless seat for its lifetime so Wayland clients accept mouse events. Sway draws a right-aligned close mark on normal window decorations. Leave client-decorated windows to their own controls. For tiled apps that supply header bars, select a pixel border by Wayland app ID. Use the optional desktop’s wl-clipboard tools only on an explicit clipboard gesture. Transfer newly copied text only, without logging clipboard contents or retaining a history. The viewer resolves the decoration against the current window tree on press and release, requesting close by container ID only when both match. Use a pointer-compatible launcher on headless seats. Keep menu clicks from closing windows beneath the menu. Both the Chromium menu entry and Browser shortcut use the member desktop browser command. Share one on-demand Wayland H.264 encoder per member desktop instance. Reuse the live relay and quality ladder from browser.md §3 with a periodic keyframe. JPEG remains available for missing packages, old clients and decoder failures. Both streams omit the remote cursor so the local pointer responds immediately. Forward wheel distance in desktop pixels through the existing virtual pointer while in control. A person takes exclusive control before sending input, preempting job control. Release, disconnect and session changes drop the lock. Desktop preparation may explicitly import the old space profile once into the requesting manager's empty Chromium destination. Keep the source for recovery.


A service is a long-lived process a space keeps running: a web server, a worker, a small database, a bot. An agent makes one with `services.create` (or `turnpanel call services.create` from a program); TurnPanel starts it, restarts it when it crashes, starts it again when the space starts, and stops its whole process tree when asked. People see and control services under **Automations, Services** (§8). Ticket #205.

Services are not a job's processes. A job that starts a server and ends leaves nothing behind (its processes end with it, ticket #204); a service is how something is meant to outlive the job that set it up.

## 1. What a service is

| Part | Where |
|---|---|
| **The definition** (command, environment, policies) | The space's database, `services.definition` (JSON in the shape of `serviceTools.serviceDefinition`, data-schemas.md §3) |
| **Its state** (wanted or not, status, PID, restarts, last exit) | The same row |
| **Its logs** | Host files under `<data>/spaces/<spaceId>/services/<id>.log*` (§5) |

Unlike automations, definitions are rows rather than files in `/space` (decided 2026-11-21): a service's state changes many times a minute while it restarts, and the definition and state must change together, so one row is the owner of both. They move and back up with the space's database. The UI and the API change the same row through the same tools, so they always agree.

## 2. The definition

```json
{
  "name": "site",                         // lowercase letters, digits and dashes; unique in the space
  "description": "The marketing site",
  "command": "npm start",                 // a shell line (/bin/sh -c) or ["program", "arg", ...]
  "cwd": "/work/site",                    // default /work
  "env": { "DATABASE_URL": "${DATABASE_URL}", "PORT": "3000" },
  "runAs": "sam",                         // "space", or the creator's own short id (§3); default the creator
  "startOnBoot": true,                    // default true
  "restart": { "policy": "on_failure", "maxRetries": 5, "backoffSeconds": 2, "maxBackoffSeconds": 300, "resetAfterSeconds": 60 },
  "healthCheck": { "type": "http", "url": "http://127.0.0.1:3000/health", "intervalSeconds": 30, "timeoutSeconds": 5, "failures": 3, "startSeconds": 10 },
  "port": 3000,                           // shown with its preview address
  "forward": true,                        // also forward it for the creator (ports.forward)
  "dependsOn": ["db"],
  "limits": { "memoryMiB": 512, "nice": 5, "openFiles": 4096 },
  "logs": { "maxKiB": 1024, "files": 2 },
  "stop": { "signal": "SIGTERM", "timeoutSeconds": 10 }
}
```

- **Environment.** A service gets the space's variables and secrets the way a program run that runs as the space does (automations.md §6, secrets.md §1): environment variables, files and proxied placeholders, released when its process ends. Values in `env` may name them as `${NAME}`, filled in at each start, so a secret never has to be written into the definition; `$${` is a literal `${`. A name the space has no variable or secret for fails the start with that name in its log. Personal secrets are never given to a service: it outlives the job and the session that made it. `TURNPANEL_SERVICE` holds the service's name. TurnPanel sets `TURNPANEL_URL` and `TURNPANEL_TOKEN` for services at launch, like it does for automation scripts. The token acts through the internal API as the space or as the member who granted authorization. It only works for that service launch. It survives a server reconnect to the same process and is replaced when the service restarts. A service already running at upgrade gets these variables on its next launch.
- **Limits** are what a member's process can set on itself: `ulimit -v` (address space, in MiB), `ulimit -n` and `nice`. A limit the system refuses is said in the log and the service runs without it. A hard CPU cap needs cgroups, which members don't have; the space's own limits (space-runtime.md §4) still bound everything in it.
- **Validation.** Names are unique; `dependsOn` may not name the service itself or make a loop; a service others depend on can be neither renamed nor deleted until they stop depending on it.

## 3. Who can make one, and who it runs as

- **Permissions** (decided 2026-11-21): creating, changing, starting, stopping and deleting services needs Manage in the space, like automations; reading them and their logs needs read. A job has its person's role, so any agent working for someone with Manage can run a service; there is no separate admin switch, because a service runs as nobody the job couldn't already run as.
- **Who it runs as.** For new services, `runAs: "space"` uses the space's Linux user and TurnPanel identity. The default for a caller with a person is a draft assigned to that person. It needs the member's approval in Automations → Services before the process can start. A member with Manage access can also authorize an existing space service from its detail page. Approval applies to the reviewed service definition and is only accepted from a signed-in session. Existing services keep their space API identity until someone authorizes them.
- **Member authorization.** An approved service runs as the member's Linux user and can call the space's TurnPanel tools with that member's current role. App tool calls also follow the app's grants. Jobs the service starts are owned by the member and can use their saved harness sign-ins. The service's environment still receives space secrets. The member can withdraw permission and stop the service from its page. A member who loses Manage access loses service API access immediately and the supervisor stops the process. Only the authorizing member can edit an approved service from a signed-in session. Edits that change its process require new approval. Start, stop and restart actions remain available to members with Manage.
- **Delegated maintenance.** Director uses the member's Manage access for start, stop and restart. For an approved service only that member's Director can edit the name, description and restart policy directly. Its other changes and all edits by that member's jobs require a proposal. Director follows the same split for space services, with its own member as reviewer. Agents cannot switch identities. Member drafts still need initial consent.
- **Review.** To avoid interrupting a running service, a proposal leaves its definition, authorization and process intact. Only one proposal can wait per service. The reviewer gets a private notification linking to their active Director for inline review, or to the service when Director is unavailable. Both views use the same proposal and decision tool. Only their signed-in session sees the proposed definition in `services.get.pendingUpdate`. Approval checks Manage, identity, proposal ID, original revision and dependencies again, then applies the change with the usual restart rules. Rejection only discards the proposal. Changing the definition or authorization invalidates it. Both proposal and decision record the proposing agent, member and proposal ID under `service.changed` without command or environment values.
- **Who made it** is kept as the call's identity (a job, a person, a key) and shown with its name (the job's title, the person's name) and when.
- On Computer and local spaces services run on the host as the service account, like everything else there.

## 4. Supervision

The supervisor runs in the server (`apps/server/src/services/supervisor.ts`), one per space on its home node, like the automations scheduler (automations.md §5). It starts processes through the space's launcher, the one owner of starting processes in a space.

| Status | Meaning |
|---|---|
| `starting` | Its process is being started |
| `running` | Its process runs (`health` says whether its check passes) |
| `waiting` | Waiting for the space to start, or for a service it depends on |
| `restarting` | It exited and starts again after its backoff (`nextRestartAt`) |
| `stopping` | Its stop signal was sent; SIGKILL follows after the stop timeout |
| `stopped` | Not running: stopped by someone, exited cleanly under `on_failure`, or the space stopped and it doesn't start with it |
| `failed` | Its restarts ran out (or its policy is `never` and it failed); its creator is told (§7) |

- **Restart policy.** `always` restarts it whatever the exit; `on_failure` (default) after a non-zero exit, a signal, a start that failed or an unhealthy check; `never` leaves it. The pause before restart *n* in a row is `backoffSeconds × 2^(n-1)`, at most `maxBackoffSeconds`. After `maxRetries` restarts in a row it is `failed`. A run that stayed up for `resetAfterSeconds` counts the next exit as the first again. `restartCount` counts every restart the policy made.
- **Health checks.** After `startSeconds`, every `intervalSeconds`, with `timeoutSeconds` each: `http` is a GET answered below 400, `tcp` a connection to the port, `command` a shell command that exits 0, run as the service's user in its folder. In a VM, `tcp` uses the guest agent's `ports.probe` and `http` runs `wget` (or `curl`) inside the space, where its addresses are; on the host they run directly against loopback. `failures` failed checks in a row make it unhealthy, which restarts it (as a failure) unless its policy is `never`. A dependent waits for `healthy`.
- **Dependencies.** Starting a service starts the services in its `dependsOn` first and waits up to 90 seconds for each to be running and, with a health check, healthy; if one isn't, the service is `failed` with that reason. Stopping a service doesn't stop the services that depend on it.
- **Stopping the whole tree.** Every service process gets a process group of its own: `stop.signal` goes to the whole group, then SIGKILL after `stop.timeoutSeconds`. When the service's leader exits on its own, whatever is left in its group is killed at once (`killGroupOnExit`, guest-agent.md §3), so a daemon it forked doesn't linger holding its port. In a VM the signals also reach the rest of its session and descendants that left the group (`proc.signal`, ticket #204); on the host a process that deliberately leaves its group (`setsid`) is beyond this, and the space's own restart still ends it.
- **Start on boot.** When the space starts (a boot, a restart, TurnPanel starting on Computer or a local space, where nothing outlives the server), every service with `startOnBoot` starts, unless someone stopped it (`desired` is `stopped`): a stop lasts until someone starts it again. A service without `startOnBoot` stays stopped after the space restarts. A start asked for while the space is down waits (`waiting`) and happens when it is up.
- **Server restarts.** A VM keeps its processes across a server restart (guest-agent.md §5). Each service process carries the label `service:<id>:<launchId>` with the authorizing member ID appended when present (older processes use `service:<id>`); the next server lists them, takes over their output where it was left (`proc.attach`) and carries on supervising. One whose service was deleted or stopped meanwhile is killed. A service meant to be up whose process is gone is started again. On the host, processes end with the server: it stops every service's tree when it shuts down, and starts the boot ones again when it starts; anything a crashed server left is ended by the host launcher's own list of what it started.
- **The space stopping** marks what ran in it gone (`waiting` for boot services, `stopped` for the rest). An archived space runs nothing, so nothing is started in it.

## 5. Logs

- stdout and stderr are split into lines and kept with TurnPanel's own lines (starts, exits, health checks, `system`) as JSON lines in `<id>.log`. When the file passes `logs.maxKiB` it becomes `<id>.log.1` (and so on), keeping `logs.files` files in all. Lines over 16 KiB are cut.
- Secret values the service was given are hidden in each line before it is kept, line by line, so a line is never held back.
- `services.logs { id, lines, grep }` reads the newest lines (up to 5000, reading at most 4 MiB back); `services.get` includes the last few. Open log views get new lines as `service.log` events on `space:<spaceId>:services` (api.md §4), at most five times a second.
- Deleting a service deletes its logs.

## 6. The tools

| Tool | Access | What it does |
|---|---|---|
| `services.list` | read | Every service with its status, PID, uptime, restart count, last exit and port |
| `services.get { id, lines }` | read | One service (by id or name) and its last log lines |
| `services.create { definition, start }` | manage | Makes a service and, unless `start` is false, starts it at once. With `forward`, also calls `ports.forward` as the caller, so a person confirms an agent's forward as usual; the answer says how that went |
| `services.update { id, changes }` | manage | Top-level keys replace; `restart`, `healthCheck`, `limits`, `logs` and `stop` merge key by key, and `null` removes a key. A running service restarts when the command, folder, environment, `runAs`, limits or health check changed; the answer says whether it did |
| `services.reviewUpdate { id, proposalId, approve }` | manage, session only | Decide the exact proposal returned as `proposalId` by `services.update`. A pending proposal returns the unchanged service and `restarted: false`. |
| `services.consent { id, grant, revision? }` | manage, session only | Grants the signed-in member’s authorization for the reviewed revision, or withdraws their authorization and stops the process |
| `services.start`, `services.stop`, `services.restart` | manage | Start (dependencies first; a failed service starts with its retries counted from zero), stop the whole tree, or both |
| `services.logs { id, lines, grep }` | read | Its recent lines, oldest first |
| `services.delete` | manage | Stops the whole tree and deletes it with its logs |

Exposed to sessions, keys and jobs; the read tools to runs too. A program in the space uses them with `turnpanel call services.<verb> --json '{...}'` (cli.md), so no CLI release is needed for new verbs. Every change is audited (`service.created`, `service.changed`, `service.started`, `service.stopped`, `service.deleted`, audit.md).

## 7. Telling someone

When a service fails for good (its retries ran out, or it failed under `never`), its creator's person is sent `service.failed` (notifications.md §2, group `automation_failed`, important), linking to the service. A service with no person behind it tells the space's admins.

## 8. Where people see them

- **Automations** has two views, Automations and Services (screens.md §2). The Services view lists every service with its state in a word and a dot (Running, Starting, Restarting, Waiting, Stopping, Stopped, Failed, and Unhealthy for a running service whose check fails), what it runs and its port, and on the right how long it has been up and how many times it restarted (or its last exit). A row's menu starts, stops, restarts and deletes it.
- A service's page (`/spaces/<id>/automations/services/<serviceId>`) shows its status, PID, when it started, its restarts and last exit, its port with its preview, who it runs as, and who made and last changed it and when (a job links to the job); Start or Stop, Restart and Delete; its **live logs**; and its **settings** (name, description, command, folder, port, environment, start with the space, restart policy, retries and first pause, health check, stop signal and timeout, memory limit, dependencies, log size), saved through `services.update` with only what changed. A change made elsewhere shows at once unless the person is editing.
- The list and the page follow `space:<spaceId>:services` (`service.changed`), so status is live wherever it changed.

## Optional desktop session

The desktop is a member service in a running container. Use the existing supervisor, service audit and member consent for a launch as the requesting person's Linux account. The default name is `desktop-<shortId>`. Never start on boot or restart after failure. Reuse the matching definition on retry. Do not adopt an unrelated service. The health command checks the private session bus and output geometry. Stop through Services to stop the full process group.

The server supplies the theme and launcher under the member's home only after verified package installation. Desktop preparation installs the bundled Latin Instrument Sans and IBM Plex Mono faces and their licenses for this member. A dedicated Fontconfig fragment sets generic sans and monospace defaults, preserving system fallback fonts and user configuration. The launcher starts a private D-Bus and a software-rendered Sway session with a clean environment. One session per member per space. Same-account jobs share that trust boundary. A session must never attach to the host display. A private runtime directory holds the compositor sockets and session metadata. A healthy display says nothing about model availability.

### One desktop and golden ratio tiles

The display has one desktop. The profile has no workspace indicator, switch or move binding, scroll action, menu or help entry. Don't add one: a window on a hidden workspace is out of sight for the person and for a job's observation.

`desktop/tiling.py` arranges regular windows through Sway's private socket. Sway starts it with the profile, and it ends with the compositor. If it stops early, windows keep working in Sway's own even splits.

- **Split.** A new window splits the focused tile along its longer side, title bar included. The window already there keeps about 61.8% and the new one takes about 38.2%, recursively. On 1280 × 762 above the panel, three windows are 791 × 762, 489 × 471 and 489 × 291.
- **Many windows.** No split makes a tile narrower than 300 or shorter than 200 pixels. When the focused tile is too small to split, the largest tile that can split makes room. When none can, further windows share one tile as tabs, with the new one in front. That gives six tiles on an untouched display. Every tab keeps its name and close mark, and its mark closes it without selecting it first.
- **Close.** The neighbour takes the space of a closed tile. A pair whose longer side changed splits along the new one, at the golden ratio. Tabs get tiles of their own again as soon as one fits. Rearranging never moves keyboard focus.
- **Resize.** A border dragged by hand keeps its position when windows open or close elsewhere. Only a pair that has to change direction returns to the golden ratio.
- **Dialogs and fullscreen.** Floating dialogs are never tiled. While a window fills the screen nothing moves behind it. Windows opened meanwhile get their tiles when it leaves fullscreen.

Re-run preparation to send a changed profile to an existing desktop, then restart its service. Open windows close with the restart. Files and browser profiles stay.

### Job control

A visible password field does not block desktop actions. Omit detected password controls and their descendants from accessibility output. Mask their bounds before encoding screenshots and verification thumbnails. When the driver detects a password field without usable bounds, mask the frame and retain keyboard navigation. The job hands credential entry to the member.

The desktop driver belongs to TurnPanel and operates only on the private Sway display. TurnPanel runs one short helper per `desktop.step` as the service member through the guest launcher. Only a live, non-Plan job of the same owner may use a healthy, authorized desktop service. Only one job per space may hold desktop control, including while awaiting approval. Another member’s private session cannot preempt it. Human takeover of the controlled display revokes the lease. Bind control to the space, owner, active job turn and service instance. Reject competing input and old frame IDs. On release, turn end, archive or a changed session, drop control. Interrupt an in-flight helper when the turn ends. The service can outlive the job. A job-wide sharing decision survives release, turn end and server restart. It never reserves control between turns. Archive, transfer or revocation of service authorization clears it.

A helper checks the compositor session, focus, window geometry, prior thumbnail and detectable protected inputs. Screen contents and labels are untrusted. Accessibility coverage depends on the application. Stop for secrets, access challenges or sensitive actions. These checks apply to the tool. A member's own programs and jobs share a Linux account and are not isolated from each other by the tool.
