#!/usr/bin/env bash
# Build the Linux AppImage's VM and container helpers against the desktop runner's libc.
set -euo pipefail

out="$(realpath "$1")"
case "$2" in
  x64) goarch=amd64 ;;
  arm64) goarch=arm64 ;;
  *) echo "Unsupported Linux desktop architecture: $2" >&2; exit 1 ;;
esac

root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
prefix="$work/krun"
pins="$root/packaging/docker/Dockerfile"
krun_tag="v$(sed -n 's/^ARG LIBKRUN_VERSION=//p' "$pins")"
firmware_tag="v$(sed -n 's/^ARG LIBKRUNFW_VERSION=//p' "$pins")"
gvproxy_tag="v$(sed -n 's/^ARG GVPROXY_VERSION=//p' "$pins")"

mkdir -p "$out/bin" "$out/lib"
make -C "$root/apps/guest-agent" "linux-$goarch"
install -m 755 "$root/apps/guest-agent/dist/turnpanel-sandbox-linux-$goarch" "$out/bin/turnpanel-sandbox"
install -m 755 "$root/apps/guest-agent/dist/tp-guest-linux-$goarch" "$out/bin/tp-guest-linux-$goarch"

git clone --quiet --depth 1 --branch "$gvproxy_tag" https://github.com/containers/gvisor-tap-vsock "$work/gvtap"
(
  cd "$work/gvtap"
  CGO_ENABLED=0 GOOS=linux GOARCH="$goarch" go build -trimpath -ldflags "-s -w" -o "$out/bin/gvproxy" ./cmd/gvproxy
)

"$root/packaging/scripts/build-libkrunfw.sh" install "$firmware_tag" "$prefix"
git clone --quiet --depth 1 --branch "$krun_tag" https://github.com/containers/libkrun "$work/libkrun"
(
  cd "$work/libkrun"
  make -j"$(nproc)" BLK=1 NET=1
  make install BLK=1 NET=1 PREFIX="$prefix"
)
krun_link="$(find "$prefix" -name libkrun.so -print -quit)"
test -n "$krun_link"
LIBKRUN_LIB_DIR="$(dirname "$krun_link")" "$root/apps/vmm/build.sh"
install -m 755 "$root/apps/vmm/dist/turnpanel-vmm" "$out/bin/turnpanel-vmm"

# Tauri stages regular files, so install the libraries under their SONAMEs without symlinks.
for library in libkrun.so.1 libkrunfw.so.5; do
  source="$(find "$prefix" -name "$library" -print -quit)"
  test -n "$source"
  install -m 755 "$source" "$out/lib/$library"
done
# libkrun opens libkrunfw by name, so it needs its own search path.
# shellcheck disable=SC2016
patchelf --set-rpath '$ORIGIN' "$out/lib/libkrun.so.1"
"$out/bin/turnpanel-vmm" --version
"$out/bin/turnpanel-sandbox" --probe
