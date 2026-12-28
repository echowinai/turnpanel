# TurnPanel Personal desktop shell

Personal is the desktop distribution for Apple-silicon macOS, Windows x64, and Linux x86-64 and ARM64. Connect external providers or user-managed inference endpoints for chat. For Linux AppImage installation and requirements, see the [distribution guide](../../docs/specs/distribution.md#2-install).

## Shipping on demand

In the private release repository, run **Personal release** explicitly on a branch for a nightly or on a plain `vX.Y.Z` tag for stable. Pushing a tag by itself builds Server Edition only.

To publish beta, choose the exact published Personal nightly you tested. Dispatch **Personal release** with `channel=beta`, `nightly_version`, and `nightly_checksums_sha256` from that nightly's workflow summary. The beta job copies the verified installer and updater bytes and signatures without rebuilding or re-signing. It publishes a beta label while keeping the signed nightly version inside the installer and updater manifest. In Settings > Updates, select **Beta** to follow promoted releases.

Personal builds macOS Apple silicon, Windows x64 and Linux x86-64/ARM64, stages the current server and UI, signs installers and updater archives, and publishes the existing `v2/desktop/<channel>.json` feeds. The website reads only these feeds for Personal. Server channels stay separate. Unsigned diagnostic runs upload artifacts but fail before publication. Nightly versions use the last published Community nightly build number.

Use `pnpm dev:personal` for the desktop development journey. `pnpm build` continues to build the shared packages and UI; Tauri packaging is explicit in the Personal workflow.

A Tauri 2 shell for macOS, Windows and Linux. It shows the server's web UI in the system web view and adds only what a browser can't. The contract is `docs/specs/distribution.md`.

```sh
pnpm --filter @turnpanel/desktop dev         # tauri dev, against a server you started yourself
pnpm --filter @turnpanel/desktop check       # cargo check
cd apps/desktop && node_modules/.bin/tauri build --debug --bundles app
```

## How it starts

The window opens `ui/index.html`, the shell's own "Starting TurnPanel" page, in the web UI's colours. On every local launch the shell prepares its private key and data paths, then starts its bundled server itself; the page opens the organization as soon as the local server (`127.0.0.1:7337`) answers, or the remembered remote workspace. A build with no bundled server shows a field to connect to a workspace by URL instead. The mode (local or remote) and the URL are remembered in `shell.json` in the app's config folder (no secrets).

| Mode | What happens |
|---|---|
| Local | The shell starts its bundled server as its child and stops it on quit. The app runs only while it is open: closing the last window quits it, and spaces stop (docs/specs/distribution.md section 3). |
| Remote | No local server. The window shows the URL. |

The server runs as TurnPanel Personal: the shell sets `TURNPANEL_VARIANT=personal` when it starts the server as its child. It enables the local owner session, single-person restrictions, and Personal setup journey (editions.md section 0, screens.md section 3).

On macOS every window has its title bar overlaid and its title hidden from the start, so the traffic lights sit over the page's own bar; the start page has a strip to drag the window by. On Windows, once an organization page is showing, the window drops its native frame and the page draws the controls. Windows and web views are painted the app's frame colour for the system theme. Closing a window closes it, and closing the last one quits the app. There is no tray icon, no start at login and no background service. An update from a version that had them removes them on first launch (`src/legacy.rs`, distribution.md section 2).

## What the web UI can use

The page the shell shows gets a narrow capability added at run time (`allow_remote_ui` in `src/lib.rs`), so a remote organization can't read the shell's state or connect the window elsewhere. `window.__TAURI__` is present only inside the shell, so the UI feature-detects it.

| Command (`__TAURI__.core.invoke`) | What it does |
|---|---|
| `shell_info()` | `{ version, platform }` |
| `show_emoji_panel()` | Opens the system emoji panel over the focused field (macOS Character Viewer; Windows by sending Win+.). Returns `false` on Linux, where the page shows its own picker. |
| `pick_folder({ title? })` | The native folder picker. Returns the path or `null`. For shared folders. |
| `notify({ title, body })` | A native notification (for Web Push in the app). |
| `set_dictation_shortcut({ accelerator })` | Changes the global dictation shortcut (default `CommandOrControl+Shift+Space`); an empty one turns it off. The web UI sends the person's Keyboard shortcuts choice on load and whenever it changes. |
| `check_for_updates()` | `{ version, notes }` or `null`. Call it only when the server's update checks setting allows it. |
| `install_update()` | Native confirmation, then download, install and restart. |
| `window_state()` | `{ maximized, fullScreen, pageControls, macInset }`. `pageControls` is true on Windows, where the page draws minimize, maximize and close; `macInset` is the room the traffic lights take at the bar's left edge. |
| `window_control({ action })` | `minimize`, `toggle-maximize` or `close` (close closes the window; the last one quits the app). Returns the new window state. |
| `window_start_drag()` | Starts moving the window; the page's title bar calls it on mouse down. |
| `window_zoom({ factor })` | Sets the page zoom (0.5 to 3). The page remembers the factor and calls this at start. |
| `new_window({ path? })` | Opens another window on the same organization at `path` (a page inside it). |
| `forward_open({ id, port, allowLan?, bindAddress? })` | Listens for a port forward (`src/forward.rs`, docs/specs/vm-networking.md section 5a) on `127.0.0.1`, on `port` or the next free one. With `allowLan` it listens on the local network instead: every interface (`::` for IPv6 and IPv4 at once, `0.0.0.0` on a computer without IPv6), or only `bindAddress`, one of this computer's addresses. Returns `{ port, host, owner, existing, mine }`; an `id` already open answers with that one, and `mine` says whether this window carries its traffic. |
| `forward_rebind({ id, allowLan, bindAddress? })` | Moves an open forward's listener (sharing it on the local network, or back to `127.0.0.1`) on the same port, keeping its open connections. When the port is taken where it should go, it stays where it was and the error says so. Only the window that carries the forward may move it. |
| `forward_lan_addresses()` | `[{ address, ipv6, interface, vpn, active }]`: this computer's addresses another device could use, best first (the active interface's, then other private ones, VPNs last). Loopback, link-local and local VM and container bridges are left out. |
| `forward_write({ conn, data })` | Bytes from the space for a connection, as base64. |
| `forward_end({ conn })` | The space's side of a connection ended: closes it on this computer. |
| `forward_close({ id })` | Stops listening and closes the forward's connections. |
| `forward_list({ ids? })` | `{ open, seen }`: the forwards listening now (with their connection counts), and which of `ids` were opened since the app started. |

| Event (`__TAURI__.event.listen`) | Payload |
|---|---|
| `turnpanel:dictation` | `{ state: "pressed" \| "released" }`, from the global shortcut, to the focused window only (else the main window, which the press brings forward) |
| `turnpanel:window` | `{ maximized, fullScreen, pageControls, macInset }`, whenever the window is resized (maximize, snap, full screen) |
| `turnpanel:link` | `{ url }`, a `turnpanel://` link that opened the app. The UI routes it. |
| `turnpanel:forward` | `{ kind: "accept", id, conn }`, `{ kind: "data", conn, data }` (base64) or `{ kind: "end", conn }`, to the window that opened the forward. The page opens one tunnel per accepted connection; a window that closes takes its forwards with it, and another window's page opens them again |

Links: macOS delivers `turnpanel://` links as events, Windows as arguments to a second launch (single instance forwards them). A link that arrives before the page has loaded is not replayed yet (TODO: a `take_pending_links` command).

## Release build

`packaging/scripts/stage-desktop.mjs` stages these into `src-tauri/resources/` before `tauri build`. From the repository root, run it on the OS it stages for, after `pnpm build`:

```sh
node packaging/scripts/stage-desktop.mjs [--target darwin-arm64|win32-x64|linux-x64|linux-arm64] [--build-vmm]
```

```
node/            the Node runtime (node/bin/node, or node/node.exe), checksum-checked against nodejs.org's SHASUMS256
server/ ui/ cli/ the built server (apps/server), UI and CLI, with a flat production node_modules (packaging/scripts/deploy-app.mjs)
bin/             turnpanel (CLI launcher), llama-server with its libraries, restic, and the GitHub CLI
                 with its license. macOS and Linux add turnpanel-vmm, gvproxy, and the guest agent.
                 Linux also adds turnpanel-sandbox.
lib/             libkrun, libkrunfw and their bundled dependencies on macOS and Linux
appimage-build-id  unique runtime directory identifier for each Linux AppImage build
addon/           the signed add-on, from scripts/bundle-addon.mjs (a separate step; this script leaves it alone)
```

Downloads are pinned in `PINS` at the top of the script (llama.cpp tag and SHA-256). On macOS every file the script changes is signed ad hoc, and `turnpanel-vmm` with the hypervisor entitlement. It refuses to finish if the tree holds a symlink, because Tauri's resource bundler drops symlinked folders.

Linux release jobs build AppImages natively on Ubuntu 22.04 for each architecture. They build the CPU-only embedding helper from checksum-verified source on the same baseline and start the packaged app with Xvfb to check server health before publishing.

**Resources glob.** `"resources": ["resources/**/*"]` is needed: Tauri skips directories a glob matches, so the old `resources/*` carried only top-level files. `**/*` keeps every file with its relative path (checked in `tauri-utils` and with a real `tauri build`).

Updater: `tauri.conf.json` carries placeholders (`__UPDATER_PUBKEY__` and an example.org address). `scripts/prepare-release-config.mjs` writes `src-tauri/tauri.release.conf.json` with the release version, the public key and the channel address `<releases base>/desktop/<channel>.json`; the releases base is passed in (`--releases-base` or `TURNPANEL_RELEASES_BASE`), so no TurnPanel host is written in the shell. `--nsis-compression none|zlib|bzip2|lzma` sets the Windows installer's compression (Tauri's default is LZMA; the release workflow passes zlib for nightlies, which bundles minutes faster for a larger download). Without it, `check_for_updates` returns an error saying updates aren't set up.

Official signing in the private release pipeline: macOS is signed ad hoc (`signingIdentity: "-"`, no notarisation yet), Windows through Azure Trusted Signing (staged executables, the app, the installer), and the updater archives with the minisign key in `TAURI_SIGNING_PRIVATE_KEY`. On Windows the workflow builds unbundled, signs the executable, bundles the installer, signs it, then signs it again for the updater so the minisign signature covers the final file.

## Not done yet

- Notarisation on macOS (needs a Developer ID certificate; flip `hardenedRuntime` back on with it).
- A link that arrives before the page has loaded is not replayed yet (see "Links").

## Startup failure diagnostics

Windows first-run startup previously always failed when no explicit secret key file was configured: the server's default OS key source supported only macOS and Linux. Windows now stores its node key with DPAPI CurrentUser outside the organization data folder. Existing configured key files retain precedence. This is a Tauri shell with a separately bundled Node runtime, so Electron fuses and ASAR native-module unpacking do not apply.

Server stdout and stderr are kept in the shell's app log directory, `%LOCALAPPDATA%\com.turnpanel.desktop\logs\server.log` on Windows. Open logs on the splash opens that folder. Copy diagnostics includes the app version, OS, architecture, startup exit information and the last 8 KiB of server output. Review diagnostics before reporting: server output can contain local paths and setup links. Restart server stops the owned process tree first; a crashed startup gets one automatic retry.

The Windows CI workflow packages and installs the real x64 app, checks health on first launch and after installing over it, and checks shutdown for orphaned processes. It does not replace testing release and nightly installers on physical Windows 10/11 machines with existing user data and security policies.

Ticket #152 makes local storage preparation unconditional: an agents folder alone never selects an existing organization. The shell uses its config folder's `data/` and `keys/secret.key`, preserves saved data paths and organizations with an existing `~/.turnpanel/cluster.db`, and remembers a working environment-supplied key after the override is removed. Existing encrypted data selects the candidate key that decrypts this node's wrapped organization key. Windows key directories are restricted to the current user before key creation; Unix keys are 0600. The server retains DPAPI for standalone Windows launches, and has a private sibling key-file fallback for new Linux organizations without Secret Service.

Tauri shell logs: Windows `%LOCALAPPDATA%\com.turnpanel.desktop\logs\server.log`; macOS `~/Library/Logs/com.turnpanel.desktop/server.log`; Linux source builds `$XDG_DATA_HOME/com.turnpanel.desktop/logs/server.log` (default `~/.local/share/com.turnpanel.desktop/logs/server.log`). Server logs inside the data folder and old Electron logs are separate. Preparation errors and server output are captured from process spawn. The splash shows the exit code and captured exception, and offers Open logs, Copy diagnostics and Restart server. When no key decrypts the existing organization, it also offers Start fresh: after a second click the shell renames the data folder to `<folder>-unreadable-<seconds>` (nothing is deleted), keeps the same path for a new organization, forgets the remembered key choice and starts again.
