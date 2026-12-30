#!/usr/bin/env bash
# Builds the base image for this machine's architecture (docs/specs/base-image.md section 6).
#
#   BUILD_MODE=container ./build.sh [--preload tree ...]   build a minimal rootfs archive
#   ./build.sh                  build the legacy VM image into out/
#   BUILD_DNS=9.9.9.9 ./build.sh   use another resolver inside the build VM (default 1.1.1.1)
#
# How it works: Alpine's minirootfs is unpacked into a folder and booted as a throwaway VM with
# turnpanel-vmm (libkrun). Inside it, build-inside.sh makes an ext4 file system on a blank disk
# image and installs Alpine's packages, TurnPanel's pieces and pi into it, as real root, so file
# ownership and device files come out right without root on the host. The VM uses libkrun's own
# networking to reach Alpine's and npm's servers; that is a developer build step, not something
# TurnPanel does at run time.
#
# Needs on the host: curl, tar, shasum, node, go, and the built turnpanel-vmm
# (apps/vmm/build.sh; this script runs it if the binary is missing). Output goes to out/, which is
# not committed:
#   out/<IMAGE_VERSION>-<arch>.img        the read-only base layer (raw ext4)
#   out/<IMAGE_VERSION>-<arch>.json       manifest: hash, size, versions
#   out/<IMAGE_VERSION>-<arch>.packages   every installed package with its version
# A VM boots only an image for the CPU it runs on, so build each architecture on a matching host.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# shellcheck disable=SC1091
. "$HERE/recipe.env"
IMAGE_VERSION="${RELEASE_IMAGE_VERSION:-$IMAGE_VERSION}"
[[ "$IMAGE_VERSION" =~ ^base-[0-9]{4}\.[0-9]{1,2}\.[0-9]+$ ]] || { echo "build.sh: invalid image version" >&2; exit 1; }

case "$(uname -m)" in
  arm64 | aarch64) ARCH=aarch64 GOARCH=arm64 ;;
  x86_64 | amd64) ARCH=x86_64 GOARCH=amd64 ;;
  *) echo "build.sh: unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac
SHA_VAR="ALPINE_SHA256_$ARCH"
ALPINE_SHA256="${!SHA_VAR:-}"
if [ -z "$ALPINE_SHA256" ]; then
  echo "build.sh: recipe.env has no ALPINE_SHA256_$ARCH. Take it from $ALPINE_MIRROR/v$ALPINE_BRANCH/releases/$ARCH/latest-releases.yaml." >&2
  exit 1
fi

OUT="$HERE/out"
CACHE="$OUT/cache"
WORK="$OUT/work"
VMM="${TP_VMM:-$REPO/apps/vmm/dist/turnpanel-vmm}"
# vm (the default) boots Alpine in a libkrun VM, which needs a hypervisor: a Mac, or Linux with /dev/kvm. chroot
# runs the same build in a chroot on a loop device instead, for a Linux machine with root (sudo) and no KVM, such as
# GitHub's arm64 runners. Both make the same image.
BUILD_MODE="${BUILD_MODE:-vm}"
case "$BUILD_MODE" in
  vm|container) ;;
  chroot) [ "$(uname -s)" = Linux ] || { echo "build.sh: BUILD_MODE=chroot works on Linux only." >&2; exit 1; } ;;
  *) echo "build.sh: BUILD_MODE is vm, container or chroot, not $BUILD_MODE." >&2; exit 1 ;;
esac
SUDO=""
[ "$BUILD_MODE" = chroot ] && [ "$(id -u)" != 0 ] && SUDO=sudo
BUILD_DNS="${BUILD_DNS:-1.1.1.1}"
NAME="$IMAGE_VERSION-$ARCH"
EXT=img
if [ "$BUILD_MODE" = container ]; then
  EXT=tar.gz
  NAME="$NAME-container"
  WORK="$OUT/container-work"
  if [ "$#" -gt 0 ]; then
    [ "$1" = --preload ] && [ "$#" -gt 1 ] || { echo "Expected --preload <apk packages...>" >&2; exit 2; }
    shift
    for package in "$@"; do
      [[ $package =~ ^[a-z0-9][a-z0-9+_.-]*$ ]] || { echo "Invalid preloaded package" >&2; exit 2; }
    done
    NAME="$IMAGE_VERSION-$ARCH-offline-container"
  fi
fi
REFRESH=false
if [ "${1:-}" = --refresh-dev ]; then
  [ -z "${RELEASE_IMAGE_VERSION:-}" ] || { echo "Cannot refresh a release image" >&2; exit 1; }
  REFRESH=true
fi

for tool in curl tar shasum node go; do
  command -v "$tool" >/dev/null 2>&1 || { echo "build.sh: $tool is required." >&2; exit 1; }
done
[ "$BUILD_MODE" != vm ] || [ -x "$VMM" ] || "$REPO/apps/vmm/build.sh"

echo "==> guest agent"
make -C "$REPO/apps/guest-agent" "linux-$GOARCH" >/dev/null
GUEST="$REPO/apps/guest-agent/dist/tp-guest-linux-$GOARCH"

echo "==> turnpanel CLI"
# One JavaScript file the image's Node runs (cli.md section 6). It needs the workspace's packages installed.
[ -d "$REPO/node_modules" ] || { echo "build.sh: run pnpm install first; the turnpanel CLI is built from the workspace." >&2; exit 1; }
pnpm -C "$REPO/apps/cli" --silent bundle
CLI="$REPO/apps/cli/dist/turnpanel.mjs"

echo "==> Alpine $ALPINE_VERSION minirootfs ($ARCH)"
mkdir -p "$CACHE"
TARBALL="alpine-minirootfs-$ALPINE_VERSION-$ARCH.tar.gz"
if [ ! -f "$CACHE/$TARBALL" ]; then
  curl -fsSL -o "$CACHE/$TARBALL.part" "$ALPINE_MIRROR/v$ALPINE_BRANCH/releases/$ARCH/$TARBALL"
  mv "$CACHE/$TARBALL.part" "$CACHE/$TARBALL"
fi
echo "$ALPINE_SHA256  $CACHE/$TARBALL" | shasum -a 256 -c - >/dev/null \
  || { echo "build.sh: $TARBALL does not match the pinned SHA-256. Delete it from $CACHE and try again, or update recipe.env if Alpine re-issued it." >&2; exit 1; }

echo "==> preparing the build VM"
$SUDO rm -rf "$WORK"
mkdir -p "$WORK/bootstrap" "$WORK/share/out"
tar -xzf "$CACHE/$TARBALL" -C "$WORK/bootstrap" 2>/dev/null
printf 'nameserver %s\n' "$BUILD_DNS" > "$WORK/bootstrap/etc/resolv.conf"
cp "$HERE/recipe.env" "$HERE/packages.txt" "$WORK/share/"
if [ "$BUILD_MODE" != container ]; then
  cat "$HERE/vm-packages.txt" >> "$WORK/share/packages.txt"
elif [ "$#" -gt 0 ]; then
  printf '%s\n' "$@" > "$WORK/share/preload"
fi
printf '\nIMAGE_VERSION=%s\n' "$IMAGE_VERSION" >> "$WORK/share/recipe.env"
cp "$CLI" "$WORK/share/turnpanel.mjs"
cp "$GUEST" "$WORK/share/tp-guest"
mkdir -p "$WORK/share/pi-extension"
cp "$REPO/packages/pi-extension/package.json" "$WORK/share/pi-extension/"
(cd "$REPO/packages/pi-extension" && tar -cf - --exclude='*.test.*' src) | tar -xf - -C "$WORK/share/pi-extension"
cp "$HERE/guest/install-pi-extension.sh" "$HERE/guest/build-inside.sh" "$HERE/guest/glibc-programs" "$HERE/guest/venus-16k-align.patch" \
  "$HERE/guest/voxl-turnpanel.patch" "$WORK/share/"
if $REFRESH; then
  echo "==> updating TurnPanel files on a private copy of the dev template"
  mv "$CACHE/dev-$ARCH/refresh.img" "$WORK/base.img"
  touch "$WORK/share/refresh-dev"
else
if [ "$BUILD_MODE" != container ]; then
echo "==> Mesa $MESA_VERSION source, for the Venus driver"
MESA_TARBALL="mesa-$MESA_VERSION.tar.xz"
if [ ! -f "$CACHE/$MESA_TARBALL" ]; then
  curl -fsSL -o "$CACHE/$MESA_TARBALL.part" "https://archive.mesa3d.org/$MESA_TARBALL"
  mv "$CACHE/$MESA_TARBALL.part" "$CACHE/$MESA_TARBALL"
fi
echo "$MESA_SHA256  $CACHE/$MESA_TARBALL" | shasum -a 256 -c - >/dev/null \
  || { echo "build.sh: $MESA_TARBALL does not match the pinned SHA-256. Delete it from $CACHE and try again." >&2; exit 1; }

echo "==> voxl ${VOXL_COMMIT:0:12} source, the live view's encoder"
VOXL_TARBALL="voxl-$VOXL_COMMIT.tar.gz"
if [ ! -f "$CACHE/$VOXL_TARBALL" ]; then
  curl -fsSL -o "$CACHE/$VOXL_TARBALL.part" "https://github.com/tembo/voxl/archive/$VOXL_COMMIT.tar.gz"
  mv "$CACHE/$VOXL_TARBALL.part" "$CACHE/$VOXL_TARBALL"
fi
echo "$VOXL_SHA256  $CACHE/$VOXL_TARBALL" | shasum -a 256 -c - >/dev/null \
  || { echo "build.sh: $VOXL_TARBALL does not match the pinned SHA-256. Delete it from $CACHE and try again." >&2; exit 1; }

fi
# Use the same upstream release and checksum pins as packaged servers, for both image architectures.
case "$ARCH" in
  aarch64) GH_PLATFORM=linux-arm64 ;;
  x86_64) GH_PLATFORM=linux-x64 ;;
esac
node "$REPO/scripts/bundle-github-cli.mjs" --platform "$GH_PLATFORM" --out "$WORK/share/github-cli"

if [ "$BUILD_MODE" != container ]; then
cp "$CACHE/$MESA_TARBALL" "$WORK/share/mesa.tar.xz"
cp "$CACHE/$VOXL_TARBALL" "$WORK/share/voxl.tar.gz"

fi
echo "==> Debian glibc $GLIBC_VERSION ($ARCH)"
# Unpacked here, where tar is; build-inside.sh copies the libraries in. A .deb is an ar archive whose data.tar.*
# holds the files; node reads the ar part, since not every host has ar.
DEBS_VAR="GLIBC_DEBS_$ARCH"
mkdir -p "$WORK/share/glibc"
for entry in ${!DEBS_VAR}; do
  deb_path="${entry%%=*}"
  deb_sha="${entry#*=}"
  deb="$(basename "$deb_path")"
  if [ ! -f "$CACHE/$deb" ]; then
    curl -fsSL -o "$CACHE/$deb.part" "$GLIBC_MIRROR/$deb_path"
    mv "$CACHE/$deb.part" "$CACHE/$deb"
  fi
  echo "$deb_sha  $CACHE/$deb" | shasum -a 256 -c - >/dev/null \
    || { echo "build.sh: $deb does not match the pinned SHA-256. Delete it from $CACHE and try again." >&2; exit 1; }
  DEB="$CACHE/$deb" OUTFILE="$WORK/data.tar" node -e '
const fs = require("fs");
const data = fs.readFileSync(process.env.DEB);
if (data.subarray(0, 8).toString() !== "!<arch>\n") throw new Error(`${process.env.DEB} is not a .deb`);
for (let i = 8; i < data.length; ) {
  const name = data.subarray(i, i + 16).toString().trim().replace(/\/$/, "");
  const size = Number(data.subarray(i + 48, i + 58).toString().trim());
  i += 60;
  if (name.startsWith("data.tar")) fs.writeFileSync(process.env.OUTFILE, data.subarray(i, i + size));
  i += size + (size % 2);
}
'
  tar -xf "$WORK/data.tar" -C "$WORK/share/glibc"
  rm -f "$WORK/data.tar"
done
[ "$BUILD_MODE" = container ] || truncate -s "${BUILD_DISK_MIB}M" "$WORK/base.img"
fi

if [ "$BUILD_MODE" = container ]; then
  bash "$HERE/build-container.sh" "$WORK"
else
CONFIG="$WORK/vm.json"
HERE_JSON="$WORK" node -e '
const w = process.env.HERE_JSON;
const cfg = {
  vcpus: 2, memoryMiB: 4096,
  rootDir: w + "/bootstrap",
  disks: [{ id: "base", path: w + "/base.img" }],
  shares: [{ tag: "build", path: w + "/share", kind: "granted" }],
  network: { mode: "tsi" },
  exec: { path: "/bin/sh", args: ["-c", "mkdir -p /build && mount -t virtiofs build /build && exec /bin/sh /build/build-inside.sh"] },
  consoleOutput: w + "/console.log",
  protected: { dataDir: w + "/nonexistent-data-dir" },
};
require("fs").writeFileSync(w + "/vm.json", JSON.stringify(cfg, null, 2));
'

if [ "$BUILD_MODE" = chroot ]; then
  echo "==> building in a chroot (this downloads from Alpine and npm; a few minutes)"
  B="$WORK/bootstrap"
  LOOP=$($SUDO losetup -f --show "$WORK/base.img")
  # Everything mounted under the build root, deepest first: a failed build leaves its own mounts (/target and its
  # /dev, /proc, /sys) behind as well as these.
  cleanup() {
    # The build root itself is not a mount point, so mounts are matched by path, not with findmnt -R.
    { findmnt -n -l -o TARGET 2>/dev/null || true; } | awk -v b="$B/" 'index($0, b) == 1' | sort -r |
      while read -r m; do $SUDO umount -l "$m" 2>/dev/null || true; done
    $SUDO losetup -d "$LOOP" 2>/dev/null || true
  }
  trap cleanup EXIT
  $SUDO mkdir -p "$B/build" "$B/dev" "$B/proc" "$B/sys"
  $SUDO mount --bind "$WORK/share" "$B/build"
  $SUDO mount --bind /dev "$B/dev"
  $SUDO mount -t proc proc "$B/proc"
  $SUDO mount -t sysfs sysfs "$B/sys"
  set +e
  $SUDO env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root TP_BUILD_DEVICE="$LOOP" TP_BUILD_CHROOT=1 \
    chroot "$B" /bin/sh /build/build-inside.sh 2>&1 | tee "$WORK/console.log"
  RC=${PIPESTATUS[0]}
  set -e
  cleanup
  trap - EXIT
  # The chroot wrote as root; hand back what the rest of this script reads and moves.
  $SUDO chown -R "$(id -u):$(id -g)" "$WORK/share" "$WORK/base.img"
  if [ "$RC" -ne 0 ] || [ "$(cat "$WORK/share/out/status" 2>/dev/null)" != "ok" ]; then
    echo "build.sh: the chroot build failed (exit $RC). See $WORK/console.log." >&2
    exit 1
  fi
else
echo "==> building inside the VM"
: > "$WORK/console.log"
tail -n +1 -f "$WORK/console.log" 2>/dev/null &
TAIL=$!
trap 'kill $TAIL 2>/dev/null || true' EXIT
set +e
"$VMM" "$CONFIG" &
VM=$!
# build-inside.sh syncs the disk and then writes "ok" before it powers off. An x86-64 guest can't power off
# ("Power off not available: System halted instead") and would wait forever, so once "ok" is there the VM gets a
# short grace period and is then ended. A failed build ends the VM itself, as before.
while kill -0 $VM 2>/dev/null; do
  if [ "$(cat "$WORK/share/out/status" 2>/dev/null)" = "ok" ]; then
    for _ in $(seq 15); do kill -0 $VM 2>/dev/null || break; sleep 1; done
    kill $VM 2>/dev/null
    break
  fi
  sleep 2
done
wait $VM
RC=$?
# Ended by us after a finished build: that is success, not the signal's exit status.
[ "$(cat "$WORK/share/out/status" 2>/dev/null)" = "ok" ] && RC=0
set -e
sleep 1
kill $TAIL 2>/dev/null || true
if [ "$RC" -ne 0 ] || [ "$(cat "$WORK/share/out/status" 2>/dev/null)" != "ok" ]; then
  echo "build.sh: the build VM failed (exit $RC). See $WORK/console.log." >&2
  exit 1
fi
fi

fi
echo "==> finishing"
# A refresh updates the private work disk directly. A full build packs a new filesystem.
if $REFRESH; then
  mv "$WORK/base.img" "$WORK/share/out/base.img"
fi
SIZE=$(cat "$WORK/share/out/size-bytes")
[ "$(wc -c < "$WORK/share/out/base.img" | tr -d ' ')" = "$SIZE" ] || { echo "build.sh: the image isn't the size the build reported" >&2; exit 1; }
SHA=$(node -e '
const hash = require("node:crypto").createHash("sha256");
require("node:fs").createReadStream(process.argv[1]).on("data", chunk => hash.update(chunk))
  .on("end", () => console.log(hash.digest("hex")));
' "$WORK/share/out/base.img")
EXT="$EXT" NAME="$NAME" SHA="$SHA" SIZE="$SIZE" OUT="$WORK/share/out" VERSIONS="$WORK/share/out/versions.txt" \
  IMAGE_VERSION="$IMAGE_VERSION" ARCH="$ARCH" node -e '
const fs = require("fs");
const e = process.env;
const versions = Object.fromEntries(fs.readFileSync(e.VERSIONS, "utf8").trim().split("\n").map((l) => l.split("=")));
fs.writeFileSync(`${e.OUT}/${e.NAME}.json`, JSON.stringify({
  version: e.IMAGE_VERSION, arch: e.ARCH, file: `${e.NAME}.${e.EXT}`, sha256: e.SHA, sizeBytes: Number(e.SIZE),
  format: e.EXT === "tar.gz" ? "rootfs.tar.gz" : "ext4, read-only, no journal", components: versions,
  builtAt: new Date().toISOString(),
}, null, 2) + "\n");
'
# Publish only after validation and manifest generation. Never overwrite a mounted inode.
rm -f "$OUT/$NAME.inputs"
mv "$WORK/share/out/packages.lock" "$OUT/$NAME.packages"
mv "$WORK/share/out/$NAME.json" "$OUT/$NAME.json"
mv "$WORK/share/out/base.img" "$OUT/$NAME.$EXT"
rm -f "$WORK/base.img"
$SUDO rm -rf "$WORK/bootstrap"
echo "built $OUT/$NAME.$EXT ($((SIZE / 1048576)) MiB)"
cat "$OUT/$NAME.json"
