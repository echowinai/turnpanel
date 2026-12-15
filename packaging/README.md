# Packaging

How TurnPanel is built into artifacts (docs/specs/distribution.md). Run everything from the repository root.

| Path | What |
|---|---|
| `docker/` | `Dockerfile` (multi-stage, both CPUs), `seccomp.json`, `compose.yaml` |
| `linux/` | `install.sh` (`--system` or `--user`, and `--personal`), the systemd unit files |
| `scripts/build-cli-sea.mjs` | the CLI as one executable (Node single executable applications) |
| `scripts/build-linux-tarball.sh` | the Linux tarball for one CPU |
| `scripts/deploy-app.mjs` | deploys the server, CLI and UI into one prefix (used by the tarball and the desktop app) |
| `scripts/stage-desktop.mjs` | stages the desktop app's resources for one target (Node, server, UI, CLI, llama-server, vmm, libkrun) |
| `scripts/generate-notices.mjs` | `NOTICES.md` from the lockfiles (pnpm, Cargo, Go). Copy it into the built UI folder as `NOTICES.md` so Settings, About can show it |
| `scripts/sources-bundle.sh` | the sources bundle: kernel, libkrunfw and base image package sources |
| `scripts/build-libkrunfw.sh`, `libkrunfw/` | libkrunfw (the space VM's kernel) with TurnPanel's kernel patches, for every build that ships it (`libkrunfw/README.md`) |

## TurnPanel Personal or Server

The Docker image and the Linux install set the organization up as TurnPanel Server (`variant = "server"`, the default). `install.sh --system --personal` or `install.sh --user --personal` writes `variant = "personal"` to the config file it creates (`/etc/turnpanel/turnpanel.toml`, or `~/.config/turnpanel/turnpanel.toml` for the user install), for one person running TurnPanel on a home server. It never changes a config file that already exists; edit `variant` there. The desktop app is Personal (the shell sets `TURNPANEL_VARIANT=personal` when it starts its server). The variant changes only the setup wizard.

## Layout of an install

The server finds the UI at `../../ui/dist` from `server/dist/main.js`, so every artifact keeps this shape:

```
<prefix>/server/dist/main.js   <prefix>/ui/dist/   <prefix>/cli/dist/main.js
<prefix>/bin/                  node (tarball), turnpanel, turnpanel-vmm, gvproxy, caddy (tarball), tp-guest-linux-<cpu>, llama-server
<prefix>/lib/                  libkrun, libkrunfw
```

Docker uses `/opt/turnpanel`, the Linux system install `/opt/turnpanel`, the user install `~/.local/share/turnpanel`.

The server finds `turnpanel-vmm`, `gvproxy`, `llama-server` and `tp-guest-linux-<cpu>` in `<prefix>/bin` by itself (packages/config, `binaries.ts`); a setting or environment variable overrides each.

## Updating a Linux server

For Server Edition installed from a Linux tarball with `install.sh --system` or `install.sh --user`, open **Settings > Updates**. TurnPanel checks the configured release channel and verifies the download before applying it. The system install uses its systemd update helper. The user install runs the installer as the service owner.

For a manual update, download the Linux tarball that matches your CPU and verify it against the release checksum. Back up your data and secret key, extract the tarball, and check the included files with `sha256sum -c SHA256SUMS` from the extracted directory. Run `sudo ./install.sh --system` for a system install or `./install.sh --user` as the service owner for a user install. The installer preserves data and configuration. Database migrations run on startup and are forward only.

Docker and system-extension deployments use external updates. See the [server update packaging details](../docs/specs/distribution.md#42-updating-a-server).
