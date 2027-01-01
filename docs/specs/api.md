# API

**Desktop transition.** The read-only `desktop-job:<spaceId>` topic requires the same signed-in space act access as Desktop. On subscribe and changes it reports `{jobId: string | null}` for the member's own approved controller, starting after the first successful observation and clearing on release, takeover or turn end. It carries no frames or chat content. The `desktop:<spaceId>` stream requires a signed-in session with space act access. Begin with full-display JPEG in the existing live frame format. A subscribed viewer can request H.264 or JPEG with {action: "video", codec} and acknowledge painted H.264 sequences with {action: "ack", seq}. These playback messages do not grant control. Only the controlling session can send desktop actions. A paste carries plain text. Copy and cut have a request ID and return a matching clipboard response on that subscription only. Limit text to 128 KiB of UTF-8. Clear pending requests on control loss and disconnect. Scroll events use buttons 4 and 5 and an optional positive distance of up to 1600 desktop pixels. An optional importProfile flag on desktop.prepare requests one-time migration by a signed-in manager. Reject subscriptions to the legacy browser topic. The shared browser tools are unavailable.


One API serves every caller: the web UI, the desktop shell, the CLI, MCP clients, harnesses, programs, apps and other nodes. It is defined once in `packages/api` (zod schemas), from which the server's routes, the typed client, the CLI, the MCP tool lists, the app SDK types and the reference docs are generated.

The optional `moveSpaceId` on `nodes.list` includes completed and failed moves for the requested space. The caller must be a workspace administrator. Conversion moves include `convertToContainer: true`. While copying, the sending node also reports `transfer` with VM disk bytes checked when `hashing` is true, otherwise logical package bytes processed and total, including sparse ranges and resumed files. Verification can cause a retry.

## 1. Transports

| Transport | Path | Used by |
|---|---|---|
| HTTPS (JSON) | `/api/v1/...` | The UI, the CLI, the shell, scripts |
| HTTPS (bytes) | `GET /api/v1/spaces/<spaceId>/files/raw?path=<path>[&download=1]` | A space file's bytes for an image, a video or a download, with byte ranges for seeking. Each piece is read through `files.read`, so the same access, routing and audit apply. Served inline (or as an attachment with `download=1`), with `nosniff` and a sandboxing policy so a space's HTML or SVG never runs on the app's origin |
| WebSocket | `/api/v1/stream` | The UI and the CLI for live updates (§4) |
| MCP (streamable HTTP) | `/mcp`, `/mcp/spaces/<spaceId>` | Harnesses, MCP clients with API keys (§6) |
| Inside a VM | `http://turnpanel.internal/...` (same paths) | Harnesses and programs in a space (vm-networking.md §2) |
| Node links | WebSocket with mutual TLS (cluster spec in the proposal, 17.4) | Other nodes |

The HTTP path's `v1` is the API's version, not TurnPanel's. Breaking changes get a new version; additions don't.

Tool JSON responses may be compressed for direct clients. On the proxy listener, the server leaves them uncompressed and the proxy owns response encoding. This avoids nested compression through a tunnel or reverse proxy leaving unreadable JSON in the browser.

## 2. Listeners

- **Direct listener:** the port people connect to (default `7337`). Loopback is local; LAN addresses are the local network.
- **Proxy listener:** a Unix socket (or a loopback port on Windows, or a port published only on the Docker network) for reverse proxies, the tunnel and Cloud ingress. Every request on it is remote by construction; forwarded headers are read only here.
- **The internal listener** for VMs is reached through each space's gvproxy and accepts job, run and service tokens.

## 3. Authentication

| Credential | Who holds it | Lifetime | Where it's accepted |
|---|---|---|---|
| Session cookie (Better Auth) | A signed-in person in a browser | 30 days idle, shorter on plain HTTP | HTTPS, WebSocket |
| API key (`tp_key_...`) | A person, for MCP clients, the CLI and scripts outside TurnPanel | Expires (90 days by default) | HTTPS, WebSocket, MCP |
| Job token (`tp_job_...`) | A harness running a job | The job's turns | Internal listener, MCP |
| Run token (`tp_run_...`) | A `bin` program, an automation run, or an app's tool program (it also names the app and acts as it, apps.md §5) | The run | Internal listener, CLI inside the VM |
| Service token (`tp_service_...`) | A service process acting as its space or authorizing member | Its supervised launch | Internal listener, CLI inside the space |
| App session token | An open app (through the host bridge) | The app's open session | Through the UI only |
| Director token (`tp_job_...` with `director: true`) | An organization admin's Director job (director.md §3) | While it is the person's current Director job and they are an organization admin | Internal listener (on the host), MCP |
| Node certificate | Another node | Until removed | Node links only |

A session cookie counts only for a request from one of the organization's own pages (identity.md §4): a browser request whose `Origin` is anything else is answered as signed out, on HTTPS and on the stream alike.

Every call, allowed or denied, is recorded in the audit log by the broker (audit.md §4).

Every credential resolves to a **principal**: `{ person, caller: "session" | "key" | "job" | "run" | "app" | "director" | "node", spaces, scope, jobId?, appId? }`. A `director` principal is its person with `spaces: "all"`: the broker decides its calls as for that person's session, after the tool's `director` rule (director.md §4). The broker decides every call from the principal and the tool's access class (§5), never from the network address.

**API key scopes**, each including the one before:

| Scope | Allows |
|---|---|
| `read` | Jobs and their events, activity, memory, skills, files, automations, apps (lists and contents) |
| `act` | Start, message, stop and archive jobs; answer approvals and questions (where the key's person may) |
| `manage` | Change the space's content and configuration: instruction files, memory, skills, automations, apps, defaults, the environment file, secrets (write-only) |

Jobs, runs and services acting as the space carry no person. The broker lets them read, act and manage inside their own space like a member, and refuses every `space_admin`, organization and personal-secret tool. App tool programs they call also act as the space, with rights narrowed to the app's granted capabilities (apps.md §5).

A key's effective rights are the intersection of its scope, its spaces and its person's current role in each space. No key can manage people, roles, nodes or the account connection.

A standing space-tool grant issues no key. The server dispatches approved app tools under an internal run principal scoped to the destination and the selected tool, with the grant ID in the audit record (integrations.md §4).

## 4. The stream (WebSocket)

One WebSocket per client, multiplexing subscriptions:

```ts
// client → server
{ op: "sub", id: string, topic: Topic, afterSeq?: number }
{ op: "unsub", id: string }
{ op: "input", sub: string, input: unknown }   // only on topics that take input (desktop:<spaceId>, voice:<sessionId>)
{ op: "ping" }                                 // heartbeat
// server → client
{ op: "event", sub: string, event: unknown }
{ op: "error", sub: string, code: string, message: string }
{ op: "pong" }                                 // answers ping
```

The client puts every subscription back after the socket drops, a job topic after the last event it saw. A page that comes back after 30 seconds or more hidden (a phone's background), or whose network comes back (`online`), connects again at once, since its socket may have died without closing. While open, the client sends `ping` after 20 seconds without one and takes a socket with no frame from the server 10 seconds after a ping for dead, replacing it the same way (a sleeping laptop, a proxy's idle timeout). The check runs against the ping's own send time, so a background tab's late timers never replace a live socket. Other topics restart from now, so after any reconnect the UI fetches the space's job lists again rather than keep a status it missed.

| Topic | Delivers |
|---|---|
| `job:<jobId>` | That job's events (job-events.md), resumable with `afterSeq` |
| `space:<spaceId>:jobs` | Job created, status and title changes in a space |
| `space:<spaceId>:runtime` | VM status, resource metrics, ports |
| `space:<spaceId>:automations` | `{ type: "automation.changed", automationId }`, sent when an automation's consent is granted, withdrawn or reset, so open lists read again. Visible to members, like `:runtime` |
| `space:<spaceId>:ports` | The signed-in person's port forwards in the space changed (vm-networking.md §5a). Each person gets only their own |
| `space:<spaceId>:presence` | Who is in the space and in which job, and who is typing. Subscribing is what puts you in the space; you report the job you have open and whether you are typing as `input` on the subscription (below) |
| `space:<spaceId>:apps` | Live data for open apps: `db.changed`, `storage.changed`, `app.changed` (apps.md §6) |
| `workspace:rail` | Per-space markers for the rail (needs attention, running, offline) for the signed-in person |
| `workspace:notifications` | Notifications for the signed-in person |
| `workspace:accounts` | `{ type: "account.changed", personId, service }` when the signed-in person's accounts with a harness or GitHub change (which is in use, by hand or by automatic switching; added, renamed, moved, removed, out of usage), so open account lists and the Usage widget read again (harnesses.md §6); `{ type: "usage.changed", personId, harness }` when a newer usage reading of one of their accounts (or a failed refresh) is in the server's cache, so an open Usage widget reads `harnesses.usage` again from that cache (harnesses.md §9, "Snapshots"). Each person gets only their own; no account names or numbers, never a credential |
| `workspace:import` | Progress of the v1 import: the step that changed and the overall state (organization admins; v1-migration.md) |
| `desktop:<spaceId>` | Member desktop JPEGs and control state. Send input on the same subscription. |
| `voice:<sessionId>` | One voice session (voice.md §3): microphone audio goes up as binary frames, speech comes down as binary frames, and state, transcripts and errors are JSON events. Only the person who started the session may subscribe |
| `actions:<personId>` | Actions a job, program or app asked this person's open windows to do (actions.md §4). Only that person may subscribe |
| `director:<personId>` | This person's Director changed: its state, settings, budget or open requests (director.md §10). Only that person may subscribe |
| `models` | Model load states and download progress across the cluster |
| `workspace:image` | Base image download progress: `{ state, version, receivedBytes, totalBytes, error }` (organization admins; base-image.md §5) |
| `terminal:<spaceId>:<terminalId>` | A terminal in a space's VM (screens.md §5): `{ type: "replay", data }` first, `{ type: "output", data }` after it, and a final `{ type: "exit", code, signal }` (all `data` is base64 bytes). The server keeps each terminal's screen in a headless emulator (5000 lines of scrollback, Unicode 11 widths, resized with the pty) and puts every chunk on it before telling subscribers, so the `replay` a new subscriber gets (escape sequences that redraw the screen and scrollback exactly, sent even when empty, as the first event of every subscription) holds exactly the chunks before the `output` events that follow it: nothing is sent twice or skipped, however the attach falls between two chunks. Input goes up as `{ data }` (typed text) or `{ resize: { cols, rows } }`; a size outside 10 to 500 columns and 2 to 200 rows, or not whole, is brought inside the limits (`clampTerminalSize` in `packages/api`) rather than refused. Needs Act in the space (viewers are refused) and personal shells allow only their owner to subscribe. Intentional job terminals additionally support member viewers, controlled input and the agent APIs described in [Interactive terminals](terminal.md). `terminal.list` gives the caller's terminals in the space (id, topic, starting folder, opened, still running) so a reloaded page can subscribe again |

Subscriptions are authorised on `sub` and re-checked when a person's access changes; a lost right ends the subscription with an error.

**The desktop topic.** An authorized session sees its own member display. The event carries control and browser availability. JPEGs use the existing binary live frame header.

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | Format version, 1. A viewer ignores messages of a version it doesn't know |
| 1 | 1 | Kind, 1 = video frame |
| 2 | 1 | Flags: bit 0 keyframe; bits 1 to 3 codec (0 = H.264 Annex B, 1 = JPEG) |
| 3 | 1 | Reserved, 0 |
| 4 | 4 | `seq`: counts frames in the space from 1; a gap means frames were dropped for this viewer |
| 8 | 8 | `captureTime`: milliseconds since the epoch, float64, on the machine that captured it |
| 16 | 2 | `width`: the page's width in its own pixels; the viewer's canvas is this size (browser.md §3, "Size and sharpness") |
| 18 | 2 | `height`: the page's height in its own pixels |
| 20 | 1 | Length N of the subscription id |
| 21 | N | The subscription id, UTF-8: the `id` of the client's `sub` frame, so one socket can carry several viewers |
| 21+N | rest | The payload: an H.264 access unit with start codes (SPS and PPS ahead of every keyframe), or a JPEG |

A paused viewer keeps its state subscription, but receives no pictures and creates no capture demand. Pausing releases control when that person has no other active view. Resuming rejoins its chosen codec relay, starting capture if needed and receiving a decodable keyframe. Other viewers and agents are unchanged.

Each JPEG is independently decodable. The desktopInput schema defines take, release, pointer, scroll, key, text and browser launch messages.

**Voice diagnostics.** With local Director voice debugging enabled the subscription receives a `voice_debug` event. The owner may send validated `voice_debug` inputs with a fixed stage, timestamp and optional sequence, checksum and enumerated drop reason. No free text or audio is accepted as diagnostic data.

**Voice frames.** Audio is sent as binary WebSocket messages, one frame per message, in both directions. Layout (`packages/api/src/voice-live.ts`, shared by the server and the UI): byte 0 version (1), byte 1 kind (2 = audio), byte 2 codec (0 = 16 bit signed PCM, little endian, mono), byte 3 length N of the subscription id, bytes 4 to 7 sequence number, bytes 8 to 11 sample rate in Hz (both unsigned, big endian), then the subscription id (UTF-8, the `id` the client gave in its `sub` frame) and the samples. Up: 16 kHz, in frames of 20 ms. Down: 24 kHz. PCM is used both ways because it needs no codec in the browser and costs 32 KB/s up and 48 KB/s down, which is nothing next to a screen share; the codec byte leaves room for Opus later. Receivers ignore versions and codecs they don't know. The client's other messages on the topic (`barge_in`, `mute`, `commit`, and for Director the current job reference or null in `view`, alert preference in `alerts`, speaker mute in `{ type: "speaker", muted }`, automatic interruption in `{ type: "barge_in", provisional: true }` and playback state in `playback`) go up as JSON `input`.

Event bodies (zod schemas in `packages/api/src/stream.ts`):

| Topic | `event` |
|---|---|
| `job:<jobId>` | A `JobEvent` (job-events.md) |
| `space:<spaceId>:jobs` | `{ type: "job.updated", job: { id, title, status, harness, ownerId, archivedAt, updatedAt, tasks } }` (`tasks` as on `Job`, an empty list when none) or `{ type: "job.deleted", jobId }`, or `{ type: "terminals.changed" }` when one of the space's job terminals started, changed state, ended or was forgotten, so open sidebars read `terminal.list` again (terminal.md) |
| `space:<spaceId>:apps` | `{ appId, topic: "db.changed" \| "storage.changed" \| "app.changed", data, personId? }`; `personId` marks a person-scope change, for that person's copy only |
| `space:<spaceId>:ports` | `{ type: "forwards.changed", personId }`: read `ports.list` again. Access follows `ports.list` |
| `space:<spaceId>:presence` | `{ type: "presence", people: { personId, name, jobId, typingJobId }[] }`: everyone in the space, sent whenever it changes (and to a new subscriber at once). Input up the subscription: `{ type: "viewing", jobId \| null }` and `{ type: "typing", jobId, typing }`; typing lapses after 6 seconds unless repeated. Presence is kept in memory on the space's home node, so a restart empties it and clients rejoin when they reconnect |
| `space:<spaceId>:runtime` | `{ status, metrics?: { cpuPercent, memoryUsedMiB, memoryTotalMiB, diskUsedGiB, diskTotalGiB, containerDiskBytes? }, ports?: { port, processName? }[] }`. Disk readings describe the filesystem. For containers, the separate byte count measures the space folder. |
| `workspace:rail` | `{ spaceId, attention, running, offline, offlineSince? }`, one per space when it changes. Events carry the `personId` they are for and the stream delivers each person only their own (as for notifications). A new subscriber first receives the markers of the spaces that are not idle. For signed-in sessions the serving node combines its local markers with those from each connected space home. Clear previous markers before reconnect replay. |
| `workspace:import` | `{ state, step: { id, label, status, done, total, message }, error }` for the step that changed |
| `actions:<personId>` | `{ type: "action.run", requestId, id, params, from: { caller, spaceId?, jobId?, appId? } }` (actions.md §4); a window that is showing does the action, a hidden one ignores it |
| `director:<personId>` | `{ type: "director.changed" }`; the page reads `director.get` again |
| `voice:<sessionId>` | `{ type: "state", state: "starting" \| "listening" \| "thinking" \| "speaking" \| "ended" }`, `{ type: "transcript", role: "user" \| "assistant", text, final }`, `{ type: "director.reply", messageId, text }` (session-bound visible Director job text, replaces the same id, empty removes it, independent of speech), `{ type: "review", route }` (local destination or null), `{ type: "flush" }` (drop queued speech: the person talked over it), `{ type: "error", code, message }`, `{ type: "ended", reason }` (schemas in `voice-live.ts`). A new subscriber is sent the current state first |

## 5. The tool registry

Every operation a caller can perform is a **tool**: a name, an input schema, an output schema, a description, an access class, and its exposure per caller kind. HTTP routes for the UI are generated from the same definitions (`POST /api/v1/tools/<name>` for anything not given a nicer route).

```ts
interface ToolDefinition<I, O> {
  name: string;                       // "jobs.start"
  description: string;                // shown to harnesses; the how-to lives here
  input: ZodType<I>;
  output: ZodType<O>;
  access: "read" | "act" | "manage" | "space_admin" | "workspace_admin" | "self" | "auditor";
  accessFor?: (input: I) => AccessClass; // when access depends on the input (a personal secret is "self")
  sink?: boolean;                     // sends data out of the space or acts in the world
  annotations?: ToolAnnotations;      // MCP effect hints, independent of access
  exposure: Record<"session" | "key" | "job" | "run" | "app", boolean>;
  scope: "space" | "workspace";       // space tools take an implicit or explicit space
  spaceFrom?: (input: I) => string | undefined; // a workspace tool that may target one space (health.checks with `space`)
  needsOutside?: boolean;             // answers unavailable_in_air_gap in air-gapped mode
  auditInput?: (keyof I)[];           // input fields allowed into the audit log (audit.md §6)
  director?: DirectorRule | ((input: I) => DirectorRule); // "allow" (default), "confirm" or "never" for the Director caller (director.md §4)
}
```

- `self` acts only on the caller's own person (their keys, notifications, personal secrets). `auditor` is read access to the audit log, held by organization admins and the auditor role. "App-only" tools in §7 are exposed only to apps and act on the calling app's own data (the app comes from the credential, never the input). They follow the person's rights: reads need `read`, writes need `manage`, except that a person's own `person`-scope values need only `read`, so a viewer can keep their own settings.
- An organization tool that can narrow to one space names it in `spaceFrom`. The broker then also checks that the credential covers that space and that the caller's role there allows the access class (so `health.checks` with a `space` is `space_admin` on it, and without one `workspace_admin`), and the audit event is recorded under that space. Handlers never re-check roles.
- An organization tool that fans out over spaces (`jobs.recent`, `jobs.search`) asks `spaces.list` which spaces the caller can read, then calls a hidden per-space tool (`jobs.activity`, `jobs.find`) in each through the same routing as any call, so the broker decides access to every space and a space homed on another node is reached there. A space that can't answer is left out of the result. Handlers never check roles.
- The space a space tool acts on is not part of its input: it comes from the call (`POST /api/v1/spaces/<spaceId>/tools/<name>`, the `space` argument on `/mcp`) or is implied by the credential (`/mcp/spaces/<spaceId>`, a job or run token).

- A test fails on any tool without an explicit `exposure` entry for every caller kind. The Director caller has no exposure entry of its own: it reaches a tool exposed to sessions or jobs, as the tool's `director` rule says, and a test fails on any `self`, `workspace_admin` or `space_admin` tool without an explicit rule (director.md §4).
- A conformance suite runs the same scenarios through each surface (in-process, HTTP, MCP, CLI, app bridge) and requires identical results.

## 6. MCP

- **Names:** model providers accept only letters, digits, `_` and `-` in tool names, so MCP lists each registry tool with its dots replaced by underscores (`jobs.start` is `jobs_start`), with the registry name as the tool's `title`.
- **Tool annotations:** the registry owns optional MCP `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`. Every MCP tool receives all four booleans from one projection. Read access implies read-only unless explicitly overridden; administrative and personal getters declare read-only independently of their access class. Read-only tools are non-destructive and idempotent. Unknown mutations conservatively default to potentially destructive and non-idempotent; known effects are declared on the tool definition. Unknown world access defaults to open, since absence of `sink` does not promise a closed world. Connected MCP tools retain their server's hints; app tools can declare the same optional hints in their manifest. Hints never authorize a call or replace the broker.
- **Stateless:** each request is served on its own, with the principal from that request's credential; there are no MCP sessions to hijack.
- **Transport** (ticket #199): only POST is served. GET and DELETE are answered 405 (`Allow: POST`): there is no stream of the server's own and no session to end, and a client whose GET stream closes would otherwise open it again every second. A `tools/call` is answered as an event stream (headers at once, a keep-alive comment while the tool runs, then the result), so a call that takes longer than a client's request timeout (60 seconds in Claude Code) still finishes; everything else is one JSON body.
- **`/mcp/spaces/<spaceId>`**: every space tool, working on that space without a `space` argument.
- **`/mcp`**: the same tools with a `space` argument, plus `spaces.list`.
- **Server instructions** describe the space (name, harnesses, models) and what the credential may do.
- **Resources:** `turnpanel://spaces/<id>/jobs/<jobId>` (a job's transcript and status), `turnpanel://spaces/<id>/activity`, memory files and skill files. Subscriptions notify on change.
- **Prompts:** each skill is offered as a prompt.
- **Integration results** (decided 2026-11-03, ticket #68): a call to an integration's tool answers with the server's own MCP result, its content blocks (text, images, audio, resources, resource links), `structuredContent` and `isError`, after one text block for the model (audience `assistant`) saying it is content from outside, rather than as JSON text, so a harness shows and reads them as MCP content. Other tools answer as before: their output as JSON text and as `structuredContent`.
- **No server-initiated requests:** TurnPanel's endpoint never sends a request to the client (no elicitation, sampling or roots), so nothing of TurnPanel's depends on what a harness's MCP client supports. A TurnPanel tool that needs a person records a `request.pending` or shows a surface (job-events.md section 2), and an integration server's elicitation is asked by TurnPanel itself in the job (integrations.md section 4).
- **Live tool discovery** (ticket #209): every `tools/list` uses the current registry for the credential and space. Job tokens and API keys also get three stable proxy tools (`tools.search`, `tools.describe`, `tools.call`, named `tools_search`, `tools_describe` and `tools_call` on MCP). Search and describe read current definitions, and dispatch goes through the same broker and audit checks as a direct call. This gives clients with a session-cached MCP list access to apps, integrations and other tools as they change. Managed pi exposes these proxies through its extension, with the main browser tools directly (harnesses.md §4). A client that adds `?tools=core` to the endpoint's address gets a short list instead: the three proxy tools, `context.get`, `jobs.setTitle` and the browser's main tools (`browser.open`, `snapshot`, `click`, `type`, `scroll`, `back`), the same set pi gets. Every other tool still answers when called by its name; it just isn't listed. Antigravity uses it (harnesses.md §5).
- **Guidance:** the server instructions and `context.get`'s `guidance` carry the same short rules for agents, such as using TurnPanel's browser rather than the computer's own (harnesses.md §5).

## 7. First tools

The first set, grouped. Exposure: S session, K API key, J job, R run, A app.

| Tool | Access | S | K | J | R | A |
|---|---|---|---|---|---|---|
| `spaces.list`, `spaces.get` | read | ✔ | ✔ | ✔ | ✔ | |
| `spaces.create`, `spaces.update`, `spaces.archive` | workspace_admin / space_admin | ✔ | | | | |
| `spaces.create { runtime: "container" }` (a container space on Linux TurnPanel Server, space-runtime.md §9) | workspace_admin | ✔ | | | | |
| `spaces.create { runtime: "host", hostRisksAccepted: true }` (a local space, space-runtime.md §8; without the confirmation it is refused with `invalid_input`) | workspace_admin | ✔ | | | | |
| `spaces.capacity` (what a node can give a space: its machine, what its spaces have, what is free, the limits for one space and the resource presets; space-runtime.md section 4) | read, organization scope | ✔ | ✔ | | | |
| `space.migrate.plan`, `space.migrate`, `space.migrations.get`, `space.migrations.cancel`, `space.migrations.retry` (into a new space, space-migration.md §8; a local target needs `hostRisksAccepted`) | workspace_admin | ✔ | | | | |
| `space.members.list` | read | ✔ | ✔ | | | |
| `space.members.set` (a local space takes only organization admins, identity.md §2) | space_admin | ✔ | | | | |
| `space.resources.set`, `space.folders.add`, `space.folders.remove`, `space.restart`, `space.stop`, `space.start` | space_admin | ✔ | | | | |
| `host.folders.list` (sub-folder names of a host folder, for the share picker; see space-runtime.md section 5) | workspace_admin, organization scope | ✔ | | | | |
| `space.folders.list`, `space.settings.get` | read | ✔ | ✔ (`space.settings.get`) | ✔ (`space.settings.get`) | ✔ (`space.settings.get`) | |
| `space.settings.set` (including `subagentHarnesses`, the sub-agent allow list; null for any installed harness and model), `space.image.update`, `spaces.delete` (a confirmation token from a first call, scoped to the person and space; replaying the confirmed request succeeds until the token expires) | space_admin | ✔ | | | | |
| `spaces.retryCleanup` (the signed receipt from a successful delete with clean-up warnings, on the deleted space's home node) | self, organization scope | ✔ | | | | |
| `terminal.run`, `terminal.open`, `terminal.close`, `terminal.list` (job terminals: [terminal.md](terminal.md)) | act | ✔ | | | | |
| `ports.list` (vm-networking.md §5a: what listens in the space with the job that started it, and the caller's own forwards and settings) | read | ✔ | ✔ | ✔ | | |
| `ports.forward` (a job's request waits for the person's answer the first time; a job's `allowLan` is a request the person approves, answered with `lan`), `ports.stop` | act | ✔ | ✔ | ✔ | | |
| `ports.confirm` (with `share`, answers a request to share on the local network), `ports.settings` | act | ✔ | | | | |
| `ports.mine` (the caller's forwards in every space, for a device to restore) | self | ✔ | ✔ | | | |
| `space.env.get` | read | ✔ | ✔ | ✔ | ✔ | |
| `space.env.search` | read | ✔ | ✔ | ✔ | | |
| `space.env.add`, `space.env.remove` (system packages) | manage | ✔ | ✔ | ✔ | | |
| `jobs.list`, `jobs.get` (paged events, forward after a seq or back from the latest, plain or in the job view's light form: job-events.md section 4, "Reading a thread") | read | ✔ | ✔ | ✔ | ✔ | |
| `jobs.recent` (the most recently active jobs across the spaces you can read, paged), `jobs.search` (titles and message text across those spaces, or one with `spaceId`, paged) | read, organization scope | ✔ | ✔ | ✔ | ✔ | |
| `jobs.subAgentOptions` (answers `{ unrestricted, default: { harness, model } \| null, harnesses: [{ harness, label, allModels, models: [{ id, name }] }], notInstalled: [{ harness, label, ownModels?, next }] }`: the installed harnesses and models a job may start a sub-agent on with `jobs.start`, after the space's `subagent_harnesses` list, and the catalogue's harnesses not installed in the space, with next action `prepare`, `blocked` or `ask_admin`, jobs.md §3) | read | ✔ | ✔ | ✔ | ✔ | |
| `jobs.start`, `jobs.send`, `jobs.resume`, `jobs.stop`, `jobs.stopTask`, `jobs.archive` (`jobs.start` takes `notifyParent` and `wakeParent` for a sub-job, jobs.md "Helpers report back"; `jobs.send` takes `spoken: true` for a message said aloud in a local voice session, with optional `voiceView` and `voiceAlert` references for the `voice.spoken` note, voice.md section 3; `jobs.start` and `jobs.send` attachments accept optional `fromSpace` to stage a file from another space via `files.transfer` without duplicating identical files; `jobs.send` and `jobs.resume` are the job's owner's alone and `jobs.stop`/`jobs.stopTask`/`jobs.archive` the owner's or a space admin's, jobs.md section 9) | act | ✔ | ✔ | ✔ | ✔ | ✔ (manifest-declared) |
| `jobs.compact`, `jobs.setModel` | act | ✔ | ✔ | ✔ | ✔ | |
| `jobs.commands` (the slash commands the job's harness last reported, harnesses.md section 10) | read | ✔ | ✔ | ✔ | ✔ | |
| `jobs.switchHarness` (`{ jobId, harness }`; the owner moves the job to another installed harness between turns, keeping its conversation, jobs.md §5c) | act | ✔ | ✔ | | | |
| `jobs.setPermissionMode` (`{ jobId, mode }`, one of the harness's own modes; refused unless the person may choose another mode, as for `jobs.start`, harnesses.md §7; answers `{ ok, permissionMode, applies: "now" \| "next_turn" }`) | act | ✔ | ✔ | | | |
| `blobs.get` (a range of a job's stored tool output, by its `OutputRef`) | read | ✔ | ✔ | ✔ | ✔ | |
| `jobs.respond` (approvals, questions, elicitations; from Director with a required `reason`, director.md §5) | act | ✔ | ✔ | | | |
| `jobs.rename` | act | ✔ | ✔ | | | |
| `jobs.setTitle` (a job names itself, jobs.md §3) | act | | | ✔ | | |
| `jobs.edit`, `jobs.retry`, `jobs.deleteMessage`, `jobs.fork`, `jobs.feedback` (jobs.md §5b; all but `jobs.fork` are the job's owner's alone, jobs.md section 9) | act | ✔ | ✔ | | | |
| `jobs.takeOverCheck` (`{ jobId }`; answers `{ blocked, missing: [{ kind: "harness" \| "github", harness?, label, required, how }], running }` about the caller's own accounts only), `jobs.takeOver` (`{ jobId }`; makes the caller the owner, on their own accounts, jobs.md section 9) | act | ✔ | ✔ | | | |
| `jobs.pins`, `jobs.pin` (the person's own pinned jobs in the space, jobs.md §3, "Pins") | read | ✔ | | | | |
| `jobs.delete` | space_admin | ✔ | | | | |
| `memory.search` | read | ✔ | ✔ | ✔ | ✔ | ✔ |
| `memory.save`, `memory.forget` | manage | ✔ | ✔ | ✔ | ✔ | ✔ |
| `memory.list` (memories with their text, or the archive; the Memory screen) | read | ✔ | ✔ | | | |
| `memory.archive`, `memory.restore` | manage | ✔ | | | | |
| `memory.settings.get` | read | ✔ | | | | |
| `memory.settings.set` (give memory to jobs, past-job search, the curator) | space_admin | ✔ | | | | |
| `memory.history` (prior accepted snapshots of a shared memory, memory-and-skills.md §2) | manage | ✔ | | | | |
| `memory.maintenance.history` (background memory and skill maintenance runs and their recent chat logs, memory-and-skills.md §6) | space_admin | ✔ | | | | |
| `skills.find`, `skills.use` | read | ✔ | ✔ | ✔ | ✔ | |
| `skills.history` (a skill's revisions) | read | ✔ | ✔ | | | |
| `skills.edit` | manage | ✔ | ✔ | ✔ | ✔ | |
| `skills.remove`, `skills.rollback` | manage | ✔ | | | | |
| `skills.copy` (a skill and all its files into another space; the broker also decides `skills.edit` in that space, so it needs a member's rights there and a credential that covers it; a taken name answers `conflict` until the call says replace or keep both) | read | ✔ | ✔ | | | |
| `skills.install`, `skills.review`, `skills.configure` (whether agents' changes apply at once) | space_admin | ✔ | | | | |
| `harnesses.ensure` (workspace batch, self), `harnesses.prepare` (one space, act), see harnesses.md | self or act | ✔ | | | | |
| `harnesses.setAutoUpdate` (`{ harness, enabled: boolean }` per space, [harnesses.md §6](harnesses.md)) | space_admin | ✔ | | | | |
| `harnesses.sync.get` (the harness sync setting, the native folders read and the last sync's summary, memory-and-skills.md §10) | read | ✔ | | | | |
| `harnesses.sync.set` (skills, memory, which harnesses, project instruction files) | space_admin | ✔ | | | | |
| `harnesses.sync.run` (Import now: the caller's own harness folders once; answers what was imported, skipped and flagged) | manage | ✔ | | | | |
| `harnesses.usage` (the caller’s own account limits, remaining usage, reset times and recent burn projection; a job sees its own harness and running descendant count; harnesses.md §9) | read | ✔ | | ✔ | | ✔ (declared) |
| `files.list` (Computer accepts `~` for the host user’s home and returns its resolved path), `files.read` | read | ✔ | ✔ | ✔ | ✔ | ✔ (granted paths) |
| `files.resolve` (follows allowed links and identifies a file, folder or missing path, including the nearest accessible parent folder when missing) | read | ✔ | | | | |
| `files.open` (returns a Files link for a folder, or opens the file with the host's own app when the person's browser is on that computer, origin `local`; anyone else gets `{ opened: false, reason: "remote" }` and the page downloads it; a file in a VM is copied out first) | read | ✔ | | | | |
| `files.write` (optional `ifMatch` for version-checked edits, `ifAbsent` for new files) | manage | ✔ | ✔ | ✔ | ✔ | ✔ (granted paths) |
| `files.transfer` (copy or move within this space, or into `toSpace` where the broker also decides `files.write`; optional `makeDirs` and `reuseIdentical`; no overwriting of different files), `files.mkdir` | manage (`read` on source for cross-space copy) | ✔ | | | | |
| `automations.list` | read | ✔ | ✔ | ✔ | ✔ | |
| `automations.create`, `automations.update`, `automations.delete` (write `/space/automations/` files), `automations.run` | manage | ✔ | ✔ | ✔ | | ✔ (`automations.run` only, declared) |
| `automations.enable` (edits `enabled` in the file) | manage | ✔ | ✔ | ✔ | | |
| `services.list`, `services.get`, `services.logs` (services.md §6) | read | ✔ | ✔ | ✔ | ✔ | |
| `services.create`, `services.update`, `services.start`, `services.stop`, `services.restart`, `services.delete` (long-lived processes the space keeps running, services.md) | manage | ✔ | ✔ | ✔ | | |
| `services.reviewUpdate` (decide a proposed service change) | manage | ✔ | | | | |
| `services.consent` (grant or withdraw the signed-in member’s service authorization) | manage | ✔ | | | | |
| `automations.rotateSecret` (a webhook's secret, shown once) | manage | ✔ | ✔ | | | |
| `automations.setWebhookSecret` (stores a secret the sender made, for `[trigger.verify]`; never returned) | manage | ✔ | ✔ | | | |
| `automations.consent` (the member an automation runs as grants or withdraws, for themselves) | self | ✔ | | | | |
| `automations.runs` | read | ✔ | ✔ | ✔ | ✔ | |
| `state.get` | read | | | ✔ | ✔ | |
| `state.set`, `state.delete` (`shared:<program>` values for programs in `bin`) | manage | | | ✔ | ✔ | |
| `apps.list` | read | ✔ | ✔ | ✔ | | |
| `apps.create`, `apps.write`, `apps.test`, `apps.install` | manage | ✔ | ✔ | ✔ | | |
| `apps.uninstall` | manage | ✔ | | | | |
| `apps.home`, `apps.setHome` (the person's own Home app in the space, apps.md §3a) | read | ✔ | | | | |
| `apps.transferPlan`, `apps.copy`, `apps.transferCancel` (copying an app into another space; the broker also decides `apps.install` there, apps.md §3b) | read | ✔ | ✔ | ✔ | | |
| `apps.move` (the same, then removing the app here) | manage | ✔ | ✔ | ✔ | | |
| `apps.<appId>.<name>` (an installed app's own tools from its manifest; dynamic, apps.md §5; MCP name `apps_<appId>_<name>`) | act | ✔ | ✔ | ✔ | ✔ | ✔ (its own only) |
| `apps.logs`, `apps.inspect`, `apps.query` (debugging an installed app, apps.md §4) | manage | ✔ | ✔ | ✔ | | |
| `storage.get`, `storage.list`, `db.query` | app-only, read | | | | | ✔ |
| `storage.set`, `storage.delete` | app-only, manage (read for `person` scope) | | | | | ✔ |
| `db.exec`, `db.batch` | app-only, manage | | | | | ✔ |
| `secrets.list` (names and metadata only), `secrets.set`, `secrets.delete` (owner `space`, `person` or `person_workspace`) | read / space_admin (space) or self (personal); deleting another person's organization-wide secret: workspace_admin | ✔ | ✔ (`manage`, write-only) | | | |
| `env.list`, `env.set`, `env.delete` (plain variables; same owners and access as secrets, without the organization-wide personal level) | read / space_admin (space) or self (personal) | ✔ | ✔ | | | |
| `harnesses.login`, `harnesses.loginStatus` (run in the space where the harness is installed; the sign-in is kept for the person in every space, harnesses.md §6) | self | ✔ | | | | |
| `people.turnpanelLink`, `people.turnpanelUnlink` (organization; `{ personId? }`: the caller's own linked TurnPanel account, or anyone's for an organization admin; identity.md §3.1) | self / workspace_admin (another person's) | ✔ | | | | |
| `github.account` (organization; `{ personId? }`: the caller's GitHub account, or whether someone is signed in for an organization admin; safe scopes, expiry, warnings and job availability), `github.useToken` (a personal access token; `newAccount` adds it beside the account in use), `github.signOut` (`{ personId? }`; secrets.md §6; `github.status` is the space-scoped safe status tool exposed to sessions, keys, jobs and runs) | self / workspace_admin (another person's) | ✔ | | | | |
| `accounts.list`, `accounts.switch`, `accounts.update`, `accounts.remove`, `accounts.setRotation` (organization; `{ service, ... }` where `service` is a harness id or `github`: the caller's several accounts with it, which is in use, their order and automatic switching; harnesses.md §6) | self | ✔ | | | | |
| `people.passkeys` (organization; your passkeys with the address each was made on; adding one and removing one go through Better Auth's `/api/auth/passkey/*` routes, identity.md §3) | self | ✔ | | | | |
| `harnesses.logout` (organization; `{ harness, personId?, spaceId? }`: the caller's own, or anyone's for an organization admin; `spaceId` for a harness signed in per space), `harnesses.accounts` (organization; the caller's harness accounts with a space to sign in from, or a person's state without account names for an organization admin) | self / workspace_admin (another person's) | ✔ | | | | |
| `activity.list` (the space's or person's view of the audit log, each event with a plain-words `summary`; leaves out `tool.called`) | read | ✔ | ✔ | ✔ | ✔ | |
| `audit.query`, `audit.export`, `audit.verify` | workspace_admin or auditor | ✔ | ✔ (key of an admin or auditor) | | | |
| `audit.streams.*`, `audit.retention.set`, `audit.hold.*` | workspace_admin (Enterprise) | ✔ | | | | |
| `notify.send` (named `notify.send` because every tool is `<namespace>.<verb>`) | act | | | ✔ | ✔ | ✔ |
| `agent.ask` (one turn on the space's background model) | act | | | ✔ | ✔ | ✔ |
| `models.list` | read | ✔ | ✔ | ✔ | ✔ | |
| `voice.start` (voice.md, all starts bind to the caller’s current Director job, including omitted engine or stale flags. Explicit Gemini requests fail), `voice.preview` (unavailable), `voice.stop` (signed-in clients use `sessionId`, Director must use `spokenNoteId` from its currently active spoken message), `voice.settings.get`, `voice.settings.set` (`voices.local` lists only Soprano when installed, `localAvailable` and `effective.agent` apply organization policy. Per-person `settings.localSpeech` returns `soprano` and accepts only that value when installed) | act (start, preview), self | ✔ | | | | |
| `voice.defaults.set` (organization agent switch) | workspace_admin | ✔ | | | | |
| `providers.list` (includes available Pi presets), `providers.set` (with `createOnly`, reject existing entries before modifying keys), `providers.remove` (keys and secret headers are write-only), `providers.discover` (`GET /models` of a saved or draft provider), `providers.test` (a tiny chat and tool call, models.md §1.1) | workspace_admin | ✔ | | | | |
| `providers.usage` (tokens and estimated cost on providers' models; a space's for its members, every space's for organization admins) | read | ✔ | | | | |
| `web.search` (web.md; also from the app, for the Web settings test search) | read, `sink` | ✔ | ✔ | ✔ | ✔ | ✔ (declared) |
| `web.fetch` (web.md) | read, `sink` | | ✔ | ✔ | ✔ | ✔ (declared) |
| `ui.describe`, `ui.show`, `ui.update` (surfaces.md) | act | | | ✔ | ✔ | |
| `ui.respond` (a person's answer on a surface) | act | ✔ | | | | |
| `requests.pending` (session only, current person’s actionable job requests and service proposal IDs in one space, without payloads. A delegated worker's prerequisite request is Director's to decide and is left out) | read | ✔ | | | | |
| `requests.dismiss` ("Not now" on an app install a job asked for, job-events.md "Requests") | manage | ✔ | | | | |
| `requests.cleanup` (`{ jobId, requestId, close }`: close the listed items of a `job_cleanup` prompt and keep the rest, terminal.md "When the job is done"; the job's owner or a space admin) | act | ✔ | | | | |
| `apps.open` | read | | | ✔ | | |
| `extensions.list`, `extensions.plan`, `extensions.export` | read | ✔ | ✔ | ✔ | | |
| `extensions.install`, `extensions.update`, `extensions.remove` | space_admin | ✔ | | | | |
| `extensions.publish` (to the organization's private catalogue) | workspace_admin | ✔ | | | | |
| `notifications.counts`, `notifications.markRead`, `push.publicKey`, `push.list`, `push.subscribe`, `push.unsubscribe` | self | ✔ | | | | |
| `notifications.list`, `notifications.kinds`, `notifications.preferences.get`, `notifications.preferences.set` (a job acts for the person it works for, notifications.md §2b) | self | ✔ | | ✔ | | |
| `reaching.address` (the public address, reaching.md §3.1: `{ url, source, options }`; any signed-in person, so the UI can build links and copied addresses with it) | self | ✔ | | | | |
| `machine.vitals` (live CPU, memory, GPU and data-disk use of this node, for the right sidebar's widgets) | self | ✔ | | | | |
| `rail.layout.get`, `rail.layout.set` (the person's own rail order, with a retained `more` field for saved layouts, screens.md §1) | self | ✔ | | | | |
| `preferences.get`, `preferences.set` (the person's own display preferences, such as showing edits and writes expanded, screens.md §7) | self | ✔ | | | | |
| `onboarding.get` (where first-run onboarding stands: the setup pages done or skipped, whether it is finished, whether the caller may set up, and whom to ask to be added to a space; screens.md §3.3) | self | ✔ | ✔ | ✔ | | |
| `onboarding.set` (record a setup page as done, skipped or open again; audited as `onboarding.step`) | workspace_admin | ✔ | ✔ | ✔ | | |
| `actions.list`, `actions.run` (the action registry: pages and dialogs to offer the person the caller acts for, and doing one in that person's open window; never another person's; actions.md §4) | self | ✔ | ✔ | ✔ | ✔ | ✔ (declared) |
| `health.checks`, `health.logs`, `health.report` | space_admin (own spaces) / workspace_admin | ✔ | | | | |
| `import.detect`, `import.start`, `import.status`, `import.report` | workspace_admin | ✔ | | | | |
| `reaching.setAddress` (choose a primary URL from `reaching.address`), `settings.get`, `settings.set`, `settings.airGap`, `settings.setLogo` (the organization's logo as a data URL, or null to remove it; audited as `workspace.setting_changed` with key `logo`, never carrying the picture), `settings.testEmail`, `settings.telemetryPreview`, `tunnel.status`, `tunnel.enable`, `tunnel.disable`, `machine.get`, `baseImage.download`, `models.hostedAccessGet`, `models.hostedAccessSet` | workspace_admin | ✔ | | | | |
| `director.routing`, `director.routing.set` (personal delegation preferences and sign-in status, director.md §10) | workspace_admin | ✔ | | | | |
| `director.overview` (read-only organization inventory through the caller’s existing space tools) | workspace_admin | ✔ | | | | |
| `director.get`, `director.work`, `director.prepare`, `director.setup.restart`, `director.enable`, `director.disable`, `director.pause`, `director.resume`, `director.reset`, `director.settings.set`, `director.confirm` (the caller's own Director, organization admins only, director.md §10) | self | ✔ | | | | |
| `outcomes.list`, `outcomes.get`, `outcomes.create`, `outcomes.update`, `outcomes.cycle.create`, `outcomes.cycle.update`, `outcomes.checkNow` (Director outcome goals and experiment cycles, director.md §10) | self | ✔ | | | | |
| `outcomes.measure` (record a verified metric reading from a person, Director, delegated job or automation run, director.md §10) | self | ✔ | ✔ | ✔ | ✔ | |
| `inbox.tasks.pending` (session only, cursor-paged personal review destinations, notifications.md) | self | ✔ | | | | |
| `inbox.tasks.list`, `inbox.tasks.create`, `inbox.tasks.update`, `inbox.tasks.delete` (person-scoped Inbox Kanban backlog for decisions, feedback, input and reviews; resolving a Director-created item wakes Director; `delete` is session/Director only; notifications.md §3a) | self | ✔ | ✔ | ✔ | ✔ | |
| `context.get` (orientation for a harness) | read | | ✔ | ✔ | | |
| `tools.search`, `tools.describe`, `tools.call` | read for the proxies, plus the target tool’s checks on dispatch | | ✔ | ✔ | | |
| `resources.get` (host and space usage) | read | ✔ | ✔ | | | |
| `nodes.list`, `nodes.join`, `nodes.remove` | workspace_admin | ✔ | | | | |
| `keys.list`, `keys.create`, `keys.revoke` (own) | self | ✔ | | | | |
| `people.inSpace` (`{ id, name, image }` of every person who reaches the space, members of every role and organization admins, in one answer and never anyone outside the space; no emails or roles; the job list and job view use it to show whose a job is, and an app gets it with `tools:people.inSpace`) | read | ✔ | | | | ✔ (declared) |
| `people.me` | self | ✔ | ✔ | ✔ | ✔ | |
| `people.myProfile` (your own `{ id, name, image }`, `image` a data URL or null when there's no photo; no email or role, never another person's; a space tool so a job's MCP lists it; an app needs no capability for it, since it's the viewer's own name and photo) | self | ✔ | ✔ | ✔ | ✔ | ✔ |
| `people.get` (a profile, limited to spaces and jobs the caller reaches), `people.updateProfile` (own name and photo) | self | ✔ | | | | |
| `people.list`, `people.invite`, `people.invites`, `people.resendInvite`, `people.revokeInvite`, `people.setRole`, `people.remove`, `people.transferOwnership`, `account.*` | workspace_admin | ✔ | | | | |

## 8. Errors

Every error is `{ code, message, details? }`: `code` is stable and machine-readable (`not_found`, `forbidden`, `invalid_input`, `conflict`, `rate_limited`, `space_offline`, `vm_restarting`, `quota_exceeded`, `unavailable_in_air_gap`, `confirmation_pending` (a Director call waiting for its person to allow it, with `details.requestId`, director.md §4.1)), and `message` says what happened and what to do, in plain words. HTTP status codes follow the code. Harnesses get the same object as the tool result's error.

### Container placement

`machine.get.containerNode` is the optional paired node ID. On paired profiles new regular spaces and capacity requests default to that node. `spaces.move` accepts an explicit boolean `convertToContainer` (default false). Workspace admin access, Director confirmation and host-folder acknowledgements still apply. Check the completed move's error field for target startup warnings.

### System package operations

`space.env.search` takes a package name fragment in `query` and returns up to 100 matches in a running container. Add and remove take a nonempty combination of `packages` and `sets` (desktop, browser). They require Manage and cannot modify the host. Get, add and remove return desired `packages` and `pending`. A responding guest supplies `applied` constraints and `installed` versions. A recorded change can still be pending with an `error`. A stopped container reconciles on start. Clients must check verification before reporting success.

## 9. Rate limits

Per credential and per tool class, with `rate_limited` and a `retryAfter` in seconds. Defaults are generous for sessions and job tokens, tighter for API keys and apps, and configurable by admins.


Resumable built-in agents, their final states, superseded runs and bulk archiving follow
[jobs.md, Resumable built-in agents](jobs.md#resumable-built-in-agents-ticket-113).

### Shared appearance stream (ticket #150)

`workspace:appearance` is a session-only, signed-in-person topic using the existing stream broker. It carries `{ titleBarColour }`, a preset id defined in `packages/api/src/tools/settings.ts`, with no private settings. The initial event and every reconnect contain the current directory value. Local and replicated changes publish the same event. Members may subscribe; saving stays the existing admin-only `settings.set` contract. `settings.get` and `GET /api/sign-in/methods` include `titleBarColour`; an absent stored value reads `default`.

### Machine specifications (ticket #156)

`machine.vitals` includes optional `specs` using the shared machine schema: processor, architecture, visible host cores, OS, kernel and GPUs. Host identity is cached for the sampler lifetime. The node supplies its real host CPU count alongside guest identity, because a VM cannot observe the physical host total. The runtime stream metrics include the same optional specs, allocated `cpuCores` and optional separate `workDisk` usage. `context.get` includes `machine` for a running space, with specs, allocated cores, CPU utilisation, memory and disk usage and totals in bytes, optional separate work volume, runtime type, matching preset and base image version. Host spaces use the host vitals sampler; sandboxed spaces use their authenticated guest agent. Unavailable specs are omitted rather than estimated.

## Usage observability (ticket #176)

usage.query provides historical metadata, rollup totals and grouped API estimates.
usage.setPrice adds immutable dated prices for organization admins. Home-node reads use
internal usage.spaceQuery with the same broker privacy. See [usage.md](usage.md).

## File uploads (ticket #178)

`packages/api` owns `FILE_UPLOAD_MAX_BYTES`: 1,073,741,824 bytes per file (shown as 1 GB). Inline `files.write` stays bounded at 8 MiB; larger files use the same tool's `upload` object: `{ id, size, offset, action }`. The ID is scoped to the caller, space and destination. `status` creates a session or returns its acknowledged offset; `chunk` carries at most 512 KiB of decoded base64 and returns the next offset. Retrying an acknowledged offset returns the current offset without writing again. `finish` publishes only a complete file; retrying finish is safe. `cancel` removes staging. Failures and 30 minutes of inactivity remove staging too. Sessions survive network reconnection within a server process, not a server restart.

The destination volume is checked before every chunk against the remaining declared size. A shortage says `Not enough space in this space: 600 MB free`. Writes use bounded chunks on the host and guest, staging beside the destination and publishing atomically; `ifAbsent` refuses an existing destination. Existing path, app grant, read-only mount and protected-folder checks still apply. Guarded instruction, memory and skill files use the existing bounded secret-checked inline write. Proxy requests are below 1 MiB including base64 and metadata, so a 1 GB request-body allowance is unnecessary, including through tunnels. An administrator's proxy must permit 1 MiB requests and ordinary tool routes.

`uploadFile` is the shared client implementation, rejecting oversize sources before reading or sending bytes, retrying transient failures, supporting a reusable session ID, acknowledged-byte progress, speed, time left and cancellation. Composer references stay paths under `/space/.jobs/uploads/`, never file contents in prompts. Previews keep bounded reads and HTTP byte ranges. App file uploads use granted filesystem paths and available disk space, independently of the app database and key/value quotas.

### Worker coordination

`requests.help` is a space act tool for job tokens, taking kind, name and reason. `requests.decideHelp` is a space act tool for sessions and Director, taking jobId, requestId and decision (inspect, prepare or decline). Inspect returns the recorded request. Preparing calls the existing tools under the deciding principal. Unsupported, pending, failed and sign-in states do not approve the request.

### Optional desktop

`desktop.prepare` accepts `{ importProfile?: boolean }` with an explicit container target and Manage access for the signed-in member or their Director. Return `status` (blocked, approval_required, stopped, starting or ready), `next`, optional `serviceId` and optional `profile` import outcome. Install packages through `space.env.add`. Never mark a pending installation ready. Bundle the driver with the optional desktop. The signed-in member alone authorizes the service. Use `services.get` to check current health and the existing start and stop tools for control.

### Desktop control in a job

`desktop.step` is a space act tool for job tokens only. Both direct MCP and `tools.call` go through the registry. Only list the tool for jobs. Start with `{ "action": "observe" }`. Unless the owner already approved this job, the first observation asks the signed-in owner to share the member’s container display. The owner or their Director with Delegate job decisions enabled may accept with `allow: true` for the current turn. Only the signed-in owner may grant access to future turns. Only an explicit `rememberForJob: true` also authorizes later turns of the same job. No screenshot leaves the display before authorization through this tool. A denied or cancelled request cannot produce an observation. Only one job in a space can hold or request control at once. A competing job gets a conflict and cannot release the holder’s lease.

Each observation returns a single-use frame ID, window list, detected accessibility controls and, when focused, window dimensions and a JPEG. The HTTP result uses `jpeg` for base64 data. MCP emits a native image content block alongside text metadata and omits the bytes from structured content. The Pi extension does the same through `tools_call`. Each input must present the latest frame. The tool accepts launch, focus, click, double, right, scroll, key and type. Coordinates refer to the window image in pixels. The contract in `packages/api/src/tools/services.ts` fixes the available applications and keys. Release on completion. Observe again after uncertain results. Never replay a failed input automatically.
