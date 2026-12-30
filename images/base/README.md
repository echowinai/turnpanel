# Base image

The read-only base layer every regular space boots (docs/specs/base-image.md). It is Alpine Linux with Node.js, Python, git and the tools the spec lists, TurnPanel's guest agent at `/usr/lib/turnpanel/tp-guest`, the `turnpanel` CLI (`apps/cli` bundled into one file at `/usr/lib/turnpanel/turnpanel.mjs`, run with the image's Node) and pi pinned under `/opt/pi`. Each space adds its own data disk on top (see "How a space boots").

Container builds skip the X11 and voxl builds. The optional desktop installs a prebuilt Wayland recorder with x264. Install pigz on the Linux build host for parallel gzip compression. On a Mac, TURNPANEL_LIMA_NAME selects the prepared Linux instance.

The legacy VM image also holds the agent browser (docs/specs/browser.md): Chromium, fonts, `Xvfb`, GStreamer with the x264 encoder, and the `tp-browser` user that owns the browser's profile. That made the image about three times bigger (520 MB to 1.6 to 2 GB; see docs/specs/base-image.md section 1 for the numbers and why).

## Building

`pnpm dev` skips unchanged images. Its first full build saves a template under `images/base/out/cache/dev-<arch>/`. Subsequent guest agent, CLI and pi extension edits refresh a verified copy of that template. The refresh still needs Alpine's filesystem tools. On filesystems without copy-on-write, allow space for one extra image plus a working copy. A recipe change or invalid template causes a full build. Running `images/base/build.sh` directly always makes a fresh image.

```sh
brew install slp/krun/virglrenderer-krun slp/krun/libkrunfw slp/krun/libkrun slp/krun/gvproxy   # macOS, once
apps/vmm/build.sh                                                      # the VM helper, once
images/base/build.sh
```

You need `curl`, `tar`, `shasum`, `node` and `go` on the host. The build downloads from Alpine's mirror and npm's registry: it is a developer build step, not something TurnPanel does while it runs. A full build can take several minutes and writes, under `images/base/out/` (not committed):

| File | What |
|---|---|
| `<version>-<arch>.img` | the image: one raw ext4 file system, no journal, about 2 GB with the browser |
| `<version>-<arch>.json` | manifest: SHA-256, size, Alpine, Node, Python, uv, git, pi and `tp-guest` versions |
| `<version>-<arch>.packages` | every installed Alpine package with its version (the input to the sources bundle) |

The result is for the CPU of the machine that built it (`aarch64` on Apple silicon, `x86_64` elsewhere). A VM boots only an image for its own CPU, so build each architecture on a matching host or CI runner. `ALPINE_SHA256_x86_64` in `recipe.env` is empty until the first x86-64 build; take it from Alpine's `latest-releases.yaml` as the comment there says.

Use it by putting the file where the runtime looks, `<data>/images/<version>.img`, or point `LibkrunRuntime`'s `imagePath` at it. The real-VM test (`apps/server/src/runtime/libkrun-runtime.vm.test.ts`) finds it in `out/` by itself.

## How the build works

No container engine and no root are needed on the host. `build.sh`:

1. builds `tp-guest` for Linux (`apps/guest-agent`, `make linux-<arch>`);
2. downloads Alpine's minirootfs, checks it against the SHA-256 pinned in `recipe.env`, and unpacks it into a folder;
3. boots that folder as a throwaway VM with `turnpanel-vmm` (libkrun's own networking, 2 vCPUs, 4 GiB: Mesa's Venus driver is built in memory), with a blank disk image attached and `out/work/share/` mounted at `/build`;
4. inside the VM, `guest/build-inside.sh` makes the ext4 file system, installs `packages.txt` with `apk --root`, copies in `tp-guest`, the bundled CLI, the pi extension (from `packages/pi-extension`) and installs pi with npm, then writes the finished tree into a new file system of exactly the size it needs (`mkfs.ext4 -d`, to `out/work/share/out/base.img`) and powers off;
5. back on the host, that file becomes `out/<version>-<arch>.img` and the manifest is written. The disk image the VM worked on is scratch and is deleted.

Because everything inside runs as real root in a real Linux, file ownership and permissions are right without `fakeroot` or `sudo`. If the build fails, `out/work/console.log` has the VM's output.

## What changes where

| To change | Edit |
|---|---|
| Alpine release, pi version, image version name | `recipe.env` |
| Packages in the image | `packages.txt` |
| What is installed or configured inside | `guest/build-inside.sh` |

Pinned: the Alpine release and the minirootfs hash (Alpine's own signed repositories vouch for the packages the build installs), the pi version, the `tp-guest` source in this repository. Alpine package versions are whatever the release's repositories hold at build time and are recorded in `.packages`; pin them by building from a mirror snapshot when reproducibility to the byte is needed.

## How a space boots

`turnpanel-vmm` attaches the base image read-only as `/dev/vda` and the space's data disk (`<data>/spaces/<id>/disks/data.img`, sparse, sized by the space's quota) as `/dev/vdb`. libkrun mounts `/dev/vda` read-only as the root and starts `/usr/lib/turnpanel/tp-guest`, which:

1. makes an ext4 file system on a blank data disk and mounts it at `/data`, then grows the file system to the disk's size;
2. lays a writable overlay over `/etc /usr /var /lib /bin /sbin /root` with its upper layer in `/data/system-upper` (emptied when the base image version changes, then the packages in `space.env.toml` are installed again), and over `/opt` with `/data/opt` as its upper folder;
3. bind-mounts `/data/home` and `/data/work` (group `space`, setgid) and mounts the host's space folder at `/space` (virtio-fs tag `space`) and granted folders at `/mnt/<name>`;
4. creates the `space-runner` user, brings up `eth0` on gvproxy's network, writes `/etc/hosts` for `turnpanel.internal` and loads the egress rules (docs/specs/vm-networking.md section 3);
5. connects to the host over vsock and waits for requests.

The space environment file `/space/space.env.toml` records what a space adds (`[packages] apk = [...]`, `[harnesses]`, `[setup] script`). `env.apply` installs its packages and, only when the server asks after an admin approved it, runs the setup script as root (docs/specs/base-image.md section 4).

## Known gaps

- The per-space CA hook is only a folder (`/usr/local/share/ca-certificates`).
- Chromium and the live view stack are not installed.
- The sources bundle belongs to the release workflow. Signing and publishing the image is below.

## Publishing

Official builds download the image from R2 (docs/specs/base-image.md section 6.1). `publish.mjs` signs a finished build and uploads it:

```sh
node images/base/publish.mjs --version base-2026.10.3 --arch aarch64 \
  --key-file <release key seed> --key-id <id> --bucket <bucket> --base-url <public base> --account-id <R2 account>
```

The key file holds a base64 32-byte Ed25519 seed (what the add-on's `scripts/keygen.sh` writes). The AWS CLI reads the R2 token from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. `--dry-run` writes the manifest to `out/publish/<version>-<arch>/` and prints what would be uploaded, without needing the CLI or credentials. Every option has an environment form: `TURNPANEL_RELEASE_SIGNING_KEY`, `TURNPANEL_RELEASE_KEY_ID`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL`, `R2_ACCOUNT_ID`. A published version is refused a second time; bump `IMAGE_VERSION` in `recipe.env`.

The private release repository’s base-image workflow builds and publishes both images on GitHub's Linux runners (run it by hand on main), with `BUILD_MODE=chroot`: the same build, run as root in a chroot on a loop device instead of a libkrun VM, so it needs no KVM (GitHub's arm64 runners have none). `BUILD_MODE=chroot images/base/build.sh` works on any Linux machine with `sudo`; the default, `vm`, is what a Mac uses.


## Automatic app releases

App releases call the reusable base-image workflow first. The shared policy, version allocation, smoke tests, publication barrier, CI settings, retention and rollback are documented in [the release pipeline](../../docs/release-pipeline.md). `RELEASE_IMAGE_VERSION` overrides the development recipe version during CI builds; local builds still use `recipe.env`.

GitHub CLI comes from the checksum-pinned upstream release in `packaging/github-cli.lock.json`, shared with server and desktop builds. Both image architectures install it at `/usr/local/bin/gh` with its MIT licence. `versions.txt` records its version. The release smoke test checks `gh --version` and authenticated `gh auth status` with local fixtures, two members and live token rotation. Run `pnpm exec tsc -b packages/config` before invoking `scripts/smoke-base-image.mjs` directly; the smoke test imports the production GitHub wrapper and needs host `openssl` and `ip`. Existing spaces receive gh through a base image update.
