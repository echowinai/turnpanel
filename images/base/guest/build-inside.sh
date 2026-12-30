#!/bin/sh
# Runs inside the build VM (a bare Alpine minirootfs booted with libkrun), as root. It makes the
# base image from Alpine's package repositories and the TurnPanel pieces in /build: installed on /dev/vda (or
# TP_BUILD_DEVICE), then written at its exact size to /build/out/base.img.
# Started by ../build.sh; not meant to be run by hand.
set -eu

BUILD=/build
# A VM's init sets no PATH, and gcc finds its own folder, and from it cc1, through PATH.
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
# The disk the image is made on: the VM's /dev/vda, or the loop device build.sh attached in chroot mode.
DEV="${TP_BUILD_DEVICE:-/dev/vda}"
. "$BUILD/recipe.env"
STATUS="$BUILD/out/status"
mkdir -p "$BUILD/out"
echo failed > "$STATUS"

say() { echo "build-inside: $*"; }

if [ ! -f "$BUILD/container-build" ]; then
say "installing the tools that make the file system"
apk add --no-cache e2fsprogs e2fsprogs-extra xz >/dev/null

if [ ! -f "$BUILD/refresh-dev" ]; then
say "making the work file system"
# Everything is installed here, then copied into a file system of exactly the size it needs at the end
# (mkfs.ext4 -d): shrinking this one instead (resize2fs -M) left a third of the image empty. A real ext4, not
# a folder of the build machine's, so owners and modes are exactly what the packages set.
mkfs.ext4 -q -F -m 0 -O ^has_journal -E lazy_itable_init=0 "$DEV"
fi
mkdir -p /target
mount "$DEV" /target
fi
mkdir -p /target/dev /target/proc /target/sys /target/etc/apk
mount --bind /dev /target/dev
mount -t proc proc /target/proc
mount -t sysfs sysfs /target/sys

ARCH=$(apk --print-arch)
if [ ! -f "$BUILD/refresh-dev" ]; then
cat > /target/etc/apk/repositories <<REPOS
$ALPINE_MIRROR/v$ALPINE_BRANCH/main
$ALPINE_MIRROR/v$ALPINE_BRANCH/community
REPOS
cp /etc/resolv.conf /target/etc/resolv.conf

PACKAGES=$(sed -e 's/#.*//' "$BUILD/packages.txt" | tr -s ' \t\n' ' ')
say "installing Alpine $ALPINE_VERSION packages: $PACKAGES"
# shellcheck disable=SC2086
apk add --no-progress --root /target --initdb --arch "$ARCH" --keys-dir /etc/apk/keys \
  --repositories-file /target/etc/apk/repositories --no-cache $PACKAGES

if [ ! -f "$BUILD/container-build" ]; then
say "building Mesa $MESA_VERSION's Venus driver with the 16 KiB alignment patch"
# Alpine's mesa-vulkan-virtio (from packages.txt) brings the driver's manifest and libraries; its driver is replaced
# by this build, without which Vulkan fails on a Mac (guest/venus-16k-align.patch, base-image.md section 1). Only
# the Vulkan driver is built, with tools installed here in the build machine's own root, never in the image.
apk add --no-cache build-base meson python3 py3-mako py3-yaml py3-packaging libdrm-dev linux-headers \
  zlib-dev zstd-dev expat-dev bison flex patch >/dev/null
rm -rf /tmp/mesa && mkdir -p /tmp/mesa
# In memory: in the VM build, / is a folder shared from the host, whose file times run a little ahead of the
# VM's clock, and meson stops on that ("Clock skew detected"). The source and a Vulkan-only build fit in 1 GiB.
mount -t tmpfs -o size=1g tmpfs /tmp/mesa
tar -xJf "$BUILD/mesa.tar.xz" -C /tmp/mesa --strip-components=1
(cd /tmp/mesa && patch -p1 < "$BUILD/venus-16k-align.patch")
meson setup /tmp/mesa/build /tmp/mesa --prefix=/usr --buildtype=release -Db_ndebug=true \
  -Dvulkan-drivers=virtio -Dgallium-drivers= -Dplatforms= -Dopengl=false -Dglx=disabled -Degl=disabled \
  -Dgbm=disabled -Dgles1=disabled -Dgles2=disabled -Dllvm=disabled -Dvideo-codecs= -Dvulkan-layers= \
  -Dtools= -Dbuild-tests=false -Dvalgrind=disabled -Dlibunwind=disabled -Dlmsensors=disabled \
  >/tmp/mesa/setup.log 2>&1 || { tail -40 /tmp/mesa/setup.log; exit 1; }
ninja -C /tmp/mesa/build src/virtio/vulkan/libvulkan_virtio.so >/tmp/mesa/build.log 2>&1 \
  || { tail -40 /tmp/mesa/build.log; exit 1; }
[ -f /target/usr/lib/libvulkan_virtio.so ] || { say "mesa-vulkan-virtio is missing from packages.txt"; exit 1; }
install -m 0755 /tmp/mesa/build/src/virtio/vulkan/libvulkan_virtio.so /target/usr/lib/libvulkan_virtio.so
umount /tmp/mesa && rmdir /tmp/mesa

say "building voxl $(printf %.12s "$VOXL_COMMIT"), the live view's encoder"
# voxl (MIT) watches the virtual display for changes and encodes only those with x264, for the guest agent to carry to
# viewers (browser.md section 3). Its runtime libraries come from packages.txt (x264-libs, opus, libyuv); the Rust
# toolchain and the headers are installed here in the build machine's own root, never in the image. No PulseAudio:
# the image has no desktop audio. Built in memory for the reason Mesa is (the shared folder's clock runs ahead).
# Alpine's libyuv-dev supplies headers. libyuv supplies the unversioned shared object the linker needs.
apk add --no-cache rust cargo clang-libclang x264-dev opus-dev libyuv libyuv-dev esbuild pkgconf patch >/dev/null
rm -rf /tmp/voxl && mkdir -p /tmp/voxl
mount -t tmpfs -o size=2g tmpfs /tmp/voxl
tar -xzf "$BUILD/voxl.tar.gz" -C /tmp/voxl --strip-components=1
(cd /tmp/voxl && patch -p1 < "$BUILD/voxl-turnpanel.patch")
(cd /tmp/voxl \
  && LIBCLANG_PATH=/usr/lib CARGO_HOME=/tmp/voxl/cargo CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_STRIP=true \
     cargo build --release --locked --no-default-features >/tmp/voxl/build.log 2>&1) \
  || { tail -40 /tmp/voxl/build.log; exit 1; }
install -d -m 0755 /target/usr/lib/turnpanel
install -m 0755 /tmp/voxl/target/release/voxl /target/usr/lib/turnpanel/voxl
install -d /target/usr/share/licenses/voxl
install -m 0644 /tmp/voxl/LICENSE /target/usr/share/licenses/voxl/LICENSE
install -m 0644 "$BUILD/voxl-turnpanel.patch" /target/usr/share/licenses/voxl/turnpanel.patch
umount /tmp/voxl && rmdir /tmp/voxl
chroot /target /usr/lib/turnpanel/voxl --version

fi
install -d /target/usr/lib/turnpanel
say "installing Debian's glibc $GLIBC_VERSION for glibc-built programs"
# Some harnesses ship programs built for glibc (Cursor's agent: its own Node and native add-ons). Alpine's gcompat
# can't run them, so the image carries Debian's glibc in Debian's own folder, and glibc's loader at the path those
# programs ask for; musl programs never look there (base-image.md section 1).
case "$ARCH" in
  aarch64) TRIPLET=aarch64-linux-gnu LOADER=/lib/ld-linux-aarch64.so.1 ;;
  x86_64) TRIPLET=x86_64-linux-gnu LOADER=/lib64/ld-linux-x86-64.so.2 ;;
  *) say "no glibc for $ARCH"; exit 1 ;;
esac
cp -a "$BUILD/glibc/usr/lib/$TRIPLET" /target/usr/lib/
chown -R root:root "/target/usr/lib/$TRIPLET"
install -d "/target$(dirname "$LOADER")"
ln -sf "/usr/lib/$TRIPLET/$(basename "$LOADER")" "/target$LOADER"
chroot /target "$LOADER" --version | head -1

# Run after a vendor install script (guest-agent.md section 3); glibc-ldd is the ldd it points glibc programs at.
install -m 0755 "$BUILD/glibc-programs" /target/usr/lib/turnpanel/glibc-programs
printf '#!/bin/sh\n# ldd for glibc-built programs: what glibc loads for them in this image (base-image.md section 1).\nexec %s --list "$@"\n' "$LOADER" \
  > /target/usr/lib/turnpanel/glibc-ldd
chmod 0755 /target/usr/lib/turnpanel/glibc-ldd

say "installing the checksum-pinned GitHub CLI"
install -d /target/usr/local/bin /target/usr/share/licenses/github-cli
install -m 0755 "$BUILD/github-cli/bin/gh" /target/usr/local/bin/gh
install -m 0644 "$BUILD/github-cli/bin/gh.LICENSE" /target/usr/share/licenses/github-cli/LICENSE

# TODO(ca hook): the per-space certificate authority is installed at boot by tp-guest
# (vm-networking.md section 4); the folder it writes to is made here.
install -d /target/usr/local/share/ca-certificates

say "installing pi $PI_VERSION into /opt/pi"
install -d /target/opt/pi
chroot /target /usr/bin/npm install --no-progress --prefix /opt/pi --omit=dev --include=optional --package-lock=false --no-audit --no-fund --loglevel=error \
  "$PI_PACKAGE@$PI_VERSION"
ln -sf /opt/pi/node_modules/.bin/pi /target/usr/local/bin/pi

say "making the agent browser's user"
# tp-browser owns the browser's profile (browser.md section 2). No login shell, no password, and it
# joins the shared `space` group so downloads can land in /work. The profile's real home is
# /data/browser; tp-guest bind-mounts it onto /var/lib/turnpanel/browser when the browser starts.
chroot /target /usr/sbin/addgroup -S space 2>/dev/null || true
install -d /target/var/lib/turnpanel
chroot /target /usr/sbin/adduser -S -D -H -h /var/lib/turnpanel/browser -s /sbin/nologin -G space tp-browser
install -d -m 0700 /target/var/lib/turnpanel/browser
chroot /target /bin/chown tp-browser:space /var/lib/turnpanel/browser

say "making the folders the guest agent mounts onto"
for d in space data work home mnt opt run tmp root; do install -d /target/$d; done
chmod 1777 /target/tmp
chmod 0700 /target/root

say "setting git up for the shared folders"
# Every member works in /work and /space (guest-agent.md section 4): git must trust a repository another member
# made there instead of stopping at "dubious ownership", and keep what it writes into .git group-writable even
# on a file system without the default ACL. A repository in a member's home only gains their private group.
cat > /target/etc/gitconfig <<'GITCONFIG'
[safe]
	directory = /work/*
	directory = /space/*
[core]
	sharedRepository = group
GITCONFIG

else
  # Discard files that have been removed or renamed since the template was made.
  rm -rf /target/usr/lib/turnpanel/pi-extension
fi

say "installing TurnPanel's guest agent"
install -m 0755 "$BUILD/tp-guest" /target/usr/lib/turnpanel/tp-guest
printf '%s\n' "$IMAGE_VERSION" > /target/usr/lib/turnpanel/image-version
say "installing the turnpanel CLI"
# apps/cli bundled into one file (cli.md section 6), run with the image's Node. Programs in the space call TurnPanel's
# tools with it, the space's integrations among them, using the TURNPANEL_URL and TURNPANEL_TOKEN every job and run has.
install -m 0644 "$BUILD/turnpanel.mjs" /target/usr/lib/turnpanel/turnpanel.mjs
printf '#!/bin/sh\nexec /usr/bin/node /usr/lib/turnpanel/turnpanel.mjs "$@"\n' > /target/usr/lib/turnpanel/turnpanel
chmod 0755 /target/usr/lib/turnpanel/turnpanel
install -d /target/usr/local/bin
ln -sf /usr/lib/turnpanel/turnpanel /target/usr/local/bin/turnpanel

say "installing TurnPanel's pi extension"
sh "$BUILD/install-pi-extension.sh" "$BUILD/pi-extension" /target/usr/lib/turnpanel/pi-extension

cmp "$BUILD/tp-guest" /target/usr/lib/turnpanel/tp-guest
cmp "$BUILD/turnpanel.mjs" /target/usr/lib/turnpanel/turnpanel.mjs

say "recording what is in the image"
# Capture stdout so gh doesn't wait for terminal queries on the VM console.
GH_VERSION=$(chroot /target /usr/local/bin/gh --version)
GUEST_VERSION=$(/target/usr/lib/turnpanel/tp-guest -version)
CLI_VERSION=$(chroot /target /usr/local/bin/turnpanel --version)
{
  echo "alpine=$ALPINE_VERSION"
  echo "arch=$ARCH"
  echo "node=$(chroot /target node --version)"
  echo "npm=$(chroot /target npm --version)"
  echo "python=$(chroot /target python3 --version | cut -d' ' -f2)"
  echo "uv=$(chroot /target uv --version | cut -d' ' -f2)"
  echo "git=$(chroot /target git --version | cut -d' ' -f3)"
  echo "gh=$(echo "$GH_VERSION" | head -1 | cut -d' ' -f3)"
  echo "pi=$PI_VERSION"
  echo "glibc=$GLIBC_VERSION"
  if [ ! -f "$BUILD/container-build" ]; then
  echo "voxl=$(printf %.12s "$VOXL_COMMIT") with the TurnPanel patch"
  echo "venus=mesa $MESA_VERSION with the 16 KiB alignment patch"
  echo "chromium=$(chroot /target chromium-browser --version 2>/dev/null | sed 's/^[^0-9]*//' | cut -d' ' -f1)"
  echo "gstreamer=$(chroot /target gst-launch-1.0 --version 2>/dev/null | sed -n 's/^GStreamer //p')"
  echo "x264enc=$(chroot /target gst-inspect-1.0 x264enc >/dev/null 2>&1 && echo yes || echo no)"
  echo "ximagesrc=$(chroot /target gst-inspect-1.0 ximagesrc >/dev/null 2>&1 && echo yes || echo no)"
  fi
  echo "tp-guest=$GUEST_VERSION"
  echo "turnpanel=$CLI_VERSION"
} > "$BUILD/out/versions.txt"
chroot /target apk list --installed 2>/dev/null | sort > "$BUILD/out/packages.lock"

say "cleaning up"
rm -rf /target/var/cache/apk/* /target/root/.npm /target/root/.cache /target/tmp/*
if [ -f "$BUILD/preload" ]; then
  say "caching packages for disconnected containers"
  xargs chroot /target apk --cache-dir /var/cache/apk cache download < "$BUILD/preload"
  echo "preloaded=$(tr '\n' ' ' < "$BUILD/preload")" >> "$BUILD/out/versions.txt"
fi
rm -f /target/etc/resolv.conf
: > /target/etc/resolv.conf

umount /target/sys /target/proc /target/dev
if [ -f "$BUILD/container-build" ]; then exit 0; fi
if [ -f "$BUILD/refresh-dev" ]; then
  IMG="$DEV"
else
mount -o remount,ro /target

say "making the image's file system"
# What the files take, in 4 KiB blocks, plus a little for ext4's own bitmaps and directories; inodes for every
# file with a tenth to spare. A size that turns out too small is tried again 5% bigger. A read-only image needs
# no journal and no room to grow (^resize_inode), and -m 0 reserves nothing for root.
IMG="$BUILD/out/base.img"
USED_KB=$(du -skx /target | cut -f1)
FILES=$(find /target -xdev | wc -l)
INODES=$((FILES + FILES / 10 + 1024))
BLOCKS=$((USED_KB / 4 + USED_KB / 4 / 33 + INODES * 256 / 4096 + 4096))
made=""
for _ in 1 2 3 4 5 6 7 8; do
  rm -f "$IMG"
  if mkfs.ext4 -q -F -L tp-base -b 4096 -m 0 -N "$INODES" -O ^has_journal,^resize_inode \
    -E lazy_itable_init=0 -d /target "$IMG" "$BLOCKS" 2>"$BUILD/out/mkfs.log"; then
    made=yes
    break
  fi
  BLOCKS=$((BLOCKS + BLOCKS / 20))
done
[ -n "$made" ] || { cat "$BUILD/out/mkfs.log" >&2; say "the file system couldn't be made"; exit 1; }
fi
umount /target
e2fsck -fn "$IMG" >/dev/null || { say "the new file system doesn't check out"; exit 1; }
FREE=$(dumpe2fs -h "$IMG" 2>/dev/null | sed -n 's/^Free blocks: *//p')
# mke2fs drops a last block group too small for its own metadata and makes the file that much shorter, so the
# size is what it made, not what was asked for.
BLOCKS=$(dumpe2fs -h "$IMG" 2>/dev/null | sed -n 's/^Block count: *//p')
if [ -f "$BUILD/refresh-dev" ]; then
  FREE_INODES=$(dumpe2fs -h "$IMG" 2>/dev/null | sed -n 's/^Free inodes: *//p')
  [ "$FREE" -gt 0 ] && [ "$FREE_INODES" -gt 0 ] || { say "template is full"; exit 1; }
fi
say "file system: $((BLOCKS * 4 / 1024)) MiB, $((FREE * 4 / 1024)) MiB of it free"
echo $((BLOCKS * 4096)) > "$BUILD/out/size-bytes"

sync
echo ok > "$STATUS"
say "done"
# In chroot mode this is the build machine itself, which must keep running.
[ -n "${TP_BUILD_CHROOT:-}" ] || poweroff -f
