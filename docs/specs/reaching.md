# Reaching the organization

How people and clients reach an organization: listeners, HTTPS, the front door, reverse proxies, and the tunnel add-on.

## 1. Listeners

| Listener | Where | Treated as |
|---|---|---|
| **Direct** | TCP, default port 7337, on the addresses the admin chooses (loopback only by default on desktops and in the Linux user service; all interfaces by default in the Linux system service and inside the Docker container) | Loopback is local; private addresses are the local network, as are Tailscale's (`100.64.0.0/10`, and `fd7a:115c:a1e0::/48` inside `fc00::/7`), so a tailnet works like a home network; anything else is outside |
| **Proxy** | A Unix socket on macOS and Linux, a loopback port on Windows, or a port published only to the Docker network | **Always outside.** The only listener where `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` are read |
| **Internal** | One per space, reached through its gvproxy | Job and run tokens only (vm-networking.md §2) |
| **Node link** | TCP with mutual TLS (cluster.md §4) | Other nodes only |

"From outside" decides sign-in strength (identity.md §3). A request is never treated as local because of a header.

The [Docker Compose example](../../packaging/docker/compose.yaml) publishes the direct listener on the host's loopback address, `127.0.0.1:7337`.

**No direct listener** (`direct_listener = false`, default on; decided 2026-11-11 for TurnPanel Cloud, cloud.md §11): nothing listens on `listen` at all, so the server is reached only through the proxy listener (the tunnel, a web server in front) and the host commands through the admin socket (cli.md §3), which `turnpanel status --json` and `turnpanel doctor --json` use. The public address (§3.1) then never falls back to the machine's own address: it is your domain or the tunnel's, or loopback that answers nothing, which isn't an origin sign-in accepts. The server prints no setup link while that is all it has, and says to run `turnpanel setup` instead. The node link and a space's internal listener are not affected; set `cluster_listen` to a loopback address on a machine that is never part of a cluster.

**Trusted proxies** are for a reverse proxy that can only reach the direct listener over TCP (another host): an explicit list of addresses allowed to supply forwarded headers, with presets (nginx, Caddy, Traefik, Cloudflare Tunnel, the Docker network). Default: none. A trusted proxy on this machine itself (a loopback address, such as the UI's development server, which `npm run dev` trusts) stands in for the browser: the forwarded browser address is classified as if it had connected directly, so a phone on the network is the local network and only a browser on this computer is local. That never widens anything, since the proxy's own connection is already local; a trusted proxy on another host makes every request outside, as before.

## 2. HTTPS

Personal keeps its direct listener on HTTP for the desktop shell. It ignores saved direct HTTPS and public domain settings at startup. Personal remote access uses the address assigned by the TurnPanel tunnel; adding a custom tunnel domain is available on Server Edition and Cloud.

The setup wizard and Organization settings offer what fits the machine, best first, and say which is in use:

1. **Your own domain, certificate obtained by TurnPanel.** (Changing the HTTPS setting in the UI restarts the certificate provider on the same port; a certificate that can't be obtained or read is refused before anything switches, and the old setting stays.) A built-in ACME client (a Node library, renewing in-process, on every platform):
   - **HTTP-01** when port 80 reaches the front door;
   - **DNS-01** with a DNS provider API token (Cloudflare, Route 53 and a few others), which also allows a wildcard certificate.
   Certificates live in `<data>/node/tls/` and renew 30 days before expiry, with a notification on failure.
   **With Caddy in front** (`caddy_admin`, which the Linux installer sets; decided 2026-10-30, after a server whose service user couldn't open port 80 switched 7337 to HTTPS with no certificate and locked its admin out): the same setting is served by Caddy instead (`reaching/caddy.ts`). TurnPanel loads Caddy's whole configuration through Caddy's admin socket: the domain from `public_url`, forwarded to the proxy listener (so it is all "from outside", §1), with the ACME email. Caddy gets and renews the certificate on ports 80 and 443, and the direct listener stays plain HTTP. A Caddy that isn't answering or refuses the site is refused before anything switches. Every minute TurnPanel checks that Caddy still has the site (giving it again if not) and whether it serves a certificate for the domain, which the HTTPS status shows; moving the setting away gives Caddy an empty site. **Port 80 always answers with TurnPanel** (decided 2026-10-30, after a firewall that only allowed the web blocked the setup link on 7337): with no domain, TurnPanel gives Caddy a site that forwards port 80 for any address to the proxy listener (mode "off" with Caddy configured), and the local address in links becomes `http://<this machine's address>` with no port, so the setup link the installer prints needs only port 80. With a domain, port 80 sends the domain to HTTPS and any other name still reaches TurnPanel. Both `http://<address>` and the plain direct address count as the organization's own origins. A new domain's missing certificate isn't reported as a problem for its first 3 minutes; the status note says the certificate is being got instead. At boot Caddy may start after TurnPanel, so until Caddy has taken the site once TurnPanel tries again every 5 seconds; a change made in settings is still refused when Caddy can't take it. The domain form shows this machine's public addresses (`settings.get` `https.addresses`, empty behind NAT) as the DNS record's value, and links to `/help/domain`, a step-by-step page for the A record, the ports and checking it. On Linux, Caddy runs as `turnpanel-web` in the `turnpanel` group, with only `CAP_NET_BIND_SERVICE`; its admin socket is `/run/turnpanel-web/admin.sock` and the proxy socket `/run/turnpanel/proxy.sock`, both 0660 (`proxy_socket_mode`). When it sets Caddy up, the installer also opens ports 80 and 443 in ufw or firewalld if either is on (decided 2026-10-30, after a cloud image whose ufw allowed only SSH left the printed setup link timing out); a provider's own firewall outside the machine is left to the person, and the installer says so under the link.
2. **Tailscale,** when detected: `tailscale cert` for the machine's `*.ts.net` name.
3. **Your own certificate** (imported), or a reverse proxy in front (§1).
4. **Plain HTTP on the local network:** allowed and labelled, with its costs stated: not encrypted (passwords cross the network readable), no passkeys, shorter sessions.

## 3. The front door

- In a cluster, **one node is the public front door** (proposal 17.7): it serves the web UI to the outside and forwards to other nodes. Other nodes stay internal. It is also the preferred primary (cluster.md §3).
- **Its name is the passkey domain.** With your own domain: `turnpanel.yourcompany.com`, one certificate. Nodes don't need public names; a wildcard certificate is needed only to address each node publicly.
- **Failover of public access:**
  - with the tunnel (§4), it moves to the new primary automatically;
  - with your own domain, public access moves only if TurnPanel can update DNS (a DNS provider API token is configured); otherwise it returns when the node does, and local access is unaffected.

### 3.1 The public address

One owner (`reaching/public-address.ts`) answers "where do people reach this organization", and every place that hands out an address of the system uses it, decided 2026-10-28:

An organization admin can choose a primary address when several are available. The choice takes effect immediately while it remains available. Otherwise, the server uses the first available address in this order:

1. **Your own domain** when one is set (`public_url`, which the HTTPS settings write): `https://turnpanel.example.org`. Turning HTTPS off in Settings removes its saved domain. A deployment can still set `public_url` for a reverse proxy.
2. **An active tunnel custom domain**, then the tunnel address while the tunnel is enabled (connected or reconnecting): `https://<name>.<tunnel domain>`.
3. **Otherwise the local address**: the direct listener as this machine's people reach it (its local network address when it listens on every interface, else the address it listens on).

- **What uses it:** invitation links, password and set-password links (the admin command and the v1 importer included), the setup link the server prints, notification links (push and email), integration OAuth callbacks, automation webhook addresses, MCP addresses (Keys and MCP, a space's Keys and secrets, Copy MCP address on the rail and the space menu, the `claude mcp add` and `mcpServers` snippets) and copied links to jobs.
- **What doesn't:** the address a space's own jobs use to reach the server (it stays internal), and the sign-in origin check, which accepts every address the organization answers on (identity.md §3.1).
- **In the UI:** `reaching.address` (any signed-in person) answers `{ url, source, options: [{ url, source }] }` (`source` is `domain`, `tunnel` or `local`), and the UI uses it rather than the address in the browser's bar, so an address copied on the local network works from outside. Remote access shows the address in use and lets organization admins choose from the available addresses with `reaching.setAddress`.
- **When it changes** (the tunnel turned on or off, a domain set), links already sent keep the address they were made with. A new integration OAuth sign-in uses `<public address>/oauth/callback/<connectionId>`. TurnPanel replaces a dynamic registration or metadata client tied to the old address when sign-in starts again. For a client registered beforehand, add the current callback URL with the provider.

## 4. The tunnel

When the organization moves to another machine, its tunnel licence moves with it and the address follows (migration.md §6.4); between different licences the broker transfers the name (§8 there).

- **What:** the TurnPanel add-on (addon.md §7) connects outbound to TurnPanel's tunnel service and forwards an HTTPS address on the tunnel domain to the front door's proxy listener. The optional remote-access add-on is $8/month for three machines, plus $2/month per additional machine for Personal and self-hosted Server Edition, through the account connection (config-and-air-gap.md §4). Cloud computers include their own managed tunnel in the machine price. Previously issued free account licences remain usable. There is no separate tunnel program: the add-on manager fetches and checks the one add-on (addon.md §2).
- **The address** (added 2026-11-12): an admin picks a name in Settings, Remote access. The card suggests one from the organization's name, checks it as they type (`tunnel.checkName`, which fetches the account's licence if there is none yet), and claims it (`tunnel.claim`, which turns the tunnel on). Once there is one, Change (`tunnel.rename`: the old address stops working at once; decided 2026-11-20, it is then held for 60 days, when only this licence may claim it again, so a new holder never inherits its bookmarks, webhooks or sign-in callbacks. Releasing, renaming and ending remote access all hold it; moving an address between licences, migration.md §8, holds nothing) and Release (`tunnel.release`, which turns the tunnel off) sit beside Copy and Open. A licence holds one name; claims and renames are limited to ten a day. The tool calls are the audit record. Core never spells the tunnel's domain: the add-on's answers carry the hostname.
- **Core's part** (`reaching/tunnel.ts`): `tunnel.enable` gets the licence through the add-on (`POST /v1/tunnel/licence`, the installation's licence, keyed by the stable workspace id, so independent machines have separate addresses) and keeps it as the organization secret `tunnel.licence`; core then calls `POST /v1/tunnel/start` with the licence and the proxy listener (`unix:<path>` or `tcp:<host>:<port>`) only on the current front door, and `POST /v1/tunnel/stop` everywhere else and on `tunnel.disable`. It polls `GET /v1/tunnel/status` every 5 seconds, audits `tunnel.connected` and `tunnel.disconnected` when the state changes, and starts the tunnel again when a restarted add-on reports it off. The proxy listener always runs (default `<data>/node/proxy.sock`, a loopback port on Windows) so the tunnel can be turned on without a restart.
- **Set by the deployment** (decided 2026-11-11, cloud.md §11): `tunnel = true` or `false` turns it on or off with the switch read-only (`tunnel.status` says `managed: true`, `tunnel.enable` and `tunnel.disable` are refused with `conflict`), and `tunnel_licence_file` gives the licence (config-and-air-gap.md §1), so none is fetched and none is stored, and the account's plan isn't asked. Turned on by the configuration without a licence file, the licence is fetched through the account when the tunnel first starts, and tried again at each poll until it comes.
- **Without the add-on** (a build from source), `tunnel.status` says "This needs the TurnPanel add-on, which comes with TurnPanel's official builds." and the Reaching settings show that line in place of the switch (addon.md §9). Air-gapped mode stops it.
- **Failover:** when another node becomes primary, it starts the tunnel through its own add-on, and the tunnel service moves the address to it.
- **Your own domain on the tunnel** (added 2026-11-12): under the tunnel card, Use your own domain adds a domain (`tunnel.domains.add`), shows the DNS records to set (a CNAME to the tunnel's address, a TXT record that proves the domain is the organization's, and any TXT the certificate needs; decided 2026-11-20, a paid domain stays pending until the proof is seen, so a domain someone else left pointing at the tunnel can't be taken over) and a Pay link to TurnPanel's site ($1 a month a domain; the link comes from the add-on), and Remove (`tunnel.domains.remove`). TurnPanel's tunnel service serves it once it is paid for and Cloudflare has issued its certificate; core reads which domains are active through the add-on every minute while the tunnel is connected and keeps them: they are allowed origins, passkey hosts and candidates for the primary address (§3.1). Removing one immediately takes it out of the list. A Cloud computer can have them too. Unlike `public_url`, nothing about HTTPS changes on the machine: TLS ends at the tunnel service.
- **Keeping the address:** each installation keeps its address until released or removed, or the remote-access entitlement ends. The account billing page lists machine slots, offers $2/month additional slots, and can remove a machine and release its address.
- Everything through the tunnel arrives on the proxy listener, so it is "from outside" with no special case.

## 5. Bring your own

Tailscale, ZeroTier, a company VPN, a reverse proxy, Cloudflare Tunnel: documented with a short guide each. The listener rules and trusted proxies make each safe without any TurnPanel service.

## 6. Previews and webhooks

- Port previews are served under the front door (vm-networking.md §5), authenticated.
- Automation webhooks are `<public address>/hooks/<spaceId>/<automationId>` (§3.1, automations.md §3), reachable only where the front door is.

The remote-access subscription has its own entitlement, separate from account plan names. `features.tunnel.reason = subscription_required` blocks new licence requests and stops an already running account-managed relay on the next tunnel poll after the account refresh. The Remote access card connects the account in place first if needed, then opens the account service's HTTPS `purchaseUrl` and offers an explicit account refresh after checkout. Cloud's deployment-provided licence bypasses this account entitlement. Local data and other account features are unchanged.
