# Distribution and updates

The source launcher supports a paired Mac front end and a standalone Linux test server. The paired launcher keeps a separate Mac development data directory and key. The Linux service needs fuse2fs, fusermount, e2fsck, debugfs and GNU tar for VM conversion. The manual all-platform CI run builds and exercises container archives on Linux amd64 and arm64. It publishes no release.

**Source builds.** The container archive and Lima development service are opt-in artifacts. Check the SHA-256 against the trusted build manifest before staging. They do not replace the signed release channel or upgrade a VM installation in place.

The server is the product. Server Edition runs on Linux x86-64/arm64 and Apple-silicon macOS. Personal adds a Tauri shell on macOS Apple silicon, Windows x64 and Linux x86-64/ARM64, built only on demand.

## 1. Artifacts

| Artifact | Platforms | Contains |
|---|---|---|
| Personal desktop | macOS 14+ Apple silicon, Windows x64, Linux x86-64/ARM64 (AppImage) | Tauri shell, Node, shared server/UI/CLI, embedding engine, backups; Mac and Linux VM runtime, Linux container runtime |
| Server tarball | Linux x64/arm64 and darwin-arm64 | Node with npm, server, browser UI, CLI, embedding-only llama.cpp, backup engine, platform VM runtime and guest agent; signed add-on in official builds |
| Docker image | Linux x64/arm64 | The shared server, Chromium, embedding engine and sandbox helpers |
| System extension | Linux x64/arm64, systemd 254+ | Read-only server files and service units; updated by the operator |

The base image downloads on first use; it is not inside each server tarball. Linux also ships the unprivileged container helper. macOS ships libkrun/libkrunfw with the patched guest kernel, gvproxy and the signed VM helper. Intel Macs are not release targets. Windows is a Personal-only target. Mac and Linux packages include the [local speech setup scripts](local-voice-setup.md), worker code, standalone npm lockfile, synthetic tests and notices under `server/local-voice`. Exclude node_modules, runtime markers, legacy virtual environments, downloaded weights, caches and generated logs. The operator's separate offline bundle contains the six verified models and the matching npm content cache. Provision separately on a trusted writable host. For immutable installs or updates that replace programs, keep a private worker outside the distribution and configure its absolute path. Server startup never installs dependencies or downloads models.

The shared server deployment includes `server/dist/audit/scan-worker.js` alongside the compiled audit modules on Linux and macOS. Deployment checks this runtime entry explicitly because the worker is loaded by URL.

## 2. Install

The website's `curl -fsSL https://example.org/install.sh | bash` command detects OS and architecture, resolves the matching server manifest asset, checks its hash and internal checksums, and runs the tarball installer. Linux defaults to a systemd system service and supports `--user`; macOS defaults to a launchd user service and refuses root/system installation.

Linux's existing service account, credential, networking and sandbox setup remains owned by `packaging/linux/install.sh`. There is no `--personal` switch or variant setting.

macOS's installer is `packaging/macos/install.sh`: programs live under `~/.local/share/turnpanel`, data under `~/.local/share/turnpanel-data`, configuration/key under `~/.config/turnpanel`, and logs under `~/Library/Logs/TurnPanel`. The LaunchAgent is `~/Library/LaunchAgents/com.turnpanel.server.plist`. Its key is 32 random bytes encoded as base64 text, mode 0600 outside the data folder. It binds the direct listener to loopback by default. It keeps running independently of browser windows and starts on user login. Updates replace programs and preserve data, configuration and the key. A menu-bar companion is not part of this change.

For Linux Personal, download the AppImage for your CPU, make it executable with `chmod +x TurnPanel_*.AppImage`, and run it as your user. If FUSE is unavailable, launch with `--appimage-extract-and-run`. The desktop shell starts its own local server while open. Linux Personal bundles the VM and container helpers. VMs require access to /dev/kvm. Containers use the desktop user’s permissions and require unprivileged user namespaces, subordinate UID and GID mappings, uidmap, e2fsprogs and /dev/net/tun. On systems that restrict unprivileged user namespaces with AppArmor, the administrator must allow the container helper under the local AppArmor policy.

## 3. Lifecycle and development

The source workspace pins its pnpm version in the root manifest and locks dependencies in `pnpm-lock.yaml`. The manifest requires pnpm for dependency installation so npm stops before resolving a pnpm-managed dependency tree.

Browser clients use the normal server setup and sign-in flow. Closing a browser does not stop the server or its jobs. `pnpm dev` runs TurnPanel Server (it sets `TURNPANEL_VARIANT=server`, so a variant saved in the dev workspace does not take over) and supports Linux and Apple-silicon macOS. `pnpm dev:personal` runs the local Personal server and desktop shell. The desktop shell owns its server lifecycle and signed updater; closing the last window stops the local server. On Windows the updater stops the server before it launches the installer, which ends the shell without its normal quit. The Windows installer and uninstaller first stop any process still running from the install folder, matched by full path, so files held open by a leftover server, Node or `llama-server` never block installation. Native dictation remains retired.

Existing Personal data is never deleted. Before retiring an old installation, preserve its data folder and encryption key. Operators can select that data/key explicitly in server configuration. Passwordless owners recover through `turnpanel signin-link <email>` or `turnpanel users reset <email>` on the host; the legacy placeholder identity uses `you@personal.invalid`. Personal retains its loopback-only local owner-session route. Server Edition installations use normal authentication.

Linux Personal launches the bundled server from a persistent copy of its resources under the user's local application data directory (`appimage-runtime/<build-id>`). Each AppImage build publishes its copy atomically on first launch and reuses it on later launches. Keeping the layout intact gives detached VM and container helpers stable executable and library paths when a close, restart or update removes the AppImage mount. Older copies are retained because helpers can still be using them.

## 4. Updates

### 4.1 Published releases

The private release workflow builds Linux x64/arm64 server tarballs and system extensions, and a darwin-arm64 server tarball. Versioned artifacts live under `v2/server/<version>/`; channel manifests live at `v2/server/stable.json`, `beta.json` or `nightly.json`. Assets are keyed `linux-x64`, `linux-arm64` and `darwin-arm64`, with file, URL, SHA-256 and byte count. Linux assets also name their system extension with SHA-512. A channel moves only after every platform builds and uploaded bytes are checked. Beta/stable versions are immutable. Branch runs publish `0.0.3-nightly.<Community workflow run number>`; release tags choose beta or stable. The nightly train sorts after the previously published `0.0.2-beta.1` for both editions.

To promote a verified Server Edition nightly, dispatch **Release** with `channel=beta` and the exact published `nightly_version`. This moves the beta manifest to the existing tarballs and system extensions. Their checksums, embedded version and base-image pin carry over. The manifest adds a beta display label while clients and the fleet use the actual packaged version.

Official builds carry the deployment endpoints, release verification keys and signed add-on configured through the existing official-build action. Base-image versions are selected through the shared base-image release workflow and recorded in the server manifest. Personal publishes signed updater archives and installers under `v2/desktop/<version>/`, with separate stable/beta/nightly manifests. Only a manual `Personal release` dispatch in the private release repository publishes these, never a Server Edition tag push. Building a nightly on a branch uses the latest successfully published Community nightly from main and reuses its build number, regardless of commit; it never waits for or triggers a Community release; dispatching on a plain version tag containing this workflow builds stable. The channel moves after all desktop targets build and public artifact checks pass. Linux publishes each AppImage and its signature, and the updater downloads the same AppImage users install. Unsigned diagnostics cannot publish.

Personal Beta is a manual promotion of a published Personal nightly. Dispatch **Personal release** with `channel=beta`, the exact nightly version, and the SHA-256 of the tested run's `SHA256SUMS` from its workflow summary. Promotion checks the downloaded bytes against that digest, publishes immutable beta-named copies of the installers and their existing signatures, and moves `beta.json` last. It skips all build and signing jobs. The beta label changes only the channel name (`0.0.1-nightly.123` becomes `0.0.1-beta.123`). The updater manifest keeps the original `version` for signature verification and offers `displayVersion` for the label. The base-image pin and release notes carry over from the tested nightly.

### 4.2 Updating a server

Settings checks the server channel and chooses the asset for its OS and CPU. Linux system installs delegate applying updates to the existing privileged helper; Linux and Mac user installs run the installer as the owning user. Downloads verify byte count, SHA-256 and internal checksums before invoking install.sh. Updates follow the configured manual/notify/window policy, refuse downgrades and preserve keys/data. Docker and system-extension deployments remain updated externally. Outside calls respect config and air-gap settings.

## 5. Signing and supply chain

Keep existing server manifest/release verification, signed add-on and base-image verification. Downloaded dependencies remain version/checksum pinned. macOS VM helpers retain hypervisor entitlements and ad-hoc signatures. The Mac tarball is not a notarized desktop app; it is installed through the verified shell installer. Personal uses ad-hoc Mac signatures, Azure Authenticode on Windows and minisign signatures for updater archives.

## 6. Licence compliance

Generate and include LICENSE, NOTICE and third-party NOTICES with each release. Retain applicable source-offer/source-bundle obligations for bundled software. The Personal shell Rust crates are included in third-party notices.

## 7. Release validation

Run type, lint and behavior checks, packaging/install checks and platform CI. Linux release jobs boot the packaged server and verify health. The Mac job validates checksums, Node, llama.cpp and the VM helper signature. Both platforms must pass before moving the shared channel. Website installation resolves only valid supported platform/architecture combinations.

### 4.3 Combined server and space update

`server.updateSpace({ spaceId })` is one organization-admin session trigger for a regular space on the current node (including a space named Supabase). It resolves the product channel and its `baseImage` pin together. It installs a newer server through §4.2, resumes from `<data>/update/combined.json` after restart, and waits for both the helper's successful result and the exact running server version before downloading. The embedded pin must equal the recorded release pin. If the server is already on that release, the same trigger downloads/applies its image without reinstalling. Independently published images are eligible only once selected by the product release; a delayed image download can be retried with the same trigger.

The existing signed downloader verifies the requested image version, signature and hash. The existing space lifecycle applies it and confirms the space is running on the recorded version. A failed apply restores the previous image and confirms it is running, or reports explicitly that rollback needs attention. The server upgrade remains installed if the later image step fails; it is never downgraded because database migrations may have run. Other spaces are unchanged.

The durable run has one id, server version, image version, space, previous image, step, timestamp and error/result. `server.updateStatus.combined` and Settings > Updates show it, including after reconnect. Only one combined run or server installation may start at a time. Keep both recorded images during the run and recovery. A local image override, disabled outside calls, an air gap, an unavailable runtime or a remote/host/archived space prevents starting. An installer that has not completed after an hour fails the run with recovery instructions.

Personal’s update UI uses the existing Settings > Updates release-channel selector and desktop check toggle. The desktop checks the selected Personal feed and asks before installing. With no saved channel, a published build follows the channel of its compiled version, so a fresh install of promoted binaries defaults to Nightly until Beta is selected. Maintenance windows apply to Server Edition. Air-gapped mode suppresses both background and manual desktop update checks and hides cached update offers. Browser clients of Personal are directed to update on its desktop computer.

### GitHub CLI (tickets #168, #174)

Linux x64/arm64 and Apple-silicon macOS Server Edition packages and the Docker image carry `bin/gh` and its upstream `gh.LICENSE`. `packaging/github-cli.lock.json` pins the upstream version and archive SHA-256 per platform; `scripts/bundle-github-cli.mjs` verifies the full archive before extracting the binary and licence, and checks the executable version on the build's native platform. No runtime download or OAuth app setup is needed. Source installs may supply `gh` on PATH or configure `github_binary`.

Personal desktop builds also carry the same pinned bundle (`bin/gh` or `bin/gh.exe`) and MIT licence. Jobs and terminals in Computer/local spaces use the bundle without a system install. Browser sign-in uses native HTTP device authorization and works even when no gh executable exists. Base images reuse the Linux archive pins and image releases track changes to the shared pin and bundler.
