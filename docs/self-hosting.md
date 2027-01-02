# Self-hosting TurnPanel

This is the short guide for running TurnPanel on a server you control. The contracts behind it are in `docs/specs/distribution.md`, `docs/specs/reaching.md` and `docs/specs/config-and-air-gap.md`.

Two kinds of space exist. A **regular space** runs in its own virtual machine and needs KVM on the host (`/dev/kvm`). **Super Space** runs on the host itself and needs nothing special. Without KVM you still get Super Space, models, the web UI and everything else that doesn't need a VM.

## Docker

The image is `ghcr.io/echowinai/turnpanel`, for `linux/amd64` and `linux/arm64`. Everything lives in one volume, `/data`. The first start downloads the base image for regular spaces into that volume, so it happens once, not on every container start.

Start in the repository root. Keep the configuration directory outside the checkout so the encryption key stays out of Docker builds. Set this variable for either installation type and keep using the same shell:

```sh
config="$HOME/.config/turnpanel-docker"
```

**Existing installation:** Set `config` (for example, `config="/srv/turnpanel"`) to the external directory containing your original `secret.key`. If necessary, move the original file there first, preserving its owner and permissions. Skip key generation. Without the original key, stored secrets and backups cannot be read.

**New installation only:** Generate the key once, make it readable only by the container user (UID 1000), and back it up separately. Stop if any command fails.

```sh
mkdir -p "$config" &&
  (umask 077 && set -C && openssl rand -base64 32 > "$config/secret.key") &&
  sudo chown 1000 "$config/secret.key"
```

**With KVM** (regular spaces): run this from the repository root in the same shell after key setup succeeds.

```sh
docker run -d --name turnpanel --restart unless-stopped \
  --device /dev/kvm \
  --security-opt seccomp=packaging/docker/seccomp.json \
  -p 127.0.0.1:7337:7337 \
  -v turnpanel-data:/data \
  -v "$config/secret.key:/run/turnpanel/secret.key:ro" \
  -e TURNPANEL_SECRET_KEY_FILE=/run/turnpanel/secret.key \
  -e TURNPANEL_PUBLIC_URL=https://turnpanel.example.org \
  ghcr.io/echowinai/turnpanel:stable
```

**Without KVM** (Super Space only): the same command without `--device /dev/kvm` and the `--security-opt` line. Settings shows that regular spaces are unavailable and why.

### Docker Compose

To use [the Compose example](../packaging/docker/compose.yaml), copy its configuration and seccomp profile next to the key. If you already have a configured Compose file, keep it and run only `cd "$config"`. Compose resolves the read-only `./secret.key` bind mount relative to this external copy.

```sh
cp packaging/docker/compose.yaml packaging/docker/seccomp.json "$config/" &&
  cd "$config"
```

In the copied `compose.yaml`, set
`TURNPANEL_PUBLIC_URL` in the file to the address people will use. For a Super
Space-only setup, remove the `devices` and `security_opt` sections.

From the external configuration directory, run:

```sh
docker compose up -d
docker compose logs turnpanel
```

The [seccomp profile](../packaging/docker/seccomp.json) sits alongside the
Compose file. It allows the operations libkrun and Chromium need and blocks
operations such as loading kernel modules.

First start: the server prints a setup link in the logs (`docker logs turnpanel` for `docker run` or `docker compose logs turnpanel` for Compose). Open it to create the owner account.

For Docker Compose, back up `/data` first and run the following from the same
configuration directory you used to start the service. Compose recreates the
service when the image changes and keeps the existing data volume.

```sh
docker compose pull turnpanel && docker compose up -d turnpanel
docker compose logs turnpanel
```

For `docker run`, `docker pull ghcr.io/echowinai/turnpanel:stable`, then recreate the container. Back up `/data` first, because database changes are forward only. The in-app updater is off inside a container. Images are signed with cosign; verify with `cosign verify ghcr.io/echowinai/turnpanel:<version>` (use the signer identity named in the release notes).

Cloud VMs: regular spaces need nested virtualisation or bare metal. Most small VPS plans don't offer `/dev/kvm`; check with `ls /dev/kvm` on the host.

## Linux service (no Docker)

Download the Server Edition tarball for your CPU and verify its SHA-256 against the published release manifest. Set `version` and `arch` to match the downloaded file (`x64` or `arm64` for Linux). The archive contains its own `SHA256SUMS`, so extract it before checking the bundled files.

```sh
version=1.2.3 # replace with the downloaded version
arch=x64     # use arm64 for an ARM64 download
release="turnpanel-${version}-linux-${arch}"
tar -xzf "$release.tar.gz" &&
  cd "$release" &&
  sha256sum -c SHA256SUMS &&
  sudo ./install.sh --system
```

`--system` creates a `turnpanel` user in the `kvm` group, installs to `/opt/turnpanel`, creates `/etc/turnpanel/secret.key` (back it up) and starts a systemd service. The key is passed to the server as a systemd credential, never stored in the data folder. Data is in `/var/lib/turnpanel`, settings in `/etc/turnpanel/turnpanel.toml`. Logs: `journalctl -u turnpanel`.

When it finishes, the installer says how to reach the organization: `http://localhost:7337` on the machine itself, an `ssh -L 7337:localhost:7337` command when you installed over SSH (the tunnel counts as the machine itself, so setup and sign-in need nothing more), and a one-time setup link for anywhere else. On a cloud server the link names the machine's private address; use the address you reach it on instead. A Tailscale address counts as the local network. To create the owner account from the server shell, run the CLI as the service user with the system install's data and config paths:

```sh
sudo -u turnpanel env TURNPANEL_DATA_DIR=/var/lib/turnpanel \
  TURNPANEL_CONFIG=/etc/turnpanel/turnpanel.toml /opt/turnpanel/bin/turnpanel setup
```

If the browser setup link expired or you lost it, use the same command with
`setup-link` in place of `setup` to print a fresh link while the organization
has no owner and browser setup is enabled.

Setup prints a one-time sign-in link. To get back in later if you are locked out, use the same command with `signin-link <email>` in place of `setup`, substituting your account email.

For one person on one machine, run `./install.sh --user` as your own account.
The user service listens on `127.0.0.1:7337`. Open `http://localhost:7337` on
that machine, or use SSH port forwarding as described above. Check its logs
with `journalctl --user -u turnpanel`.

If browser setup is enabled and the organization still has no owner, you can
print a fresh setup link. Run this as the user who installed the service while
it is running.

```sh
TURNPANEL_DATA_DIR="$HOME/.local/share/turnpanel-data" \
  "$HOME/.local/share/turnpanel/bin/turnpanel" setup-link
```

The installer enables lingering so spaces can keep running after you log out.
If it reports that enabling lingering failed, run
`sudo loginctl enable-linger "$USER"` from the installing account. You need to
be in the `kvm` group for regular spaces.

To remove a Linux tarball installation, run the matching command from the
extracted Server Edition tarball directory:

- System service: `sudo ./install.sh --uninstall --system`.
- User service: `./install.sh --uninstall --user` as the user who installed it.

Both commands keep your data.

### HTTPS on your own domain

`install.sh --system` also sets up TurnPanel's web server: Caddy, as the `turnpanel-web` service, on ports 80 and 443. It serves nothing until you choose your own domain in setup or in Organization settings. TurnPanel then hands Caddy the domain, Caddy gets and renews the certificate, and the organization is at `https://<your domain>`. Port 7337 stays plain HTTP for the local network, so a certificate that can't be had never locks you out of it. For the certificate, the domain must point at the server and ports 80 and 443 must be open to the internet. If the certificate doesn't arrive, Organization settings says so, and `journalctl -u turnpanel-web` has Caddy's side.

Caddy is skipped when something else already listens on port 80 or 443, or with `--no-web`. Point your own web server at `/run/turnpanel/proxy.sock` instead (see "Behind a reverse proxy" below).

## Settings

For settings available in all three places, environment variables take
precedence over `turnpanel.toml`, which takes precedence over values saved in
the UI. Deployment-managed values appear read-only in Settings.

Docker automatically reads `/data/turnpanel.toml` when present. The Linux system
service reads `/etc/turnpanel/turnpanel.toml`. The Linux user service and macOS
Server installer use `~/.config/turnpanel/turnpanel.toml`. If you set
`TURNPANEL_CONFIG` explicitly, the file must exist and be readable by the server.
For Docker, use a path inside the container.

Common settings for hosts:

| Setting | Variable | Notes |
|---|---|---|
| Public address | `TURNPANEL_PUBLIC_URL` | What people type, for example `https://turnpanel.example.org`. Used in links and emails. |
| Listen address | `TURNPANEL_LISTEN` | `0.0.0.0:7337` by default in Docker and on Linux. The Linux user service sets `127.0.0.1:7337`, which is also the default on macOS. |
| Secret key | `TURNPANEL_SECRET_KEY_FILE` | A file with 32 random bytes in base64, readable only by the service user. |
| Trusted proxies | `TURNPANEL_TRUSTED_PROXIES` | Addresses allowed to send `X-Forwarded-*` headers to the direct listener. |
| Caddy in front | `TURNPANEL_CADDY_ADMIN` | Caddy's admin socket. When set, your own domain is served by that Caddy on ports 80 and 443. The Linux installer sets it. |
| Proxy socket and its mode | `TURNPANEL_PROXY_SOCKET`, `TURNPANEL_PROXY_SOCKET_MODE` | Where the proxy listener's socket is, and its permissions (`660` lets a web server in the service's group reach it). |
| Air gap | `TURNPANEL_AIR_GAP=on` | No outside calls at all. Updates are installed from a file. |
| Update checks | `TURNPANEL_UPDATE_CHECKS=off` | Stops the check for new releases. |

## Behind a reverse proxy

Run TurnPanel on a port only the proxy can reach, and let the proxy handle HTTPS. TurnPanel decides "from outside" by which listener a request arrived on, never by a header, so set it up so forwarded headers are trusted only from your proxy.

- **Same host, Unix socket (best):** set `TURNPANEL_PROXY_SOCKET` to a socket path (the Linux service has `/run/turnpanel/` for it; the proxy user needs access to the socket) and point the proxy at it. Everything on that socket counts as from outside and `X-Forwarded-*` headers are read. Nothing else can reach it.
- **Another host, or Docker network:** point the proxy at port 7337 and set `TURNPANEL_TRUSTED_PROXIES` to the proxy's address.

Caddy (gets its own certificate):

```
turnpanel.example.org {
  reverse_proxy unix//run/turnpanel/proxy.sock
}
```

nginx (WebSockets must pass through):

```
server {
  listen 443 ssl;
  server_name turnpanel.example.org;
  ssl_certificate     /etc/ssl/turnpanel.example.org.pem;
  ssl_certificate_key /etc/ssl/turnpanel.example.org.key;
  location / {
    proxy_pass http://unix:/run/turnpanel/proxy.sock;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 1h;
    client_max_body_size 0;
  }
}
```

Set `TURNPANEL_PUBLIC_URL` to the proxy's address in every case. Tailscale, Cloudflare Tunnel, Traefik and a company VPN work the same way.

## HTTPS without a proxy

TurnPanel can serve HTTPS itself (`TURNPANEL_HTTPS_MODE`):

- `acme`: gets and renews a certificate for your domain from Let's Encrypt. Set `TURNPANEL_HTTPS_ACME_EMAIL`. Port 80 must reach the server for the HTTP-01 challenge; if it can't, use DNS-01 with a DNS provider token in Settings.
- `tailscale`: uses `tailscale cert` for the machine's `.ts.net` name.
- `files`: your own certificate (`TURNPANEL_HTTPS_CERT_FILE`, `TURNPANEL_HTTPS_KEY_FILE`).
- `off`: plain HTTP. Fine on a trusted local network, but passkeys won't work and sessions are shorter.

## Backups and keeping things safe

- Back up the data folder (`/data` or `/var/lib/turnpanel`) and, separately, the secret key. Keep them apart: whoever holds both can read every stored secret.
- Don't put the key file inside the data folder. The server refuses to start if you do.
- Update one step at a time and read the release notes. A downgrade is not supported.
