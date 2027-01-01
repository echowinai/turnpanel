# Agent-first implementation roadmap

Agreed sequence, 29 December 2026. See [the proposal](agent-first-turnpanel.md) for rationale. Keep the current screens, permissions, app placement and manual workflows. Each change ships with its contract and behavioral tests. Keep all work local pending review.

| Phase | Deliverable | Exit criteria |
| --- | --- | --- |
| 0 | Audit discovery, installation, runtime coupling and image costs | A repeatable baseline for each workflow and a list of unresolved dependencies |
| 1 | One Linux container path on native Linux and a dedicated shared Lima VZ machine on Apple silicon. Distribute a versioned rootfs archive. | Exercise user mapping, files, network policy, resource limits, recovery and backup/restore. Verify migration of existing data and links before disabling VM execution. |
| 2 | Minimal image and managed software | No graphics or browser in a fresh container. Search, install, verify, remove, retry, restart, cache reuse and offline operation must distinguish desired and actual state. |
| 3 | Agent provisioning | One request can ready a permitted harness in several spaces without leaking account data. |
| 4 | Tool and worker coordination | Measured improvement in Director completion rates. Enforce scoped worker requests, structured blockers and resumable approvals. |
| 5 | Desktop integration | Verify isolated input, takeover, cancellation and browser workflow parity before retiring existing drivers. |

Run phases 1 and 2 together against separate artifacts. Keep the original VM disk, runtime and a rollback release until migration is verified. A Linux kernel inside Lima still shares a failure domain across its containers. Never enable privileged jobs or mount a whole home to make a test pass.

## Running phases 1 and 2 locally

Use a clean development node. The source build requires the repository's Node, pnpm and Go toolchains. The Apple silicon path also needs Lima, Git, Make and SSH. Preparation and staging download build inputs. The machine is named `tp-containers` and should be reserved for this checkout. The native server and Director live on the Mac. Container state lives in Linux. The two nodes share an organization after explicit pairing. It starts with four CPUs, 6 GiB of memory, a 128 GiB sparse disk and no home mount.

From the repository root, build and stage the minimal profile. If a UI watcher already builds `apps/ui/dist`, use its current output and omit the UI build command.

```sh
scripts/lima-containers.sh prepare
pnpm -C apps/server build
pnpm -C apps/ui build
BUILD_MODE=container images/base/build.sh
scripts/lima-containers.sh stage images/base/out/base-2026.11.4-aarch64-container.tar.gz
scripts/lima-containers.sh check open
scripts/lima-containers.sh native
```

Use the filename printed by the build if the recipe version changes. Open the printed setup link on the Mac and create the owner. The native server listens on http://127.0.0.1:7440 and keeps its own profile under `.dev/native-containers`. Protect the separate secret key beside its data directory.

1. On the Mac, make a voter invite in Nodes. In a second terminal run `scripts/lima-containers.sh join` and paste the one-time invite into the hidden prompt. Use a fresh Linux node. Joining replaces its independent accounts.
2. Compare the six words on both sides before approving the Linux node on the Mac. This creates a two-voter cluster. Keep both nodes running for directory writes. Explicit loopback ports 7441 and 7443 are forwarded over SSH in opposite directions. No LAN listener is required.
3. Create a space normally. New regular spaces use Linux. Computer, local spaces, Director and native model management stay on the Mac. A missing link blocks new regular spaces. The launcher retries the tunnel after interruption. The `start` subcommand is for inspecting a standalone Linux server before pairing.

Interrupting the native launcher stops its Mac process and closes the tunnel. The Linux service keeps running. Stop it with `scripts/lima-containers.sh stop`. To free the Linux machine's memory run `limactl stop tp-containers`. Staging writes a release under `/opt` and selects it for the next service start. Stop the service before restaging. Keep previous releases for rollback. Data lives under `/var/lib/turnpanel`. Do not delete the machine to uninstall a release.

### Moving existing development spaces on a Mac

For an existing `.dev/data` profile, export `TURNPANEL_LIMA_NAME=tp-dev-containers` before preparing and staging a fresh dedicated instance. Stop after staging. Save the instance name with `printf '%s\n' "$TURNPANEL_LIMA_NAME" > .dev/lima-node` and restart `pnpm dev` with the existing VM base available. The dev launcher connects ports 7338 and 7441. Use the pairing steps above with the same instance name in the join terminal. Pair only once. Keep the instance and marker across restarts. Both voters must remain connected for directory writes.

In the VM's Runtime settings, choose Switch and review the Linux destination. Allow space for the transferred disk, a private copy for journal replay, the archive and the restored files. On success the original disk stays under `.dev/data/spaces/.moved`. Check the workspace, job history and terminal. To carry over a shared Chromium profile, import it in Runtime before first launch, install Chromium and review the desktop service.

### Folder access

First stop the launcher, the Linux service and the dedicated machine. Grant only specific project directories. The grant makes the path visible to Linux and persists in Lima configuration.

```sh
scripts/lima-containers.sh grant reports /Users/sam/Projects/Reports ro
scripts/lima-containers.sh native
```

Then use `space.folders.add` with `hostPath` set to `/mnt/turnpanel/reports`, `mountName` set to `reports` and `mode` set to `ro`. The space sees `/mnt/reports`. Writable access needs `rw` at both steps and filesystem permissions for the mapped user. Use a dedicated exchange folder. Remove the space grant and stop the machine before running `scripts/lima-containers.sh revoke reports`. The Mac grant is machine-wide. Use a dedicated trusted node.

### Moving an existing VM

Take a verified backup and keep a working rollback release. Both nodes need this build. Keep the source's VM configuration enabled through migration. Pair it to the destination and request `spaces.move` from the source as an organization admin.

```json
{"space":"spc_example","to":"node_example","convertToContainer":true}
```

Supply the real IDs and inspect the response before confirming any dropped host folder grants. Wait for the move to finish and check errors, job history, credentials and files. A pre-switch failure resumes the original. On success the original copy stays in `spaces/.moved` on the source. After switching, restore from backup for rollback. There is no reverse data sync. The local Switch to a container action still creates a new identity. Use the explicit move for preservation. Host-side symbolic links that cannot travel in the package block conversion. Allow temporary disk space for an extra sparse copy, tar archive and restored files.

### Offline and Linux builds

For a disconnected space, prepare and stage a separate archive on a connected builder.

```sh
BUILD_MODE=container images/base/build.sh --preload tree
scripts/lima-containers.sh stage images/base/out/base-2026.11.4-aarch64-offline-container.tar.gz
scripts/lima-containers.sh check offline
```

On Linux use the same build command with mount namespace and chroot privileges. Verify the archive against the trusted JSON manifest. Copy it to a service-writable image directory for the root cache and set `TURNPANEL_BASE_IMAGE` to its absolute path. Supply the Linux sandbox and gvproxy binaries through the existing settings. Use a dedicated unprivileged account with subordinate IDs, uidmap, GNU tar, e2fsprogs, Restic, TAP and delegated cgroups. After building the server, run the same integration check in that delegated service context.

```sh
node apps/server/scripts/container-smoke.mjs "$TURNPANEL_BASE_IMAGE" "$TURNPANEL_SANDBOX_BINARY" "$TURNPANEL_GVPROXY_BINARY" open
```

Checks create a temporary server, separate data and a disposable local backup under the printed directory. The online check downloads packages. The offline check expects tree in the cache and ffmpeg absent. Each run leaves the printed directory for inspection. A successful restore checks file contents and the member UID.

## Evidence and release gates

The Apple silicon build produced a 119,749,019 byte compressed archive with 79 installed Alpine packages. The build with tree preloaded was 123,238,384 bytes. Compare like-for-like compressed artifacts before claiming a percentage saving. Development tools including Python, uv and the GitHub CLI stay in this first profile.

The Linux service in Lima exercises the real sandbox, UI and registry. Test coverage includes container selection, VM rejection, read-only shares, subordinate IDs, DNS, memory limits, restart, package changes and Restic restore. The desktop set installs Xvfb, Openbox, fonts and capture dependencies. The browser set supplies Chromium and NSS tools. Desktop session automation belongs to phase 5.

### Measured on Apple silicon

Run `scripts/lima-containers.sh check benchmark` on the staged node. This run used four virtual CPUs and 6 GiB in Lima. Each space executed a command after creation and answered again at each checkpoint. Timing includes creation through the first successful command. Memory is Linux service cgroup usage including file cache. Space disk usage includes the test database and excludes the shared image and Mac process. A first unpack contributes to the first sample. These are single-run measurements of idle spaces, without model workloads.

| Active spaces | Creation and first command for this batch | Cgroup MiB | File cache MiB | Test directory MiB |
| ---: | ---: | ---: | ---: | ---: |
| 0 | Baseline | 276.4 | 19.0 | 3.2 |
| 1 | 1,740 ms | 789.5 | 456.8 | 5.0 |
| 5 | 96 to 108 ms | 933.9 | 463.3 | 12.2 |
| 20 | 86 to 122 ms | 1459.0 | 490.3 | 39.0 |

`scripts/lima-containers.sh test-move images/base/out/base-2026.11.4-aarch64.img` starts a disposable VM using the legacy helper and an existing VM image. It checks rollback on a refused link, a successful conversion, matching identity and membership, job history, hard links, symlinks, member ownership, private file mode, secret decryption and a retained source. It restarts the Mac service with VM support disabled and checks Director placement, access to the migrated space and default container creation.

The paired profile disables per-space VMs. The general release continues to support VM sources until the migration path is available in packaged builds. Outstanding release checks include native amd64 execution, physical sleep and wake, model generation under load, and signed distribution. The manual all-platform CI job covers Linux arm64 and amd64. Network-fetched packages are cached per space. Only preloaded dependencies share the read-only base.

## Phase 3 implementation and verification

Director can take a request such as “Set up Codex in Studio and Review.” Resolve those names with `spaces.list` and make one workspace call to `harnesses.ensure` with `harness`, `spaces` (1 to 32 space IDs) and optionally `model`. Multiple distinct targets prompt for one confirmation. Results follow first-seen order. Up to three destinations run at once. Each destination independently checks access and policy. Inspect `status` and `next` for each result and retry only affected IDs. An inaccessible destination has an unknown install state.

When starting work on an explicitly requested agent, Director can call `jobs.start` directly. It runs the same `harnesses.prepare` check before recording a job. A blocked start returns the result in `details.preparation`. Host installs, changes to existing versions and repairs stay separate. Job tokens can discover missing agents through `jobs.subAgentOptions` and cannot install them. Model readiness reflects discovery and the person's recorded sign-in or key availability. A successful provider turn still depends on live credentials and quota.

After staging a current build, run `scripts/lima-containers.sh check agents` on a connected machine. It downloads the pinned Codex and ACP packages in two spaces, tests an offline third space and repeats the request to check reuse. A fourth space exercises automatic installation through a Director job request. No vendor sign-in is supplied. The expected result is a sign-in handoff before the job starts. The paired `test-move` check also covers remote preparation after migration and on a fresh container. The existing per-space installers remain responsible for downloads and private state.

## Phase 4 implementation and verification

Director and job chats share the composer, file previews and attachment transfer. A private upload remains in the owner's Director space until explicitly handed to a job. Direct actions use the person's current roles. Director mode and model changes follow the running conversation. Only the person can approve Director's own confirmations, grant new app capabilities or complete a private sign-in. App review binds the target, version and capability changes to the manifest hash.

A directly delegated job uses `requests.help` for one package or agent in its own space. The server derives the owner and parent conversation, merges identical open needs and limits requests to three per resource and twelve per job. The owner or original Director can inspect, prepare or decline via `requests.decideHelp`. Verify installation before resolving. A blocker leaves the request open for retry. Stopping or archiving cancels outstanding needs. The existing job event log and Work panel expose unresolved requests across nodes.

Run the paired `test-move` check after staging both builds. With disposable accounts and deterministic harnesses, verify remote execution, private file delegation and a worker asking for the built-in agent. Direct worker preparation is denied. The mediated path must wake the original Director, surface the request, verify readiness, close it once and reject replay. Run the request suite for package blockers, concurrent decisions, stale conversations and cancellation.

The release gate for model completion rates is open. Compare identical tasks with the same provider, model, permission mode and starting spaces on the baseline and candidate. Count verified completions, accurate blockers, manual interventions and duplicate effects separately. The paired check measures tool behavior only.

## Phase 5 progress

[Live desktop preview](desktop-preview.png) from the Apple-silicon Linux container test. The session uses Sway and Wayland for window discovery, input and capture. The TurnPanel profile uses a 1280 × 800 output, a bottom panel, Instrument Sans and IBM Plex Mono, a dark GTK theme and a custom Obsidian wallpaper. It has one desktop with golden ratio tiles and no workspace switcher.

TurnPanel owns its desktop driver. Inspired by Kiteframe, it returns a focused window image and accessibility controls to the current job harness. It uses no extra model or API key.

1. Start a container and choose **Runtime → System packages → Prepare desktop**, or ask Director to use `desktop.prepare`. Review the private service before allowing it to run. The service does not start on boot. Stop it through Services.
2. Preparation includes automation. Re-run preparation to upgrade an existing desktop. Chromium remains a separate optional install.
3. The launcher is `~/.local/share/turnpanel/desktop/turnpanel-desktop`. Use `check` for health and `exec foot` to open a terminal on the private display. A single Linux account shares its display across jobs.
4. After staging the container build, run `scripts/lima-containers.sh check desktop` for the standalone test. It checks a fresh image, installation, consent, display geometry, capture, window focus, pointer positioning, typing, cancellation and shutdown in a disposable space.

5. Start a regular job in the same container. The job calls `desktop.step` through MCP or Pi. Approve screen sharing for one turn or for the job. Job approval persists across turns while the desktop lock is released between them. A single controller receives a new frame after each action. Stop or release ends control. Update the bundled Pi extension by rebuilding the base for native image delivery. The desktop and automation dependencies are still optional.

The container check uses a deterministic harness with a real job credential, MCP image delivery, typing, keyboard, click, application launch, focus, replay rejection and release. It does not measure the performance of a live model. Desktop replaces the Browser tab. Existing links open Desktop on supported spaces. Keep broader protected-field tests, idle shutdown and browser workflow parity on the release checklist.
