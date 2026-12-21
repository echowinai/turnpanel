# TurnPanel v2

TurnPanel is a team organization for AI agents. Every space is its own sandboxed computer, the team's machines join into one organization, and any agent harness (pi, Claude Code, Codex and others) works with the same spaces, memory and skills.

This repository contains the server, browser UI, desktop shell, and space runtime. See [the specifications](docs/specs/README.md) for the contracts this code is built against.

## Server Edition (free)

One headless server serves individuals and teams on Linux x86-64/ARM64 and Apple-silicon macOS. Open it in your browser or install the web app. Linux uses systemd; macOS uses a per-user launchd service. See [distribution](docs/specs/distribution.md) for packaging and installation.

Connect model providers or externally managed inference endpoints for chat. Director uses [local speech](docs/specs/local-voice-setup.md) on supported Mac and Linux hosts after setup. Vector memory search uses an embedding-only llama.cpp runtime with a lightweight hashing fallback.

## Personal Edition (desktop)

TurnPanel Personal opens locally without sign-in for one person. It runs on Apple-silicon macOS, Windows x64, and Linux x86-64 and ARM64. Linux builds ship as AppImages. See [installation and runtime requirements](docs/specs/distribution.md#2-install) and [the desktop development guide](apps/desktop/README.md).

Personal has its own release channel and publishes through the manually dispatched **Personal release** workflow in the private release repository. Use `pnpm dev:personal` to develop the desktop app.

## Developing

Use Node 24.22.1 or later for the required `node:sqlite` features and the CVE-2026-111497 Brotli fix. Install Corepack if it is missing (`npm install --global corepack`). Corepack selects the pnpm version pinned in `package.json`. Run these commands from the repository root.

```sh
corepack enable && pnpm install
pnpm dev
```

This sets up whatever is missing and starts TurnPanel in development mode: it installs dependencies when they're out of date, builds every package and app, builds the guest agent, `turnpanel-vmm` and the base image when this machine can run space VMs (and says which tools to install when it can't), then runs TypeScript in watch mode over every package, the server on port 7337 restarting on each rebuild, and the UI on Vite with hot reload. Both listen on the local network too, and the addresses to open (on this machine and from other devices) are printed when it starts. The dev organization's data and key live in `.dev/`. Space VMs keep running when the server stops and are picked up again on the next start.

- `pnpm dev --no-vm` skips VM setup and runs with only the Super Space.
- `pnpm dev --reset` deletes the entire `.dev/` directory, including the development organization's data and key, before starting fresh.

Other commands:

```
pnpm typecheck   # TypeScript 7 (tsc -b over the project references)
pnpm test        # Vitest
pnpm lint        # Biome, plus the repository rules in scripts/check-repo.mjs
```

If your dependency tree was installed with another package manager, clear it from the repository root and reinstall:

```sh
rm -rf node_modules && pnpm install
```

## Layout

| Path | What |
|---|---|
| `apps/server` | The TurnPanel server: storage, sign-in, the tool registry, jobs, the model manager, the cluster, the space runtime |
| `apps/ui` | The web UI, served by the server, used by browsers and the PWA |
| `apps/guest-agent` | The agent that runs inside every space VM |
| `packages/api` | The API contract and tool registry: zod schemas from which routes, the CLI, MCP and the app SDK types are generated |
| `packages/app-sdk` | The SDK for apps that run in the organization |
| `images/base` | The space VM base image |
| `docs/specs` | Specifications |

## Licence

Apache License 2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

The TurnPanel add-on, which official builds bundle for TurnPanel's own services (the account, hosted models, the tunnel), is a separate program and is not covered by this licence (`docs/specs/addon.md`).

## Update TurnPanel and a space together

In **Settings > Updates**, choose the Supabase space (or another regular space on this server) under **Update TurnPanel and a space**, then press **Update TurnPanel and space**. Running jobs in that space are interrupted for its restart. The server updates first, its release's signed base image downloads next, and the space restarts on that image. The status card follows this as one run across the server restart. If the product version is already installed, the flow still downloads/applies its pinned image.

The same operation is the admin-session tool `server.updateSpace` with `{ "spaceId": "<space id>" }`; `server.updateStatus` returns its `combined` status. Both are exposed through the normal authenticated HTTP tool endpoint. Product and image version numbers differ: the product manifest's `baseImage` must equal the running build's embedded pin and the downloaded image version. An independently published image waits for a product release that selects it.

If installation fails, no image step runs. If download fails (including an image published later), fix the connection/release and use the same trigger again. If space application fails, the previous image is restored and checked; a rollback failure explicitly says it needs attention. The server stays updated. Inspect the status card and service logs before retrying; keep `<data>/update/combined.json` and both image files for recovery. Air-gapped installs, local image overrides, Docker and system-extension server upgrades retain their existing external update procedures. See [the update contract](docs/specs/distribution.md#43-combined-server-and-space-update).
