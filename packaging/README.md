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

## Updating (`turnpanel update`)

Linux tarball installs: `turnpanel update` (cli.md) downloads the next tarball for the channel, checks its SHA-256 sums and signature, unpacks it beside the current one and runs `install.sh` again with the same mode, which replaces the program and keeps `/var/lib/turnpanel` and `/etc/turnpanel`. It is not implemented in the CLI yet. Until then: download the tarball, `sha256sum -c SHA256SUMS`, verify the signature, back up the data folder, run `sudo ./install.sh --system`. Data migrations run at the next start and are forward only.
