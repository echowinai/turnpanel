# Base image and the space environment

**Desktop transition.** The optional desktop set uses Sway, Wofi for application search and prebuilt wf-recorder with libx264 for low-latency video. Keep grim for JPEG fallback. The container build skips the VM-only voxl source build. Install the recorder only on desktop preparation. Omit the old Xvfb, Openbox and GStreamer capture stack from this set. The optional Chromium set remains separate.


## Container archive profile

`BUILD_MODE=container images/base/build.sh` emits a versioned, gzip-compressed tar archive, a SHA-256 manifest and a package inventory. Use the matching architecture. Compress with up to four pigz workers on hosts that have it, falling back to gzip. Keep both the parallel compressor and the desktop video packages outside the minimal rootfs. The archive holds the root tree directly with numeric ownership. It uses the common `packages.txt`, guest agent and command-line tools. The VM build also takes `vm-packages.txt` and its existing graphics and browser inputs. Disk layout, boot and bundled desktop requirements below apply to the VM artifact. The minimal archive contains neither Chromium nor the desktop stack.

For containers supporting `env.packages`, §4 uses one desired list in `space.env.toml`. Each name occurs once, optionally constrained by `~` or `=`. Reject malformed lists before changing the file or removing software. Expand the API's desktop and browser sets into regular entries. Removing a set removes those explicit entries even if added individually. The server serializes changes per space and reads the latest file when a request runs. Reconcile at start and after changes, including an empty list. Alpine owns dependency resolution through one virtual world entry, `.turnpanel-env`. Remove only dependencies no longer required by the base or other entries. Inspect the installed database after changes. Failed changes retain desired state for retry. Never run a setup script as part of this operation.

Every regular space boots the same read-only **base image**, plus its own **data disk**. What a space adds to the system is recorded in its **environment file**, so a new base image can be applied without losing anything.

## 1. Contents

Alpine Linux (the latest stable release when the image is built), for both `arm64` and `amd64`:

| Group | Packages |
|---|---|
| TurnPanel | `tp-guest` (guest-agent.md), the `turnpanel` CLI, pi with TurnPanel's pi extension (pinned to the version the server ships), the per-space CA hook (vm-networking.md §4) |
| Runtimes | Node.js (current LTS), Python 3 with `pip` and `uv` |
| Tools | `git`, `gh` (checksum-pinned upstream release, secrets.md §6), `openssh-client`, `curl`, `ca-certificates`, `bash`, `coreutils`, `ripgrep`, `jq`, `less`, `nftables`, `e2fsprogs`, `tzdata` |
| Agent browser | Chromium (Alpine's), DejaVu and Liberation fonts, `Xvfb`, and for the live view (browser.md §3) voxl at `/usr/lib/turnpanel/voxl` (MIT, built from the commit pinned in `recipe.env` with `guest/voxl-turnpanel.patch` and no PulseAudio; its runtime libraries are Alpine's `x264-libs`, `opus` and `libyuv`) with GStreamer (`gstreamer-tools`, base, good for `ximagesrc`, ugly for `x264enc`) kept as the guest agent's fallback when voxl is missing; the `tp-browser` user |
| GPU | Mesa's virtio Vulkan driver (`mesa-vulkan-virtio`, Venus), `vulkan-loader` and `vulkan-tools` (`vulkaninfo`), for spaces given the GPU (space-runtime.md §4). The driver itself is rebuilt from Mesa's source (the version Alpine ships, pinned with its SHA-256 in `recipe.env`) with libkrun's 16 KiB alignment patch (`guest/venus-16k-align.patch`, not upstream), without which Vulkan fails on a Mac; Alpine's package supplies its manifest and libraries. The build tools stay in the build machine |
| Compatibility | Debian's glibc runtime (`libc6`, `libstdc++6`, `libgcc-s1` from Debian 13, pinned with their SHA-256 in `recipe.env`) in `/usr/lib/<triplet>`, with glibc's loader at the path glibc programs ask for (`/lib/ld-linux-aarch64.so.1`, `/lib64/ld-linux-x86-64.so.2`), so glibc-built programs some harnesses ship (Cursor's agent: its own Node and native add-ons) run as they are; `/usr/lib/turnpanel/glibc-ldd` lists their libraries. Musl programs never look in that folder. `gcompat` was dropped in `base-2026.10.3`: it lacks `fcntl64`, and with that added Cursor's Node still aborted and its add-ons crashed under it. A glibc program that needs a library besides these finds musl's copy in `/lib` and fails; add its glibc build beside the others. `libstdc++` and `libgcc` stay for Alpine's own programs |

Compilers (`build-base`) and anything else are added per space through the environment file (§4), not shipped to every space.

**Size budget:** the compressed download must stay under 400 MB. Measured with the browser in (`base-2026.10.2`, aarch64): the file is 1.98 GB (it was 520 MB without the browser) and compresses to 455 MB with gzip -6 and 349 MB with zstd -19. Chromium is about 300 MB installed, and it drags in Mesa and LLVM (about 200 MB; Chromium never uses them with the GPU off, but `Xvfb` links `libGL`, and deleting the libraries made it fail to start, so they stay), GTK, ffmpeg and ICU data. Trimming ideas that were not tried: `icu-data-full` to `icu-data-en`, an X server without GL. So the budget holds only if the image is distributed compressed with zstd (or xz), not gzip, and it is (§6.1): `base-2026.10.5` was 1.92 GB, a third of it empty space left by shrinking the work file system, and compressed to 325 MB with zstd -19 (decided 2026-10-30: the image is made at its exact size and published compressed).

## 2. Disks

| Disk | Mounted at | Contents | Lifetime |
|---|---|---|---|
| **Base** (read-only, shared by every space on the node) | `/` (lower layer) | §1 | Replaced by image updates (§5) |
| **Data** (one per space, sparse, `disks/data.img`) | `/home`, `/work`, `/opt`, and the system upper layer | Members' homes, shared work, harness installs, packages the space added | The space's life; quota from the space's resources |
| **Space folder** (virtio-fs from the host) | `/space` | TurnPanel's files: instruction files, memory, skills, `bin`, apps, attachments, `space.env.toml` | The space's life; small files only |
| **Granted host folders** (virtio-fs) | `/mnt/<name>` | Folders an admin shared | Until removed |

`tp-guest` assembles the root file system with **overlayfs**, one mount per system folder (`/etc /usr /var /lib /bin /sbin /root`): the base image's folder as the lower layer and `/system-upper/<folder>` on the data disk as the upper layer. `/opt` is an overlay too, over the base image's `/opt` (pi) with `/opt` on the data disk as its upper folder, so harness installs persist across image updates while the base's own pi stays visible. `/system-upper/.base-image` records the image version the layer was made for. Packages a space installs land in the upper layer; that layer is **disposable** and rebuilt from the environment file whenever the base changes (§5). `/home`, `/work` and `/opt` are plain directories on the data disk and are never discarded.

The base image is one raw ext4 file system without a journal, mounted read-only as `/dev/vda` (libkrun mounts it as the root through `krun_set_root_disk_remount`). libkrunfw's kernel (6.12) also supports EROFS, so a smaller, compressed image remains possible; ext4 was chosen because the build can make it with tools Alpine ships. The data disk is `/dev/vdb`: `tp-guest` makes an ext4 file system on it if it is blank, never touches a disk that holds anything else, and grows the file system to the disk's size at every boot.

## 3. The space folder

```
/space/
  AGENTS.md  SOUL.md  USER.md  HEARTBEAT.md     instruction files
  memory/    MEMORY.md and one file per memory
  skills/    one folder per skill (SKILL.md, scripts/, references/)
  bin/       the space's programs, on PATH for jobs and runs
  automations/  one TOML file per automation (automations.md)
  apps/      installed apps' code (their databases live on the host, data-schemas.md §3)
  .jobs/     per-job attachments
  space.env.toml
  .env/      setup script and its resources (§4)
```

## 4. The environment file

`/space/space.env.toml` records everything a space adds to the base image. It is the only way system-level changes persist.

```toml
version = 1

[packages]
apk = ["build-base", "postgresql16-client", "ffmpeg"]

[harnesses]
# installed into /opt/harnesses/<name> on the data disk
claude-code = "latest"
codex = "0.120.0"

[setup]
# optional; run as root after packages, on every rebuild
script = ".env/setup.sh"
```

- **Changing it:** through `space.env.add` / `space.env.remove` (Manage) or the space's Runtime page; harness entries through the Tools page. Editing the file directly also works; the change is picked up and applied the same way.
- **Applying it:** `tp-guest` (as root) installs packages with `apk`, installs or updates harnesses, then runs the setup script, streaming output to the Runtime page. A failure leaves the previous state running and shows the error. When the base image changes the agent reinstalls the file's packages by itself at boot, but never runs the setup script: it runs only when the server asks (`env.apply` with `runSetup`) after an admin approved it. Harness installs are the harness adapters' job, not the agent's.
- **The setup script runs as root,** so changing it needs a **space admin**: a change made any other way is held as pending until an admin applies it. Packages and harness versions don't need an admin, because installing a package from Alpine's repositories doesn't give a member another member's credentials.
- **Members can't install system packages any other way** (no root, no `sudo`, guest-agent.md §4). Per-user installs in their home need nothing.

## 5. Versions and updates

- **Version names** are `base-<year>.<month>.<n>` (for example `base-2026.11.1`), with a signed manifest listing each architecture's image, its SHA-256, the Alpine release, and the versions of `tp-guest`, the CLI, pi and Chromium.
- **Where it comes from:** the official build points `baseImage` at `<releases base>/base-images` (an R2 bucket; distribution.md §4.1), so the manifest is at `<baseImage url>/<version>/manifest-<arch>.json` (`latest` when no version is named), a signed manifest (name, version, image address, SHA-256, key id, signature); the signature is checked against `BASE_IMAGE_PUBLIC_KEYS` in `packages/config` (set at build time by the official build, the same release key that signs the add-on) before a byte is downloaded and the hash after, and the file is moved into place only when both pass (a build from source has neither a base address nor a key, so it takes images from a file, and asking it to download one answers that plainly). Progress is on the `workspace:image` stream topic and the state is in `machine.get`. New spaces in an official app get its pinned image version once downloaded. Source builds use the newest version on the node (`<data>/images/current` names it); older versions stay until no space uses them.
- **First run:** the node downloads the current image for its architecture (through the config module's URL, never a hard-coded address), verifies the signature and hash, and stores it in `<data>/images/<version>.img`. It does this by itself, alongside the setup readiness page: on start and every 15 minutes while the node lacks the app's pinned image (or any image in a source build), a machine that can run VMs starts the download unless one is running, so a download cut short (offline, the computer asleep) is tried again. A space that couldn't start because the node had no image yet starts as soon as the download finishes; one stopped by hand since stays stopped. Air-gapped installs, a build from source and a server given an image file (`base_image`) download nothing; air-gapped installs import an image file instead.
- **A space started before its image is here** (decided 2026-11-17, ticket #185) never fails for it, however it was started (made, Resume, restored from the archive, the node starting): the space manager records it as waiting (`space.waitingForImage`, and `space.start` answers `waitingForImage: true`), asks for the download at once (`BaseImages.ensure`) rather than at the next retry, and starts it when the download finishes. The space shows "Preparing the space environment… 62%" from `machine.get`'s download, or, when the download failed, what went wrong and **Retry** (`baseImage.download`, admins; others are told TurnPanel tries again by itself). No message sends anyone to Settings > Updates to download an image by hand; that page stays informational (versions, re-download, rollback).
- **Downloads resume and retry:** what was downloaded is kept beside the image as `<version>.img.download` (with a note of its address and hash), so a download cut short asks for the rest with a `Range` request (a server that answers with the whole file starts it again). A network failure (a dropped connection, DNS, a 5xx) is tried again after 5, 15 and 45 seconds; then the download is `failed` with `reason: "network"` and plain words, and the 15-minute retry carries on. A full disk is `reason: "disk"` ("There isn't enough free disk space…") and is not retried at once. Bytes that fail the signed hash or size are discarded, never resumed.
- **Ready:** a node is ready to hand over when it can start a space without waiting for its image: `BaseImages.readiness()` is ready when the image new spaces boot is on the disk (or the configuration names an image file, or the node runs no sandboxes). `turnpanel status --json` has `ready` (healthy and the image here) and `baseImage` (the readiness, with download progress), and `GET /api/v1/health/ready` answers 200, or 503 with the same, without signing in. TurnPanel Cloud's provisioning waits for `ready` before it reports a new computer as ready (or bakes the image into the machine image at `<data>/images/`), so a new cloud computer never reaches its owner without the image its spaces need. Personal and server installs start the download on first start, before onboarding's first space, and show its progress under every setup page.
- **Each space records the version it runs** (`spaces.image_version`). New spaces get the newest image on their node.
- **Knowing a newer image is out:** the node reads the app's pinned manifest, or `latest` in a source build (signature checked) on start and once a day, and `machine.get` reports `baseImage.available`, the published version when it is newer than every version on the node, or null (none newer, not checked yet, air-gapped, or no image address in a build from source). Moving the app pin downloads the selected image for new spaces; daily checks alone never trigger a download. Settings > Updates offers the download and the per-space updates (screens.md §7).
- **Updating a space:** (`space.image.update`) an admin applies an update from the Runtime page, and a failed boot puts the space back on the image it had, with the failure audited as `image.updated`; or the organization's update policy does it in a maintenance window. The VM stops (jobs handled as in jobs.md §6), boots on the new base with an empty system upper layer, `tp-guest` reapplies the environment file, and the space is ready. The previous image is kept on the node until every space using it has updated successfully, so a failed update rolls back to it.
- **Security updates** are published as new base versions; the Runtime page shows when a space's image is behind, and how far.
- **Reminding** (decided 2026-11-03): a regular space is **behind** when the newest image on its node (`latestImageVersion` on the space) is newer than the one it runs; that is the image `space.image.update` can move it to (an image published but not downloaded yet is offered in Settings > Updates first). `latestImageRelease` carries that version's release metadata (§6.1), kept by the node beside the image as `<data>/images/<version>.release.json` when it reads the version's manifest (the daily check or the download), and removed with the image.
  - **The prompt:** for someone allowed to update the space (`space.image.update`: a space admin or an organization admin), opening it shows a card in the frame's notice slot, the same place and style as the app's "Update available" card (distribution.md, "Update badges"). It names the space, the new version and the one it runs, a "Security update" chip for a security release, and the release's "what's new" line and link. **Update space** opens a confirmation that says the VM restarts on the new image, about how long that takes, what stays, that a failed boot goes back to the old image, and what happens to running jobs (jobs.md §6); with jobs running it also offers **Update when jobs finish**, which watches the space's jobs while TurnPanel is open and starts once none runs (Cancel and Update now stay on the card). While it runs the card shows the step (stopping, starting on the new image, setting up the environment file again, read from the VM's live status) with the time taken, and then the result (updated, rolled back, or not updated with the reason and Try again) until it is closed. A running or just finished update stays on the card whatever space is open.
  - **Later** (or Escape in the card) puts the prompt off for that space for 24 hours, or 1 hour for a security release, counted from when it was pressed; a newer version prompts again at once. It is kept per person in this browser (`turnpanel.ui.<person>.imageSnooze`).
  - **The quiet indicator:** whoever can see a behind space gets a small dot on its rail tile, in the space's own colour, or the warning colour for a security release, and the space's Runtime settings say it is behind, with the release's notes. Its accessible name says "a base image update is available", and for someone who can't update it adds "Ask an admin to update this space", which the Runtime page says too in place of the Update button. Both stay until the space runs the newest image, whatever "Later" said.
  - **One card at a time:** a space update that is running or has a result shows first, then the app's own update, then the prompt; the prompt waits until the app's card is dismissed. Organization admins have every behind space in one list with **Update all** in Settings > Updates (screens.md §7).

## 6. Building the image

- Built in CI (when CI exists; until then, by a maintainer's script, `images/base/build.sh`) from a declarative recipe in `images/base/`: Alpine's minirootfs is booted as a throwaway VM with `turnpanel-vmm` and, inside it, the packages are installed with `apk --root` into a freshly formatted disk image, TurnPanel's components are copied in, and the finished tree is written with `mkfs.ext4 -d` into a new file system of exactly the size it needs (`out/base.img` in the shared folder), with a tenth spare inodes and nothing else spare: it is read-only. Shrinking the work file system with `resize2fs -M` instead left a third of the image empty. No container engine and no root on the host are needed. On Linux with root and no KVM (GitHub's arm64 runners), `BUILD_MODE=chroot` runs the same build as root in a chroot on a loop device instead of the VM, and makes the same image. A build produces an image for the CPU it runs on, with a manifest (`out/<version>-<arch>.json`) and the list of installed packages (`out/<version>-<arch>.packages`), which is the input to the sources bundle.
- **GitHub CLI:** `build.sh` uses the same `packaging/github-cli.lock.json` version and architecture-specific archive SHA-256 as server/desktop packaging, installing its binary at `/usr/local/bin/gh` and its MIT licence under `/usr/share/licenses/github-cli/`. The version is recorded in the image manifest. VM and container spaces use this same base. Release CI smoke tests the real binary version and `gh auth status` through the real per-invocation TurnPanel wrapper, against local TLS and credential-route fixtures, for two members and token rotation without real GitHub credentials.
- **Reproducible inputs:** pinned Alpine release and package versions, pinned TurnPanel component versions, recorded in the manifest.
- **A sources bundle is published with every image**: the source packages (Alpine's `aports`) for every GPL-licensed package in the image, the libkrunfw kernel source and configuration, and the licence notices. This is required because the image and libkrunfw ship GPL software in binary form.

Fresh builds and development refreshes require the bundled pi extension at `/usr/lib/turnpanel/pi-extension/src/index.ts`. The builder installs the extension tree as root with directories at `0755` and files at `0644`, independent of staging permissions. Every job user must be able to load the extension that enforces tool approvals without being able to modify it.

For local development, `pnpm dev` keeps the existing image when the SHA-256 fingerprint in its adjacent `.inputs` file matches. The fingerprint covers the built guest agent, bundled TurnPanel CLI, pi extension package and non-test source, image recipe and guest files, and the GitHub CLI pins and bundler. Touching an input or switching branches with identical inputs keeps the image. An existing image without a stamp uses the previous timestamp check once and records the fingerprint when it is available. After a successful rebuild, the development script fingerprints the inputs again because the build can regenerate the CLI and guest agent.

Dev guest builds omit Go's VCS stamp so an unrelated commit cannot change the guest binary. To avoid recompiling Mesa and voxl for a TurnPanel-only edit, dev caches one pristine full image per architecture under `out/cache/dev-<arch>/`. Its key covers the same inputs except the guest binary, bundled CLI and pi extension. On a matching key, dev copies the template, checks the copy against the full build's SHA-256, and replaces those three components, removing deleted extension files. The guest verifies the installed files, regenerates the inventory and checks filesystem integrity and free space before the host publishes the image and new manifest. A missing, incompatible or damaged template or failed refresh triggers a full build. Release builds always start with a blank disk.

### 6.1 Signing and publishing

- **Where:** Cloudflare R2, under `v2/base-images/` in the releases bucket. The official build's base-image address is `<releases base>/base-images`, so core fetches `<address>/<version|latest>/manifest-<arm64|amd64>.json`. Layout:

  ```
  v2/base-images/<version>/<version>-<aarch64|x86_64>.img        immutable
  v2/base-images/<version>/<version>-<aarch64|x86_64>.img.zst    immutable, the same image compressed with zstd -19
  v2/base-images/<version>/<version>-<aarch64|x86_64>.packages   immutable, the sources bundle's input
  v2/base-images/<version>/manifest-<arm64|amd64>.json           immutable
  v2/base-images/latest/manifest-<arm64|amd64>.json              written last, the same manifest as the newest version's
  ```

  A published version is never replaced: the publisher refuses if its versioned manifest exists. `latest` is written only after everything it points at is in place. The image address inside the manifest is the public one (`<R2 public base>/v2/base-images/<version>/<file>`); that host is a repository variable and is never written in this repository.
- **Release metadata:** the manifest may carry `release`: `security` (true for a security or critical release, which spaces can put off for an hour at most instead of a day, §5 "Reminding"), `notes` (a line of "what's new", up to 280 characters) and `notesUrl` (an `https` page). `publish.mjs` writes it from `--security`, `--notes` and `--notes-url`, and the workflow from its `security`, `notes` and `notes_url` inputs; a release that says nothing leaves it out. It isn't signed: it only decides how long the prompt can be put off and what it says, shown as plain text, and core keeps a link only when it is an `https` address.
- **The manifest** is what `fetchManifest` and `verifyAsset` read (`apps/server/src/reaching/signed-download.ts`): `name` (`turnpanel-base-image`), `version`, `url`, `sha256`, `size`, `keyId` and `signature`, plus `arch` and `components` for people, and `compressed` (`url`, `format: "zstd"`, `size`), the copy servers download. `compressed` isn't signed and needn't be: `downloadSigned` unpacks it as it arrives, hashes what it writes against the signed `sha256`, stops past the signed `size`, and falls back to the plain image when the copy is missing. A server that doesn't know `compressed` (before 2026-10-30) downloads the plain image, which is why it stays published. Progress counts compressed bytes. The signature is Ed25519, base64, over the UTF-8 text `turnpanel-asset-v1\n<name>\n<version>\n<sha256>` (the base image form; the add-on's manifest signs `<version>:<sha256>` instead). The key is the one release key that also signs add-on manifests; its public half is in `BASE_IMAGE_PUBLIC_KEYS` beside the add-on's.
- **`images/base/publish.mjs`** compresses the image (zstd level 19, one thread, a few minutes), writes and signs the manifest from a finished build and uploads with the AWS CLI. Its tests check the manifest with core's own `verifyAsset`, and download it with `fetchManifest` and `downloadSigned`. `--dry-run` writes the manifest and prints what it would upload.
- **How it is published:** by the private release repository’s base-image workflow, run by hand: it builds each architecture on a Linux runner of its own CPU in chroot mode (no KVM needed), publishes from `main` only (any other branch signs with a throwaway key and uploads nothing), skips an architecture whose version is already published, and keeps the `.packages` file as a workflow artifact too. `images/base/publish.mjs` can also publish a build from a developer machine (`images/base/README.md`, "Publishing").
- **Secrets and variables:** `TURNPANEL_RELEASE_SIGNING_KEY` (secret, base64 32-byte seed), `TURNPANEL_RELEASE_KEY_ID`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL` (variables), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID` (secrets).


## 7. App release image dependency

Every nightly, beta and stable app release first resolves a completed base image for its source commit. `config/base-image.json` owns the baked input paths, architectures and minimum rollback retention. Development ticket jobs compute their board flag from that policy. Compare against the last completed image commit, not the last app release. A force input is allowed, but a completed image for the same commit is reused.

A changed image is versioned with the existing date-based scheme, tagged, built and smoke tested for both architectures before app builds start. Architecture assets and signed manifests are immutable; advance latest only after all targets pass signature and public availability verification. Record version, commit, full changelog, security flag, previous image and run URL. Keep at least five previous images (currently retain all). GitHub has no access to the Development board, so image releases do not update tickets.

The official app embeds an immutable `baseImageVersion`; download and availability checks use this pin rather than the independently moving latest pointer. On app upgrade the node may download the pin for new spaces; this does not restart existing spaces or discard their data. A configured local image file and air-gap policy take precedence. Source builds without a pin retain latest behavior. Channel manifests and release notes identify the selected image. An explicit completed-image input permits rollback through a new app release. Fail any image prerequisite before app publication. See `docs/release-pipeline.md` for recovery, credentials and evidence.

## 8. Combined update continuation

Settings' combined update (`distribution.md` §4.3) downloads only the product release's pinned image after that server is successfully installed. An explicitly requested manifest must name that exact version, even when the manifest has a valid signature. The previous image and selected image in the latest combined run are retained by node pruning for recovery. Space application continues to use the existing image lifecycle and rollback; no second runtime or image store is introduced.

### Optional Wayland desktop

Keep the launcher, wallpaper, Sway, the desktop driver and graphical runtime out of the default container archive. The desktop set adds a software-rendered Wayland session, bottom panel with a launcher opening above it, fonts, file manager, terminal and capture tools. Keep the existing X11 browser viewer dependencies in this optional set during the transition. Chromium stays in the independent browser set. Preparing a desktop transfers the small profile from the server. The optional desktop set includes wl-clipboard for text exchange and Python bindings for image processing and accessibility.
