# Configuration, outside calls and air-gapped mode

The Pi presets use configured Pollinations Classic, OpenRouter, NVIDIA NIM and Groq addresses. In air-gap mode omit them and block their public endpoints for inference, discovery and connection tests, including previously saved OpenAI-compatible entries.

**Container profile.** Set `TURNPANEL_BASE_IMAGE` to a trusted absolute rootfs archive path ending in `.tar.gz`. Package searches and changes use local caches only under air-gap mode or any space network policy other than open. Build with `--preload` on a connected builder to include requested packages and dependencies. The mutable apk cache belongs to each space. Provisioning the Lima development node itself requires network access.

Where settings come from, every call TurnPanel makes to anything outside the organization, the TurnPanel account connection, telemetry, and air-gapped mode. Calls to TurnPanel's own services are the TurnPanel add-on's (addon.md), not core's.

## 1. Settings and their sources

Most settings live in the databases (organization settings in the directory, space settings in the space database) and are changed in the UI or through the registry. For unattended installs, any **organization** setting can also come from the server's configuration, in this order (first wins):

1. Environment variables `TURNPANEL_<NAME>`;
2. A config file (`/data/turnpanel.toml`, or the path in `TURNPANEL_CONFIG`);
3. The database.

A value from 1 or 2 is shown in the UI as **managed by the server's configuration**, read-only, so the UI never quietly disagrees with the deployment. A value an admin changes in the UI (`settings.set`) is kept in the directory (`workspace.settings`, key `config`, with SMTP's password as the organization secret `smtp.password`) and applied to the running server at once; a change to a managed key is refused with `conflict` naming where it is set. At each start the server records which keys the deployment manages (`workspace_settings_managed`) and audits a managed value that changed since the last start (`workspace.setting_changed`, source `config`). Besides the table below, the update policy is `TURNPANEL_UPDATE_POLICY` (`manual`, `notify` or `window`), `TURNPANEL_UPDATE_WINDOW_START` (hour) and `TURNPANEL_UPDATE_WINDOW_HOURS`; `TURNPANEL_SUPER_SPACE_BROWSER` is a Chromium of the deployment's own for the browser of spaces on the host, and `TURNPANEL_BROWSER_DOWNLOAD=off` stops TurnPanel downloading its own (browser.md §1); `TURNPANEL_V1_APP_DATA` and `TURNPANEL_V1_AGENTS_ROOT` say where a v1 install is when it is not in the usual place.

**One owner.** `packages/config` defines every setting once (name, type, default, description, whether it can come from the environment, whether it's secret) and generates the environment variable names, the config file schema and the reference docs. A test fails on a `process.env` read anywhere else.

| Setting | Variable | Default |
|---|---|---|
| Data folder | `TURNPANEL_DATA_DIR` | Per OS (`/data` in Docker) |
| Node secret key file | `TURNPANEL_SECRET_KEY_FILE` | OS keychain or `$CREDENTIALS_DIRECTORY` (secrets.md §4) |
| Distribution variant | `TURNPANEL_VARIANT` | `server`; the Personal desktop shell sets `personal` |
| Local Director speech worker | `TURNPANEL_LOCAL_VOICE_WORKER` | Probe the installed launcher at startup (voice.md). An absolute trusted executable overrides discovery. Set `off` to disable it. |
| Memory embedding file | `TURNPANEL_MEMORY_EMBEDDING_FILE` | None; optional 384-dimensional GGUF for memory, not chat |
| Public URL | `TURNPANEL_PUBLIC_URL` | None |
| Direct listener | `TURNPANEL_LISTEN` | `127.0.0.1:7337` desktop; `0.0.0.0:7337` Linux and Docker. The Linux user service sets `TURNPANEL_LISTEN=127.0.0.1:7337`. |
| Whether there is a direct listener at all (reaching.md §1) | `TURNPANEL_DIRECT_LISTENER` | On |
| Paired Linux node | `TURNPANEL_CONTAINER_NODE` | Unset. A node ID selects the container profile for new spaces. An explicit loopback node listener advertises only loopback and disables discovery. |
| Node links | `TURNPANEL_CLUSTER_LISTEN` | `127.0.0.1:7338` desktop until the first invite is made, then every interface; `0.0.0.0:7338` Linux and Docker; `127.0.0.1:7339` on Windows, where 7338 is the proxy listener |
| Proxy listener | `TURNPANEL_PROXY_SOCKET` | Per OS (reaching.md §1) |
| Trusted proxies | `TURNPANEL_TRUSTED_PROXIES` | None |
| HTTPS mode, ACME email, certificate paths | `TURNPANEL_HTTPS_*` | Off |
| SMTP | `TURNPANEL_SMTP_*` (password through `_FILE`) | None |
| Helper programs | `TURNPANEL_VMM_BINARY`, `_GVPROXY_BINARY`, `_LLAMA_SERVER_BINARY`, `_GUEST_BINARY` | `<prefix>/bin` next to the server in a packaged install, else the development build or Homebrew path |
| Base image | `TURNPANEL_BASE_IMAGE` | `<data>/images/<version>.img` |
| Sign in with TurnPanel (identity.md §3.1) | `TURNPANEL_SIGN_IN_WITH_TURNPANEL` | On |
| The emailed code after a password (identity.md §3.2); asked for only while codes can be emailed | `TURNPANEL_EMAIL_SECOND_FACTOR` | On |
| The TurnPanel account's device token, as a file (§4) | `TURNPANEL_ACCOUNT_DEVICE_TOKEN_FILE` | None: connected with the device flow |
| The tunnel on or off (reaching.md §4) | `TURNPANEL_TUNNEL` | None: an admin turns it on in Settings |
| The tunnel's licence, as a file (reaching.md §4) | `TURNPANEL_TUNNEL_LICENCE_FILE` | None: fetched through the account |
| The ways people sign in (identity.md §3): a list of `password`, `code`, `passkey`, `turnpanel` (a comma list in the variable, an array in the config file). Configuration only; a list that names only `turnpanel` while the same configuration turns air-gapped mode on or Sign in with TurnPanel off doesn't load | `TURNPANEL_SIGN_IN_METHODS` | All four |
| How email is sent (notifications.md §3): `smtp`, or `turnpanel` for the TurnPanel add-on's mail bridge (addon.md §9a). Configuration only | `TURNPANEL_MAIL_TRANSPORT` | `smtp` |
| Whether people work on the host itself: Computer and local spaces, and host folders shared into spaces (space-runtime.md §8, "Closing the host"). Off, none of them is reachable and every new space runs in a sandbox. Configuration only; TurnPanel Cloud turns it off | `TURNPANEL_HOST_ACCESS` | On |
| Whether organization admins may have a Director (director.md §1). Off stops every Director and keeps their data; it has no effect while the host is closed | `TURNPANEL_DIRECTOR` | On |
| Hosts spaces may reach in air-gapped mode; private addresses spaces may reach | `TURNPANEL_INTERNAL_ALLOW`, `TURNPANEL_ALLOWED_ADDRESSES` | None |
| Air-gapped mode | `TURNPANEL_AIR_GAP` | Off |
| A local TurnPanel add-on binary, for development (addon.md §2) | `TURNPANEL_ADDON_PATH` | None: the signed add-on is downloaded in official builds, and a build from source has none |
| Let an official build run that unsigned binary | `TURNPANEL_ADDON_UNSIGNED` (`allow` or `refuse`) | `refuse` |
| Telemetry | `TURNPANEL_TELEMETRY` | Off |
| A collector of your own for telemetry (§5) | `TURNPANEL_TELEMETRY_COLLECTOR` (a URL) | None: official builds deliver through the add-on |
| Link telemetry to the connected account (§5) | `TURNPANEL_TELEMETRY_LINK` | Off |
| Where the build keeps what it carries beside the server, such as the bundled add-on in `addon/` (addon.md §2) | `TURNPANEL_RESOURCES_DIR` | The install prefix of a packaged build (the folder holding `server/` and `bin/`); none from source |
| Outside endpoints | §2 | §2 |

Secret values are accepted only through `…_FILE` variables pointing at a file, never as plain environment values.

**Managed secrets by file** (decided 2026-11-11, for TurnPanel Cloud, whose fleet agent writes them, cloud.md §11): `account_device_token_file` and `tunnel_licence_file` name files holding the organization secrets `account.device_token` and `tunnel.licence`. Being paths, they can be set in the config file as well as the environment. Set, the file wins over the stored secret, is read again on each use (so a rotated token takes effect without a restart) and nothing of it is copied into the directory. One module (`apps/server/src/secrets/managed-secrets.ts`) knows which secret each file replaces; the account connection and the tunnel ask it before the stored secret. A missing or empty file is a secret not given yet, not an error at start.

## 2. Every outside call

Every call core makes to anything outside the organization's own nodes goes through **one module** (`packages/config/endpoints.ts`), with a documented default and an off switch. Core holds **no TurnPanel host name at all**, not even in that module: everything that talks to TurnPanel's own services (the account, hosted models, TurnPanel's web search, the tunnel, the default marketplace) is the TurnPanel add-on's, reached over a local socket (addon.md). The add-on's manifest address and signing keys (`ADDON_PUBLIC_KEYS`), the releases base (`setReleasesBase`, from which the update channel, the base image address and by default the add-on's address follow) and the base image signing keys (`BASE_IMAGE_PUBLIC_KEYS`) are set by official builds at build time through the generated official-build module (addon.md §2.1); a build from source sets none of them. The releases base is an R2 bucket reached through a host name that comes from repository variables at release time (distribution.md §4.1). `scripts/check-repo.mjs` fails on a TurnPanel host anywhere in the repository except `docs/specs/addon.md`, the repository guidance and the v1 importer's knowledge of v1's formats.

| Call | Default endpoint | Off switch | Needs the account |
|---|---|---|---|
| Update checks and downloads | The release bucket's channel files (`updates`: `<releases base>/desktop/<channel>.json` for the desktop app; `serverUpdates`: `<releases base>/server/<channel>.json` for a Linux server, distribution.md §4.2; both set by official builds only, none in a build from source), `ghcr.io` for the container image | `TURNPANEL_UPDATE_CHECKS=off` | No |
| Space base image (first run and updates) | The release bucket (`baseImage`: `<releases base>/base-images`, set by official builds only); a build from source takes the image from a file | None while regular spaces are used; air-gapped installs import the file instead | No |
| Model catalogue and downloads | Hugging Face | Per download | No |
| Harness installs (Claude Code, Codex…) | npm, vendors' installers | Per space (environment file) | No |
| The newest release of a harness and its ACP package, for npm installs, upgrades and explicit update checks (harnesses.md §6) | `registry.npmjs.org/<package>/latest` (`npmRegistry`), at most once per package every 10 minutes | Air-gapped mode; such spaces keep what they have, and new installs take the pins | No |
| Extension marketplace | The default one through the add-on (addon.md §8); a custom URL directly | `TURNPANEL_MARKETPLACE=off`, or a custom URL | To publish |
| Problem reports sent to support | Through the add-on in official builds (addon.md §9); none in a build from source unless `TURNPANEL_SUPPORT_REPORTS` is a URL | Off by default; `TURNPANEL_SUPPORT_REPORTS=off`; always off in air-gapped mode | No |
| Telemetry | Through the add-on in official builds (§5, addon.md §9), or `TURNPANEL_TELEMETRY_COLLECTOR` | Off by default | No |
| The TurnPanel add-on's manifest and binary (addon.md §2) | Set by official builds only (`addonManifest`); none in a build from source | Air-gapped mode; `addon_path` replaces it in development | No |
| Account connection, hosted models, TurnPanel web search, the tunnel, the mail bridge | Not core's: the add-on makes these calls (addon.md §4 to §7, §9a) | Disconnect the account; `mail_transport = smtp`; air-gapped mode stops the add-on | Yes |
| Integrations, bring-your-own providers | The provider | Remove the connection or key | No |
| Gemini voice agent (voice.md §4) | Google's Gemini Live socket (`geminiLive`) | Dormant. Product voice never opens this socket or reads a key. Air gap also blocks the endpoint. | No |
| Let's Encrypt | `acme-v02.api.letsencrypt.org` | HTTPS mode | No |
| A person's GitHub sign-in (secrets.md §6) | `api.github.com` (who a token belongs to) | Air-gapped mode | No |
| Claude Code's models for the model picker (harnesses.md §3, Models) | `api.anthropic.com/v1/models` (`claudeModels`), with the person's kept Claude Code sign-in, at most once per 10 minutes per person | Air-gapped mode; the curated list is used instead | No |
| A person's Claude Code limits for the Usage widget (harnesses.md §9) | `api.anthropic.com/api/oauth/usage` (`claudeUsage`), with the person's kept Claude Code sign-in | Air-gapped mode; Claude Code's own CLI is asked instead | No |
| A person's Antigravity limits for the Usage widget (harnesses.md §9) | Google's quota service, `aicode.googleapis.com` (`antigravityQuota`, the gRPC method agy itself calls), with the person's kept Antigravity sign-in | Air-gapped mode; no limits are shown | No |
| The email of a person's Claude account, for the Tools page and the Usage widget (harnesses.md §6, "Account email") | `api.anthropic.com/api/oauth/profile` (`claudeProfile`), with the person's kept Claude Code sign-in, once per sign-in | Air-gapped mode; no email is shown | No |
| The same email when the profile refuses the sign-in (a `setup-token` only grants inference) | `api.anthropic.com/api/claude_cli/bootstrap` (`claudeBootstrap`), the call Claude Code makes at start-up, with the person's kept Claude Code sign-in, once per sign-in | Air-gapped mode; no email is shown | No |
| DNS-01 challenges at Cloudflare | `api.cloudflare.com` | Remove the API token, or HTTPS mode | No |
| Chrome for Testing for the browser of spaces on the host, once per pinned version (browser.md §1) | `storage.googleapis.com/chrome-for-testing-public` (`chromeForTesting`), the pinned archive checked against its SHA-256 | `TURNPANEL_BROWSER_DOWNLOAD=off`, or `TURNPANEL_SUPER_SPACE_BROWSER`; air-gapped mode. A Chromium found on the computer is used instead | No |
| An app's npm dependencies, when one is installed (apps.md §4) | `registry.npmjs.org` | Air-gapped mode; apps then build only with what they bundle themselves | No |

Calls that harnesses and programs in a space make go through the space's egress proxy and network policy (vm-networking.md §3), not through this module; this module covers TurnPanel's own calls.

## 3. Environment and secrets in a space

Space and personal environment variables are specified in secrets.md §2. They are separate from server configuration: nothing in a space can read or change server settings.

## 4. The TurnPanel account connection (client side)

- **Optional.** Never needed to install, sign in or use the organization.
- **Through the add-on.** Every call below is the add-on's (addon.md §4); core keeps the rules. Without the add-on the page says "This needs the TurnPanel add-on, which comes with TurnPanel's official builds." in place of Connect, and every feature reports `addon_missing` (addon.md §9).
- **Connecting:** an organization admin, in Settings → Account (or `turnpanel account connect`), using TurnPanel's device flow through the add-on (`/v1/account/device/start` and `/poll`). The token is an organization secret (`account.device_token`), broker-only, sent to the add-on on each call that needs it.
- **Connected by the deployment** (decided 2026-11-11): with `account_device_token_file` (§1) the organization is connected for as long as the file holds a token. The readout and its refresh work as after the device flow, kept in memory rather than the directory since the file decides, and read again at each start; `account.get` says `managed: true`, Settings → Account has no Disconnect, and `account.connect` and `account.disconnect` (and their CLI commands) are refused with `conflict` naming the setting.
- **What it unlocks**, read through the add-on (`GET /v1/account`) and refreshed every 10 minutes and on demand:

  | Feature | Readout key | Spec |
  |---|---|---|
  | TurnPanel-hosted models | `features.hostedModels` | models.md §6 |
  | Web search | `features.webSearch` | web.md §2 |
  | The tunnel add-on (Pro) | `features.tunnel` | reaching.md §4 |
  | Account-linked telemetry | `features.telemetryLink` | §5 |

  Each feature has `available` and, when not, a `reason` (`pro_required`, `not_configured`, `limit_reached`, `not_connected`, `reconnect_needed`, `unreachable`, `air_gap`, `addon_missing`) shown in plain words. Nothing else in the product branches on the account.
- **Admins decide use:** which spaces may use hosted models and web search, and the monthly spend limit (`PUT /v1/account/hosted-limit` through the add-on). Usage (`GET /v1/account/usage`) is for the Account page; the account module reads both, though no page shows them yet.
- **Disconnecting** stops every feature at once and deletes the token, after asking the add-on to revoke it.
- **Offline:** if TurnPanel's services or the add-on can't be reached, features keep their last readout for 24 hours, then report `unreachable` until they can be again. Nothing else is affected.

## 5. Telemetry

- **Off by default.** Turned on by an admin in the setup wizard or Settings → Privacy, with a plain description of what's sent.
- **In setup** (screens.md §3) it is optional, on the last page: a switch that shows the organization's current setting, so nothing is preselected and an earlier choice stands. Only using the switch changes it. It is unavailable while the server's configuration manages the setting, in air-gapped mode or with `DO_NOT_TRACK`, and turning it on waits until the page knows whether batches would be linked to the account. While telemetry is off, nothing is counted or queued.
- **Turning it off drops what is waiting.** Events queued and not yet sent are discarded, so turning it on again, even moments later, sends none of them. Turning air-gapped mode on or off does the same. Every node checks the organization's stored choice before it queues and before each batch, besides its own running configuration, so a node other than the one that made the change stops and drops its queue once the change has replicated. A batch already on its way can't be recalled. A node that started with telemetry off starts sending only after its next start.
- **Per node.** Each node sends for itself, under its own installation id. The size buckets count the organization; `workspace.harnesses` lists only the harnesses installed in spaces that node hosts. Spaces on other nodes are not looked at.
- **Preview** (`settings.telemetryPreview`): the organization details as they are now, the events that follow actions with what their properties hold, the build sent with every batch, where batches go and whether they are linked. It never shows the account token and sends nothing.
- **Public:** the code and the full event list are in the repository (`TELEMETRY.md`); Settings shows the actual payloads that would be sent. The workspace facts (`workspace.started`, `.size`, `.harnesses`) go when the server starts and once a day while it runs, so a server that stays up still counts as active (decided 2026-11-13; before, only at start). Turning telemetry on doesn't send them at once: they follow at the next start or daily report, and wherever it can be turned on says so.
- **Official builds only:** events go to TurnPanel through the add-on (addon.md §9), so core names no collector. A build from source or a fork has no add-on and sends nothing; anyone can set their own collector with `telemetry_collector` (a URL), which core posts to directly in the same shape.
- **Never content:** no prompts, transcripts, file contents, secrets, names, email addresses, queries or URLs. Only product events and counts.
- **Linked to the account** only when the account is connected, the readout's `telemetryLink` is available, and `telemetry_link` is on (deployment configuration for now; no page sets it yet). A deployment's own collector never receives the account token.
- `DO_NOT_TRACK=1` and air-gapped mode always turn it off.

## 6. Air-gapped mode

For organizations that must make no outside calls. Turned on in the setup wizard, Settings, or `TURNPANEL_AIR_GAP=on`; turning it on is audited and shown on every admin's Health page.

**In air-gapped mode:**
- every call in §2 is off, the TurnPanel add-on is stopped and never started, and the account connection, hosted models, web search, the marketplace and telemetry are unavailable;
- **pi with local models is the only harness**; subscription harnesses and online providers aren't offered, and existing jobs on them can be read but not continued;
- spaces' egress policy is forced to **none** for outside hosts: only `turnpanel.internal`, the cluster model endpoint and hosts on an admin's internal allow list (a company Git server, a package mirror) are reachable;
- updates, models, base images, harnesses and extensions are installed **from files** (an offline bundle per release, and model files imported by path);
- registry tools that need the outside answer `unavailable_in_air_gap` (api.md §8), and are not listed to harnesses.

Leaving air-gapped mode needs an organization admin and a second confirmation, and is audited. `settings.airGap` turns it on in one call; leaving answers `conflict` (`details.needsConfirmation`) until it is called again with `confirm: true`. Turning it on stops the tunnel and the TurnPanel add-on, ends the egress proxy's open connections so each client is decided again, and every later outside call answers `unavailable_in_air_gap`. A mode set by `TURNPANEL_AIR_GAP` or the config file can't be changed from the UI.

## 7. Audit

`workspace.setting_changed` (key, old and new value, redacted when secret, and whether it came from the UI or the server's configuration at startup), `account_connection.changed`, `telemetry.changed` and `air_gap.changed` (audit.md §3).

The native GitHub wrapper serializes its dependency-free member-environment reader from `packages/config/src/github-command.ts`; the executable uses that reader in the guest. Its credential delivery address is the existing job/run server URL. GitHub API validation and repository checks use `githubApi`, including its configured Enterprise host and off/air-gap policy.

### GitHub CLI sign-in (ticket #168)

`TURNPANEL_GITHUB_HOST` (`github_host`, default `github.com`) is the deployment's GitHub/Enterprise host. `TURNPANEL_GITHUB_BINARY` (`github_binary`) overrides the bundled `bin/gh`; source builds use `gh` on PATH. `githubOAuth` and `githubApi` derive their addresses from this host, with the standard Enterprise `/api/v3` path. The managed CLI is launched only after the config module permits the endpoint. Its environment is built in `packages/config`: a private home/config folder, no ambient auth tokens, disabled update checks and telemetry. Air-gap refuses login/refresh and kills pending sign-ins when their status is checked or the server closes. There is no OAuth client ID setting: the actual `gh auth login` owns that protocol. Runtime calls never download gh; releases bundle the checksum-pinned CLI and licence.

### Desktop automation

Desktop preparation installs the bundled TurnPanel driver into the member profile. No external checkout, provider or model configuration is used. Existing network and package cache rules apply.
