# Integrations

Connections from a space to outside services: MCP servers (remote or local), hubs (Composio, Zapier, Pipedream), Google Organization, and services driven by a CLI. **Integrations belong to a space** (decided 2026-10-25): spaces are the boundary, so each space has its own connections, and nothing one space connected is visible to another.

## 1. Concepts

The vocabulary comes from v1's `@turnpanel/integration-registry` package, carried over:
- a **target** is what a person wants ("Gmail", "Linear", "Slack");
- a **route** is one way to get there: a remote MCP server, a local (stdio) MCP server, a hub that serves many targets, or a CLI, with a **recipe** of typed setup steps (open a URL, paste a field, add an MCP server, authorize it, install a skill);
- a **connection** is a route set up in a space: its configuration, its credentials, and who owns it (§3).

The catalogue of targets and routes is public data in the package; adding a target reachable through an existing route is an entry, not code.

## 2. Where connections live

- In the space's database (`integrations`, §7) and its secrets: per space, moved and backed up with it.
- An organization admin can publish a **organization template** (a route with non-secret settings filled in, such as the company's own MCP server URL) that spaces can connect with one click. Templates hold no credentials; each space still connects.

## 3. Who owns a connection

| Ownership | Example | Used by |
|---|---|---|
| **Space** | A team Slack bot, the company's Linear organization, a shared database MCP server | Every job and run in the space, including automations that run as the space |
| **Personal, in the space** | A member's own Gmail or calendar | Only that member's jobs in that space, and automations that run as them (with their consent, automations.md §4) |

Credentials (API keys, OAuth tokens, refresh tokens) are integration secrets (secrets.md §1) with **broker-only** delivery: they never enter the VM.

## 4. How harnesses reach integrations

**Through TurnPanel's registry, not directly.** Each connection's tools are added to the space's registry under a namespace (`int.<connection>.<tool>`, where `<connection>` is the connection's short name, unique in the space; on MCP it reads `int_<connection>_<tool>`), so:
- every harness (and programs, and apps where declared) reaches them through the one MCP endpoint, with the same access checks and audit as every other tool (audit.md: `tool.called`); programs in the space call them with the `turnpanel` CLI or the HTTP API, with the job's or run's token (cli.md §2, "The space's own tools"), and agents are told so, so a script never needs the connection's credentials;
- personal connections are listed only to their owner's jobs;
- harnesses with small contexts discover them through `tools.search` instead of loading every schema (it, `tools.describe`, `context.get` and every listing search the caller's space);
- a listing shows a connection's tools only to a credential the broker would let call them, so their names don't tell other spaces or members what is connected.

How the server talks to each kind of route:

| Route | Runs where | Notes |
|---|---|---|
| **Remote MCP server** | Called by the server (broker) with the connection's credentials | OAuth (MCP authorization), API key headers or none; any number of extra headers, plain or secret |
| **Local (stdio) MCP server** | Started **inside the space's VM** by the guest agent (in a space without a VM, Computer or a local space, on the host, in the space's own folder rather than a `/space` the host doesn't have), as the connection owner's Linux user (or `space-runner` for space connections), with a filtered environment (the connection's own plain variables only: credentials never enter the VM, so a local server that needs one isn't supported yet); the server talks to it over the agent's stdio stream | Its network goes through the egress proxy like any process |
| **Hub** (Composio, Zapier, Pipedream) | A remote MCP server per hub; signing in to an app through the hub returns an authorization link shown as a button | One hub connection can serve many targets |
| **CLI** | The CLI is installed in the space (environment file); a skill teaches harnesses to use it; credentials by proxy or environment delivery | Not added to the registry; it's a program like any other |
| **Google Organization** | Through a hub, or Google's own MCP or API with the space's OAuth client | The OAuth client setup steps are a recipe |

Results from integrations are outside content; harnesses treat them as such.

**What a server sends and asks of a person** (decided 2026-11-03, ticket #68; checked against MCP 2026-07-28). TurnPanel is the MCP client of every integration, so everything a server sends is handled here, the same for every harness:

- **Elicitation** (form and URL modes, the client capability TurnPanel declares): asked of the person in the job whose call is in flight, as `elicitation.requested` in that job (jobs.md section 4), and the person's `accept` (with the checked content), `decline` or `cancel` goes back to the server. All three ways a server can ask are answered: a server-initiated `elicitation/create` during the call (MCP up to 2025-11-25), an `input_required` result whose `inputRequests` TurnPanel answers and sends the call again with `inputResponses` and the server's `requestState` unchanged (MCP 2026-07-28's multi round-trip requests), and the -32042 "URL elicitation required" error, after which the call is tried once more if the person opened every page. When no job's call is in flight, or calls from more than one job are, nobody can be sure whom it is for, so it is declined.
- **Progress:** the server's `notifications/progress` for a call become `tool.progress` on the job's row for that call, and reset the call's timeout.
- **Logging:** the latest 50 messages a server logged are kept on the connection and shown on its page (`integrations.list` `log`); they never reach a model.
- **Resources and prompts:** `integrations.resources` lists every connection's resources and templates, `integrations.readResource` reads one, `integrations.prompts` lists prompts with their arguments and `integrations.getPrompt` fills one in, for agents in any harness and for people. They are read from the server when asked, so a list change is seen at once; there is nothing to subscribe to through TurnPanel's endpoint, which is stateless (api.md section 6).
- **MCP Apps** (`ui://` views, SEP-1865): a tool that declares `_meta.ui.resourceUri` gets "Open the tool's view" on its row in the job view (`integrations.appView` reads the view through TurnPanel). It runs in a frame with `sandbox="allow-scripts"` only (an opaque origin: no cookies, storage or access to TurnPanel's page, no navigation, pop-ups or forms), under a Content-Security-Policy placed before the server's HTML that allows no network but the `connectDomains` and `resourceDomains` its resource declares. The view gets the call's input and result through the MCP Apps messages (`ui/initialize`, `ui/notifications/tool-input`, `ui/notifications/tool-result`) and may resize itself; a link it asks to open is confirmed by the person first. A view can't call tools or send messages yet: those are refused.
- **Content:** every content block, structured content and `isError` reach the harness as MCP content (api.md section 6) and the job view (job-events.md section 2).
- **Not offered:** sampling, roots and logging are deprecated in MCP 2026-07-28 ("new implementations should not add support"), so TurnPanel declares neither sampling nor roots and a server degrades as it would with any client without them. Tasks moved to an optional extension (`io.modelcontextprotocol/tasks`) in 2026-07-28 and aren't offered yet.

The test server `apps/server/src/mcp/testing/everything-server.ts` (a fictional room-booking desk) uses every feature above; the integration tests run it, and it can be connected as a local integration to try in a job.

**Linking spaces.** A source-space admin requests a standing grant to a destination they can reach. The destination admin approves it once. An admin of both spaces can create and approve the grant in one step. Either space's admin can remove the grant, and the destination admin can change the tool policy at any time.

- **Selected tools** is the default. The destination chooses tools from the enabled apps' manifests, identified by their full registry names. Adding another tool later requires updating the grant.
- **All exposed tools, including future tools** follows the current app tool catalogue. New tools become available when the destination installs or updates the app. Disabled apps and removed tools disappear in both modes.
- Jobs and runs in the source discover the approved tools through the registry and MCP. The destination runs each call under an internal identity tied to the grant. The broker checks the approved tool on every call, and the destination audits the grant identity and originating job. No personal key or destination membership is needed for an automated call. An app can enforce narrower business rules inside its tool, such as allowing ticket creation on one board.
- New grants operate between spaces on the same machine. Built-in tools, personal integrations, resources, prompts and tools received through another link are outside the app tool catalogue.
- Existing personal-key links remain available under their original policy until removed. To replace one, approve a tool grant for the same pair and unlink the old connection.

## 5. Setting up

- The space's **Integrations** page (Settings, screens.md §5) lists connections (one that needs sign-in or is failing has a "Sign in again" or "Open" button that opens its page), with a button to add one: choose a target, pick a route (the easiest offered first, with its difficulty and data path in one line), follow the recipe's steps in the UI.
- Secrets are entered in forms, never in chat. OAuth runs in the person's browser and returns to the front door (`/oauth/callback/<connectionId>`).
- The page is a searchable catalogue of tiles (a category filter appears once there are eight or more). Choosing a tile lists its routes, easiest first; a route opens to say what it is, how you sign in and what happens, and has one Connect button with the form for that route (address or command where the route needs one, key, a name, and "Only for me"). "Add a custom MCP server" is a page of its own for a server the catalogue doesn't list (`?view=custom`, or `?target=custom`, the catalogue's id for it), reached from the button above the catalogue and from a "Custom MCP server" tile at the end of its grid. Catalogue targets carry a `category` that is used only for that filter.
- A connection opens on its own page: its state, where it points, a Sign in button when it needs one (when the server refused the stored key, `keyRefused` on the connection, recorded with its state so it survives a restart, the warning carries a field for a new key; a key-only route offers no OAuth Sign in, and a finished sign-in deletes the stored key, which requests would otherwise send instead), the tools it offers and the routes for its service. Each tool can be tried there with `integrations.run`: a field per argument from the server's schema, and the result shown as outside content. `integrations.tools` lists a connection's tools with their schemas; `integrations.run` is `act` access, runs only a tool of that connection, and is audited as `tool.called` with the tool's name and never its arguments or result.
- **Linked spaces** in Integrations shows incoming and outgoing grants, pending requests, and legacy connections. "Link a space" starts a request or lets an admin of both spaces approve tools immediately. Destination admins can review pending requests and edit active grants. "Give another space access" in Keys and secrets opens the same setup from the destination.
- **Agents can connect servers themselves** (decided 2026-10-29): jobs may call `integrations.catalogue`, `integrations.list`, `integrations.connect`, `integrations.authorize` and `integrations.tools`, with the job owner's rights (a space connection still needs them to be a space admin; a personal one is theirs) and behind the harness's own approval like any other tool. A job never handles a secret: `integrations.connect` from a job refuses `credential`, `secretHeaders` and `oauthClientSecret` (a server that needs a key is connected by the person in the form above), and `integrations.authorize` from a job only starts, returning the address for the agent to give the person; their browser's return to `/oauth/callback/<connectionId>` finishes it. A job already running reaches the new tools through `tools.search` and `tools.call`; its next session lists them directly. Disconnecting, linking spaces, `integrations.run` and templates stay with people.
- **Handing a key to the person** (decided 2026-12-05): when a job passes a secret, nothing is saved and the error (`invalid_input`) carries `details.reason` `person_enters_secret`, `details.action` and `details.link`. For `integrations.connect` the action is `integrations.connect` filled in with everything but the secret: for a custom remote server, `service` `custom`, its `url`, `transport`, `name`, `owner` and `header`, the header the key goes in (the first secret header's name, or Authorization for `credential`). The job opens it in the person's window with `actions.run`, or shows the link. The form says it was filled in and to check the address before typing a key, which goes only to that address; Authorization is the key field (sent as `Bearer <key>`) and focused, another header is a secret header row with its value focused. Once the person saves it the job checks with `integrations.list`. For `integrations.update` the action is `integrations.open` on that connection.
- **A server a job connected without a key:** when it answers 401 or 403 and no key or secret header is stored, its error says it asks for a sign-in or a key (not that it refused one), and its page offers a key field beside Sign in on any remote route that isn't OAuth-only.
- **Who can connect:** space admins for space connections; any member for their own personal connections.

**Setting up a remote server fully** (decided 2026-10-31, to match what v1 offered):
- **Headers:** plain headers (`settings.headers`, such as a tenant id) and secret ones (`secretHeaders` when connecting or changing, kept as one integration secret, `integration.<id>.headers`; the settings list only their names, `secretHeaderNames`). Every request carries them, alongside the key or the OAuth sign-in.
- **OAuth options:** the scopes to ask for (`settings.oauth.scope`), and a client registered with the server beforehand (`settings.oauth.clientId`, with `oauthClientSecret`), for servers that don't let TurnPanel register one itself (Google's, for one). With it, dynamic registration is skipped, and a secret is sent to the token endpoint (`client_secret_post`). Its return address is the connection's own (`/oauth/callback/<connectionId>`), which the connection page shows using the primary address (reaching.md §3.1) so it can be registered with the client. A server that doesn't register clients but takes a client ID metadata document (`client_id_metadata_document_supported`, ElevenLabs' for one; decided 2026-11-01) is given TurnPanel's instead: the connection's document is served publicly at `<public url>/oauth/client/<connectionId>`, with that address as the client ID and the connection's return address, and it is only offered when the public address is HTTPS. Dynamic registration stays first wherever the server offers it. When a server takes neither and no client is configured, authorizing says what to do next (register a client with that return address and add its ID, give TurnPanel a public HTTPS address, or connect with a key) instead of the SDK's error.
- **Naming** (decided 2026-11-02): the form asks for a name (up to 24 lowercase letters and digits, starting with a letter; unique in the space, so a duplicate or an empty name is refused with a message saying so). A name given when connecting or renaming is made one the way importing a JSON config does (decided 2026-12-05): lowercase, letters and digits only, from the first letter, at most 24 (`founder-outreach` is `founderoutreach`), so names other MCP configs use are taken; the form shows what it is saved as, the result has the name used, and a name with no letters is refused. Left empty, a catalogue service is named after it, and a server added by hand after its host (`mcp.notes.example.org` is `notes`) or its program (`npx -y @acme/files-mcp` is `files`), with a number when that name is taken; `custom` only when nothing can be read from either. A connection is **renamed** on its page (`integrations.update` with `settings.name`). Its tools take the new name, and the old one is kept in `settings.formerNames` (up to 8, kept by the server): the registry still runs `int.<old>.<tool>` (and `int_<old>_<tool>` on MCP, and `tools.describe` finds it) as the same tool, unlisted, so scripts, app capabilities, automations and running jobs that use an old name keep working. A name taken by another connection later stops being a former name.
- **Changing a connection** (`integrations.update`): its address, transport, headers, OAuth scopes or client, command, arguments, environment or name, or a new key or none; then it reconnects and says how that went. A new address, transport, scope or OAuth client forgets the sign-in. It can be turned off (`enabled: false`: state `disabled`, its tools gone) and on again. A job can't pass a key, a secret header or a client secret, here or when connecting.
- **Copying to other spaces** (`integrations.copy`, decided 2026-10-31): a space admin copies the space's connections into other spaces they also administer. The settings, the key and the secret headers come along, and each copy connects there with a free name. A sign-in doesn't: two copies refreshing one grant would undo each other, so an OAuth copy says to sign in there (and, with a client registered beforehand, to register the copy's return address). Personal connections and links to spaces aren't copied.

## 6. Health

Each connection shows its state (connected, needs re-authorization, failing with the last error, disabled) and when it was last used. Expiring OAuth tokens are refreshed by the server; a refresh failure notifies the owner (or the space's admins for space connections). The notice (and the browser's return from a sign-in) opens that connection's own page, `/spaces/<id>/settings/integrations?connection=<connectionId>`, where its error, Sign in again and settings are.

**Coming back by itself** (decided 2026-11-02): a local (stdio) server runs in the space's VM, so it goes when the VM stops or restarts and the connection shows failing. As soon as the VM is running again the server starts its local servers again, with no one reconnecting them by hand (audited as `integration.connected` with `reconnected`). A local server that exits while the VM runs is started again after 1, 3, 10, 30 and 60 seconds, then on the next call. A call to `int.<name>.<tool>` while its connection is down tries to connect it on the spot and runs the tool if that works; otherwise it answers `unavailable` (503) with `retryAfter` in seconds and a `Retry-After` header, saying the connection is down and reconnecting, never `not_found`. A connection that was turned off has no tools, so its names stay unknown.

**Legacy linked-space recovery** (ticket #154): startup and other transient failures keep the connection and its key. Links retry after 1, 3, 10, 30 and 60 seconds, then every 60 seconds until connected, disabled, removed, or needing authorization. This includes a warmup that runs before the server's own HTTP app exists. The settings list refreshes linked-space status every five seconds while open, showing the last error until recovery. Only an explicit Unlink removes a link and revokes its key.

## 7. Data

| Table (space database) | Columns |
|---|---|
| `integrations` | `id`, `target`, `route`, `kind` (`remote_mcp`, `stdio_mcp`, `hub`, `cli`), `owner` (`space` or a person), `settings` (JSON, no secrets), `state`, `key_refused`, `last_used_at`, `created_by`, `created_at` |

Credentials are rows in `secrets` with owner `integration`. Organization templates are a `integration_templates` table in the directory.

## 8. From v1

v1's MCP servers and integrations were machine-wide. The first-start import (v1-migration.md) attaches each to every imported space as a **space connection**, with credentials moved as integration secrets, and lists them in the report so admins can remove them from spaces that don't need them.

## 9. Audit

`integration.connected` (with `copiedFrom` for a copy), `integration.reauthorized`, `integration.updated`, `integration.disconnected`, `integration.failed`, and every tool call as `tool.called` with the connection named.

## Director public reads

Director can start OAuth to give the person the authorization URL. Only the person completes the sign-in. Director cannot submit callbacks or create or change standing space grants. Copying a connection requires confirmation because stored credentials can travel with it (director.md §4).
