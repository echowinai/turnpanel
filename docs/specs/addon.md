# The TurnPanel add-on

Decided 2026-10-26: everything that talks to TurnPanel's own services lives in one closed-source program, the **TurnPanel add-on**, which official builds bundle. Core TurnPanel holds no TurnPanel host name and makes no call to TurnPanel's services. A build from source, or an organization without the add-on, is a complete product with these features absent and saying why. This document is the contract between core and the add-on: what core calls and what it expects back.

## 1. What the add-on provides

| Feature | Provided as |
|---|---|
| The TurnPanel account connection (device link, plan, feature readout) | Add-on `account.*` (§4) |
| TurnPanel-hosted models (`hosted/<id>`) | Add-on `hosted.*` (§5) |
| TurnPanel web search | Add-on `web.search` (§6) |
| The tunnel (a public address for the organization), its licence | Add-on `tunnel.*` (§7) |
| The extension marketplace's default address | Add-on `marketplace.*` (§8); a custom marketplace URL still works without it |
| Sending telemetry to TurnPanel | Add-on `telemetry.*` (§9); core still decides what is sent and whether |
| Sending problem reports to TurnPanel support | Add-on `support.*` (§9); a custom `support_reports` URL still works without it |
| Sending the organization's email through TurnPanel (the mail bridge, for TurnPanel Cloud) | Add-on `mail.*` (§9a), used only with `mail_transport = turnpanel`; SMTP still works without it |

What stays in core: the secret store (the account token and tunnel licence stay organization secrets, broker-only), the broker and audit, the model gateway and its `hosted/` route (it forwards to the add-on), the Account page and the readouts' wording, air-gapped mode, bring-your-own providers and search, update checks (GitHub), base images.

## 2. Getting the add-on

- **Official builds** set, at build time, the add-on's manifest address and its signing keys (`ADDON_PUBLIC_KEYS`). A build from source sets neither, so it never downloads anything. How a release sets them is §2.1.
- **The bundled copy:** official artifacts (the desktop app, the server tarball, the container image) carry one signed copy of the add-on for their platform, at the version the release pinned, as `addon/turnpanel-addon[.exe]` beside `addon/manifest.json` (the manifest for that copy, in the shape below) in the build's resources folder. On start, when `<data>/node/addon/` has no binary or an older one, the manager checks the bundled manifest's signature and the bundled binary's hash exactly as for a download and installs it as if it had been downloaded. So the first start needs no network, and an offline node always has a working add-on. A bundled copy that fails its check is ignored and Health says so. Daily updates from the manifest address then keep it current between core releases.
- The **add-on manager** (core, every node) downloads `<manifest base>/<os>-<arch>.json` (name, version, download address, SHA-256, key id, Ed25519 signature over `<version>:<sha256>`), checks the signature and the bytes' hash, and keeps the binary in `<data>/node/addon/`. It checks for a newer version daily and on start; a new version replaces the old one between requests (start the new, then stop the old).
  - `<os>-<arch>` uses Node's names: `darwin`, `linux` or `win32`, then `arm64` or `x64` (so `darwin-arm64.json`).
  - The manifest is JSON: `{ name, version, url, sha256, size?, keyId, signature }`. `sha256` is lowercase hex; `signature` is base64 of the Ed25519 signature over the UTF-8 bytes of `<version>:<sha256>`. Each key in `ADDON_PUBLIC_KEYS` is `{ keyId, publicKey }`, the public key as 32 raw bytes in base64 or an SPKI PEM.
  - The binary is kept as `<data>/node/addon/turnpanel-addon-<version>` (`.exe` on Windows), so a new version can be downloaded while the old one runs; the old file is deleted after the swap. `installed.json` beside it records the version in use, so a node that is offline at start runs the binary it checked earlier.
  - A manifest or binary that can't be fetched is tried again after 10 minutes; one whose signature or hash is wrong is never kept.
- **Development:** `pnpm dev` looks for the add-on's Cargo project beside this repository (`../turnpanel-private/addon`, then `../turnpanel-addon`, or the folder in `TURNPANEL_ADDON_REPO`); when it is there it builds it (`cargo build`) and sets `addon_path` to the result, so local development has the real features. Without it, dev runs with no add-on. The `addon_path` setting names a local binary. It is used without a signature, and Health shows a warning while it is set. An official build refuses `addon_path` unless `addon_unsigned=allow` is also set.
- **Air-gapped mode** stops the add-on and never starts it (config-and-air-gap.md §6).

### 2.1 How a release sets it

- Core's release workflow generates `packages/config/src/official.generated.ts` from repository **variables** (they are all public values): the releases base (`TURNPANEL_RELEASES_BASE`, the R2 public address plus `/v2`, distribution.md §4.1), from which the update channel, the base image address and, unless `TURNPANEL_ADDON_MANIFEST_BASE` names another, the add-on's manifest address (`<base>/addon`) follow; the public keys (`TURNPANEL_ADDON_PUBLIC_KEYS`, JSON); the base image signing keys (`TURNPANEL_BASE_IMAGE_PUBLIC_KEYS`, the same JSON, because one Ed25519 release key signs both the add-on's manifests and the base images'); and the marketplace's signing keys. The file is git-ignored and never committed; the repository holds only `official.ts`, which loads the generated file when it exists and otherwise sets nothing. A nightly built before those variables exist carries clearly marked placeholders and is never published; a tag release fails instead. The server calls `applyOfficialBuild()` once at start, before anything reads the endpoints.
- `addon.lock.json` at the repository root pins the add-on version a release bundles. It names a version only, no address. The release workflow fetches that version's own manifest (`<manifest address>/<version>/<os>-<arch>.json`, which never changes, so a newer add-on going live doesn't change what a release bundles) and binary per platform, checks them with the public keys, and puts them in the artifact (`scripts/bundle-addon.mjs`). A beta or stable release fails if any platform's copy is missing or fails its check; a nightly bundles it too once a version is pinned.
- The private release pipeline builds and signs the add-on for macOS ARM64, Linux x86-64 and ARM64, and Windows x64. After the signed manifests are published, maintainers update `addon.lock.json` so official builds bundle the new version. Published versions are immutable. The capability list lets core and the add-on update independently.

## 3. Running and talking to it

- **Start:** `turnpanel-addon serve --socket <path> --state <dir>` (on Windows `--listen 127.0.0.1:<port>` instead of `--socket`). The manager passes a fresh random control token in the environment (`TURNPANEL_ADDON_TOKEN`), beside the host environment it was given (`PATH` and the like); every request carries `Authorization: Bearer <token>`, and the add-on refuses any other. The socket is `<data>/node/addon/addon.sock`, created by the add-on with mode 0600; during an update swap the new process is given `<data>/node/addon/addon-2.sock`, and the two names alternate from then on. The add-on must listen on exactly the path it is given (the manager removes a stale file first), and when `<data>` is too long for a Unix socket path (about 100 bytes) the manager gives a short path in the temporary folder instead. `--state` (`<data>/node/addon/state/`) is for caches only: the add-on writes no secret to disk.
- **Ready:** the manager polls `GET /v1/hello` until it answers (10 seconds at most); an add-on that exits first, or speaks another `protocol`, counts as a failed start.
- **Supervision:** one add-on process per node, restarted on exit after 1 second, then 5 seconds (three crashes in five minutes stop it, with the reason on Health, until TurnPanel restarts). A binary that won't start counts as a crash. Stdout and stderr go to `<data>/node/logs/addon.log`. On an update the old process gets no new requests and is stopped once its requests in flight finish (30 seconds at most); if the new version won't start, the old one keeps running and Health says so.
- **Protocol:** HTTP/1.1 with JSON bodies over the socket, versioned by path (`/v1/...`). Errors are `{ "code": "<api error code>", "message": "<plain words>" }` with the matching HTTP status, using the codes of api.md §8 (`unavailable`, `invalid_input`, `forbidden`, `not_found`, `rate_limited`, `conflict`), plus `account_required` (no or bad account token; HTTP 401) and `plan_required` (the plan doesn't include it; `details.feature`; HTTP 402). Core keys on `code`, never on the status.
- **Credentials per call:** the add-on keeps no account state between calls. Core sends the account token on every call that needs it as `X-TurnPanel-Account: <token>`; core keeps it as the organization secret `account.device_token` (unchanged).
- `GET /v1/hello` answers `{ name, version, protocol: 1, features: ["account","signin","hosted","web","tunnel","marketplace","telemetry","support","mail"] }`. Core checks `protocol` and uses only the features listed.

## 4. Account

| Call | Body | Answer |
|---|---|---|
| `POST /v1/account/device/start` | `{ clientName }` | `{ deviceCode, userCode, verificationUri, verificationUriComplete, intervalSeconds, expiresInSeconds }` |
| `POST /v1/account/device/poll` | `{ deviceCode, clientName? }` (TurnPanel names the device when the link completes, so the name goes with the poll) | `{ status: "pending" \| "slow_down" \| "denied" \| "expired" }` or `{ status: "connected", token }` |
| `GET /v1/account` | (token header) | `{ userId, email, plan, features: { hostedModels, webSearch, tunnel, telemetryLink }, links? }`, each `{ available, reason?, ... }` as in config-and-air-gap.md §4. `links: { account, computer }` (add-on 0.2.1 on, 2026-11-12): pages on TurnPanel's website for people to open, the account's and a Cloud computer's (or null), kept with the connection for the avatar menu (screens.md §1). `webSearch` may carry `allowance: { usedPct, resetAtUtc, limited, tier }`; other extra fields are kept as given |
| `POST /v1/account/disconnect` | (token header) | `{ ok: true }`; revokes the token with TurnPanel's account service |
| `PUT /v1/account/hosted-limit` | `{ monthlyLimitCents }` | `{ monthlyLimitCents }` |
| `GET /v1/account/usage` | (token header) | `{ period, spentCents, limitCents, byModel: [...] }` |
| `POST /v1/account/signin/start` | (token header) `{ returnTo, codeChallenge, purpose: "signin" \| "link" \| "accept_invite", workspaceName, from?: "turnpanel", loginHint?, switchAccount? }` | `{ requestId, authorizeUrl, expiresInSeconds }`. Sign in with TurnPanel (identity.md §3.1); `codeChallenge` is the base64url S256 of the verifier. `accept_invite` (decided 2026-11-11) accepts an invitation with TurnPanel (identity.md §6): TurnPanel's site asks with its own words ("Join <workspace>") and it is redeemed like `signin`; `loginHint` is then the invited email, for TurnPanel's site to prefill when the person signs in or makes an account. `from` is `turnpanel` when TurnPanel's own site started it, passed on unchanged so it can leave out its consent card for a TurnPanel Cloud computer's members (cloud.md §5.2). `switchAccount: true` asks TurnPanel's site to let the person choose another account before the consent card (the invitation page's Switch account, after an account with another email). The add-on forwards all of them unchanged; the optional ones may be left out |
| `POST /v1/account/signin/redeem` | (token header) `{ requestId, code, codeVerifier }` | `{ userId, email, name }`, the TurnPanel account that approved. A wrong, used or expired code, or a request made with another organization's token, answers `forbidden` |

Core keeps its rules: only organization admins connect, the readout refreshes every 10 minutes and is kept 24 hours when the add-on or TurnPanel's services are unreachable, disconnecting deletes the secret (after asking the add-on to revoke it; the secret is deleted even when that fails). Any account call answering `account_required` means the token no longer works: core shows every feature as `reconnect_needed` until an admin connects again.

## 5. Hosted models

- `GET /v1/hosted/models` (token header) answers `{ data: [{ id, name, contextLength, capabilities, pricing }] }`, with `capabilities` as `{ vision, tools, reasoning }` booleans.
- `POST /v1/hosted/chat/completions` (token header) is OpenAI-compatible, including `stream: true` (server-sent events passed through as they arrive, `content-type: text/event-stream`) and tool calls. Core sends `model` as the bare hosted id (without `hosted/`) and, for streams, `stream_options: { include_usage: true }`. Usage comes back in the usual `usage` field and is recorded by core as `hosted_model.used`. Errors are the protocol's JSON errors (§3), never a stream.
- `POST /v1/hosted/embeddings` likewise, when the account offers an embedding model.
- The model gateway routes `hosted/<id>` here; which spaces may use hosted models stays core's setting (`settings.hostedModels.allowedSpaces`).

## 6. Web search

`POST /v1/web/search` (token header) with `{ query, maxResults, freshness?, site? }` (`freshness` is `day`, `week` or `month`; left out for any time) answers `{ results: [{ title, url, snippet, published? }], answer? }`. When the account's allowance is used up it answers `rate_limited` with `details.resetAtUtc`, which core turns into `quota_exceeded`. Core's `web.search` treats it as the provider `turnpanel` (web.md §2); results are outside content as before.

## 7. Tunnel

| Call | Body | Answer |
|---|---|---|
| `POST /v1/tunnel/licence` | (token header) `{ machineId, machineName? }` | `{ licence, hostname }`: the installation's licence, fetched under the account's remote-access allowance ($8/month for three machines, $2/month per additional machine; existing free licences are preserved), and its address, `null` before a name is claimed; core stores the licence as the organization secret `tunnel.licence` |
| `POST /v1/tunnel/start` | `{ licence, forward, deviceId?, deviceName? }` (`forward` is `unix:<path>` or `tcp:<host>:<port>`, the front door's proxy listener; `deviceId` is 1 to 64 of `[A-Za-z0-9_.:-]`, `deviceName` at most 64 characters) | `{ ok: true }`, returns at once; connecting continues in the background |
| `POST /v1/tunnel/stop` | `{}` | `{ ok: true }` |
| `GET /v1/tunnel/status` | | `{ state: "off" \| "connecting" \| "connected" \| "error", address? (the bare hostname, no scheme), lastError?, since }` |
| `POST /v1/tunnel/address` | `{ licence }` | `{ address: { name, hostname } \| null }`: the name the licence holds (feature `tunnel-address`, add-on 0.2.2 on, like the four below) |
| `POST /v1/tunnel/address/check` | `{ licence, name }` | `{ name, hostname, available, reason? }`: whether the name is free for this licence (its own name reads as free) |
| `POST /v1/tunnel/address/claim` | `{ licence, name }` | `{ address }`: claims the name; a licence that already holds one gets that one back. `conflict` (`details.reason: "subdomain_taken"`), `invalid_input`, `rate_limited` (ten claims and renames a day) |
| `POST /v1/tunnel/address/rename` | `{ licence, name }` | `{ address }`: the old name stops working at once and is held for this licence for 60 days (reaching.md §4); a running tunnel is closed by the relay and finds the new name itself |
| `POST /v1/tunnel/domains` | `{ licence }` | `{ domains: [{ hostname, target, paid, state, records, error, createdAt }], payUrl }`: the licence's own domains (feature `tunnel-domains`, add-on 0.2.2 on). `state` is `awaiting_payment`, `pending`, `active` or `failed`; `records` are what to set in DNS (the CNAME to `target`, and any TXT the certificate needs); `payUrl` is where to pay, on TurnPanel's site, so core names no TurnPanel address |
| `POST /v1/tunnel/domains/add` | `{ licence, hostname }` | the domain, with `payUrl`. Up to five per licence; `conflict` when another licence has it. Its `records` include a TXT proof of control, and once paid it stays `pending` until that is seen |
| `POST /v1/tunnel/domains/remove` | `{ licence, hostname }` | `{ removed }`; its payment ends with it |
| `POST /v1/tunnel/address/release` | `{ licence }` | `{ ok: true }`. The name is held for this licence for 60 days. A TurnPanel Cloud licence's name can't be claimed, renamed or released here (`forbidden`) |
| `POST /v1/tunnel/transfer/offer`, `POST /v1/tunnel/transfer/accept` | migration.md §8.3 | Moving a name and its domains between licences (feature `tunnel-transfer`, decided 2026-11-13) |

- **Which machine:** core names the front door as `tp2-<node id>`, "<organization> (TurnPanel v2, <node name>)", and passes both as `deviceId` and `deviceName`, so several machines on one account each keep their own connection instead of replacing each other.
- Core starts the tunnel only on the current front door and stops it elsewhere (reaching.md §4); it polls status every 5 seconds and audits `tunnel.connected` and `tunnel.disconnected` on changes. A status of `off` while core expects the tunnel (the add-on restarted) makes core call `start` again.
- **Refusals about a name** (decided 2026-11-20): claiming or renaming to a name another licence released within 60 days is `conflict` with `details.reason: "subdomain_held"`, and `address/check` answers `available: false` with the reason in words. An address the tunnel service has suspended for abuse is `forbidden` with `details.reason: "suspended"` for its own licence's claim, rename, release and transfer, and reads as taken to everyone else. Core shows the add-on's message as it comes.

## 8. Marketplace

`GET /v1/marketplace/<path>` passes through to the marketplace's read API (search, listing, package download); core's marketplace client uses it when no custom marketplace URL is set. The paths are those of extensions.md §3: `extensions?q=<query>` (JSON listings) and `extensions/<id>/<version or latest>/package` (the package bytes). A missing extension answers `not_found`. Publishing stays on the marketplace's website.

## 9. Telemetry and support reports

Core still owns what is sent and whether (config-and-air-gap.md §5, health.md §4): it builds the events, scrubs them, honours the setting, `DO_NOT_TRACK` and air-gapped mode, and shows the payloads in Settings. The add-on only delivers them.

| Call | Body | Answer |
|---|---|---|
| `POST /v1/telemetry/events` | `{ installId, build: { version, edition, os, arch }, events: [{ name, at, props }] }`, at most 500 events; carries the account token header only when account-linked telemetry is on | `{ accepted }`. A batch that can't be delivered answers `unavailable`; core keeps it and tries again later (at most 2,000 events kept, oldest dropped first) |
| `POST /v1/support/reports` | `{ report }`, the report exactly as Health built and showed it (health.md §4); carries the account token header when the account is connected | `{ id }`, the reference shown to the person ("Sent. Reference TP-1234.") |

- Without the add-on (or without the `telemetry` or `support` feature), telemetry sends nothing and says why, and "Send to TurnPanel support" is not offered unless `support_reports` names a URL of the deployment's own.
- A deployment's own collector (the `telemetry_collector` setting, a URL) or support address (`support_reports`) still goes straight from core to that URL; the add-on is only the default destination.

## 9a. The mail bridge

Decided 2026-11-11, for TurnPanel Cloud (cloud.md §10). With the setting `mail_transport = turnpanel` and `mail` in `hello`'s features, core sends the organization's email (invitations, notifications, the test email) through the add-on instead of SMTP, as the connected account (notifications.md §3).

| Call | Body | Answer |
|---|---|---|
| `POST /v1/mail/send` | (token header) `{ to: [address], subject, text, kind: "invitation" \| "notification" \| "test" \| "password_reset" \| "sign_in_code", replyTo?, html? }` | `{ id }`. A used-up allowance answers `rate_limited` with `details.resetAtUtc` and `details.kind`; a refusal `forbidden` with `details.reason`: `not_cloud` (only TurnPanel Cloud computers may send), `suppressed` (that address bounced or complained before) or `not_allowed` (any other `kind`) |

- `sign_in_code` (added 2026-11-21) is a sign-in or email confirmation code (identity.md §3.2). Core sends it only to an add-on whose `hello` lists `mail-sign-in-code`; without it codes count as not sendable, so nobody is asked for one.
- The add-on forwards the call unchanged to TurnPanel's mail service. Core sends one recipient per call, the subject on one line of at most 200 characters, plain text, an optional HTML alternative when the add-on advertises `mail-html`, and for invitations `replyTo` the inviting admin's email.
- `password_reset` (ticket #200, identity.md §6) is sent only when the add-on advertises `mail-password-reset` in `hello`'s features; until it does, Forgot password isn't offered on a bridge-only computer.
- Core turns the refusals into words: a used-up allowance names the reset time, `suppressed` names the address, `not_cloud` says to set `mail_transport` to `smtp`. The last allowance and `not_cloud` refusal are kept for Health's `workspace.mail` (health.md §1).
- Without the add-on, without the `mail` feature, without the account or in air-gapped mode, email is off and says why; nothing falls back to SMTP by itself.

## 10. Without the add-on

Each feature answers `unavailable` with a reason in plain words: "This needs the TurnPanel add-on, which comes with TurnPanel's official builds." (`accountTools.ADDON_MISSING` in `packages/api`). Readouts that carry a reason code use `addon_missing`, and `account.get` has `addon: { available, reason }`. The Account page, Reaching, Models, Web search and the marketplace show that line in place of their controls. Nothing else changes. This applies when the build or node has no add-on at all (a build from source, or `addon_path` refused); an add-on that is restarting or stopped after crashes says so instead, and the account readout is kept for its 24 hours meanwhile.

## 11. Testing

- Core tests use a fake add-on (`apps/server/src/addon/testing/fake-addon.ts`) that implements this protocol over a real socket (the mail bridge and `accept_invite` included), and a fake spawn that runs it where the manager says, to test the manager's start, crash, air-gap and update paths.
- The add-on is tested separately against this document's shapes.

### Machine allowance (2026-11-18)

Feature `tunnel-machines` (add-on 0.2.4) forwards `machineId` and the optional human-readable `machineName` on licence requests. Core uses `tp2-<workspace id>`, stable across account reconnection, moves and front-door failover. Independent workspaces get independent credentials and addresses under one account allowance. Core requires this feature for account-managed licences, so an older add-on cannot silently select a shared address. Cloud's deployment-provided licence stays managed.

The account service owns the machine allowance and atomically reserves slots before minting. One machine licence still holds one address, so name, domain, transfer and relay APIs retain their existing ownership rules. The first installation to request an existing account address adopts it once. Later installations get separate licences. A cached credential is checked with the broker before being returned; a rejected credential is replaced, while an unreachable broker never causes a replacement. Core fetches the installation credential before name/domain operations and fresh relay starts, removing the manual off/on recovery step.
