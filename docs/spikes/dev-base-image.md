# Why a dev base image rebuild takes three minutes

On commit `11bd8496`, a build with a populated download cache took **191.5 seconds**. Mesa and voxl together took **143.0 seconds (75%)**. Installing the TurnPanel guest agent, CLI and pi extension took about 0.03 seconds.

## When dev pays that cost

[`scripts/dev.mjs`](../../scripts/dev.mjs) skips the build when the image and its adjacent `.inputs` fingerprint match. A change to any one input runs the entire [image recipe](../../images/base/build.sh). Running the recipe directly always builds. Two ways to miss the cache during ordinary development are worth distinguishing.

- The bundled CLI includes the API tool registry. A tool change can legitimately change the CLI bytes. The local previous build and the profiled build had different CLI hashes.
- The guest binary contains Go's Git revision, commit time and dirty flag. A checkout alone doesn't rebuild the agent. When the freshness check does run Make, even an unrelated commit can change the binary. In a temporary Git repository with identical guest sources across an empty commit, the Linux arm64 agent hashes changed from `95b05788` to `a70757c4`. With `-buildvcs=false` both were `7dd6d335`. This explains a possible extra trigger. It would not prevent a real CLI change from rebuilding the image.

## Where the time goes

One Apple silicon macOS build, Alpine aarch64, two vCPUs, 4096 MiB RAM. I ran a temporary copy of the recipe under `images/` with its own output directory and a copy of `out/cache`. I timestamped host output with a monotonic clock and logged guest uptime around unpacking, configuring, compiling, packing and checking. The clock starts at `bash build.sh` and excludes the dev server's freshness checks. Network and compiler times will vary.

| Stage | Seconds | What repeats |
| --- | ---: | --- |
| Host preparation and VM startup | 2.35 | Includes 0.64 for guest build and 0.16 for CLI bundle |
| Filesystem tools and Alpine target packages | 13.77 | Fresh root and package downloads |
| Mesa Venus | 57.75 | Dependencies 6.69, unpack and patch 10.05, Meson 7.03, Ninja 33.96, install 0.02 |
| voxl | 85.29 | Dependencies and setup 2.92, Cargo 82.33 including crate downloads, install and check 0.04 |
| glibc and GitHub CLI | 5.29 | Almost all spent waiting for gh to print its version |
| TurnPanel files | 0.03 | Install already built files |
| pi | 6.64 | npm installs 121 packages |
| Configuration, inventory and cleanup | 0.60 | Includes component version checks |
| Final filesystem | 15.38 | Mostly copying the tree into a new 1440 MiB ext4 image |
| Shutdown and host finishing | 4.43 | Includes SHA-256 and manifest generation |

The host caches the Mesa and voxl **source archives**. The [guest recipe](../../images/base/guest/build-inside.sh) builds both in temporary memory filesystems, including Cargo's registry and target directory. The VM starts fresh each time. Caching downloads alone leaves most of the cost intact.

Two smaller costs were independently reproducible.

- In the same VM, `chroot /target /usr/local/bin/gh --version` wrote terminal queries to the console and took 5.06 seconds. Redirecting stdout to a file took 0.03 seconds. Capture the result once and reuse it for the manifest. The later bare `gh` lookup failed because the build PATH excludes `/usr/local/bin`, leaving the recorded version empty.
- On the same image, `shasum -a 256` took 2.71 seconds and `openssl dgst -sha256` took 0.61 seconds with identical output. The second read may benefit from the filesystem cache.

## Dev reuse experiment

Updating a disposable copy of the previous local image took **4.63 seconds** including 2.69 seconds for the usual host checksum. I cloned the image with macOS `cp -c`, booted the build VM, mounted the copy, replaced the extension directory and reran the recipe's TurnPanel installation steps. I compared the binaries and extension tree against the inputs, ran CLI and gh version checks, unmounted and passed `e2fsck -fn`.

This measures image refresh with prebuilt inputs. It excludes compiling, validating the cache key, generating a manifest and booting a space. It does not establish Linux copy performance or release equivalence.

## Recommended order

1. Give dev a separate cache for the expensive dependencies. Key it by architecture and all recipe inputs except the guest binary, bundled CLI and extension. Keep a pristine template and update a private copy using shared installation steps. Validate size, inodes, files and filesystem before publishing the new image and metadata. Fall back to a full build on incompatible inputs, insufficient space or failed validation. Keep release builds clean.
2. Use stable Go build metadata for dev in both the freshness check and the recipe. Test a branch switch with unchanged sources, a real guest edit, a registry change and an extension file deletion.
3. Capture the absolute-path gh version once. If full builds remain frequent, cache the patched native artifacts by architecture, source, patches, compiler flags, toolchain and library versions. Keep licences and patches in the image on cache hits.

## Implemented dev path

With the shared installer and cache validation in place, a full build took 189.05 seconds on the same Mac. A refresh after adding an extension file took 5.56 seconds, including template verification, guest and CLI builds, filesystem checks and manifest generation. A second refresh removing files took 5.46 seconds. These timings exclude the dev server's other startup work.

I booted the first refreshed image with libkrun, read the new extension file through the guest agent as a space member and ran echo. The package inventory matched the clean build, the image hash matched the new manifest and the manifest recorded GitHub CLI 2.106.1.
