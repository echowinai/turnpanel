#!/usr/bin/env bash
# Turns a Linux tarball (build-linux-tarball.sh) into a systemd-sysext image (distribution.md section 1), the form
# TurnPanel Cloud's computers run it in on Flatcar, and any systemd 254 or later machine can load it.
#
#   packaging/scripts/build-sysext.sh <turnpanel-<version>-linux-<cpu>.tar.gz> [out-dir]
#
# Needs only the tarball (it carries turnpanel-setup.service since the version that added this script), so it can
# run on the machine that loads the image.
# Writes <out-dir>/turnpanel-<version>-<arch>.raw (default dist/) and its SHA-512 beside it. The image is squashfs
# (squashfs-tools), which every kernel that loads extensions reads; Flatcar LTS 4081 has no EROFS driver (seen
# 2026-11-10). SYSEXT_FS=erofs makes EROFS instead (erofs-utils), for kernels known to have it. The image holds:
#   /usr/lib/turnpanel/                 the tarball's programs, read-only; install.sh --sysext does the machine's part
#   /usr/lib/systemd/system/            turnpanel.service, turnpanel-recover.service and turnpanel-setup.service, with
#                                       the paths of /usr/lib/turnpanel and TURNPANEL_INSTALL=sysext
#   /usr/bin/turnpanel                  the CLI
#   /usr/lib/extension-release.d/extension-release.turnpanel
# No Caddy and no self-updater: the web server isn't run and a new version is a new image. SYSEXT_OS (default
# flatcar) is the extension's ID=, `_any` for any distribution; it names SYSEXT_LEVEL (default 1.0, Flatcar's) and no
# VERSION_ID, so an OS update keeps it loaded.
# Load it with: ln -s <image> /etc/extensions/turnpanel.raw && systemd-sysext refresh && systemctl daemon-reload,
# then systemctl enable --now turnpanel.service.
set -euo pipefail
tarball="${1:?usage: build-sysext.sh <turnpanel-<version>-linux-<cpu>.tar.gz> [out-dir]}"
out="${2:-dist}"
name="$(basename "$tarball" .tar.gz)"
version="$(echo "$name" | sed -n 's/^turnpanel-\(.*\)-linux-\(x64\|arm64\)$/\1/p')"
cpu="${name##*-}"
[ -n "$version" ] || { echo "build-sysext.sh: $tarball isn't named turnpanel-<version>-linux-<x64|arm64>.tar.gz" >&2; exit 2; }
case "$cpu" in x64) arch=x86-64 ;; arm64) arch=arm64 ;; esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tree="$work/tree"
mkdir -p "$tree/usr/lib" "$tree/usr/bin" "$tree/usr/lib/systemd/system" "$tree/usr/lib/extension-release.d"
tar -xzf "$tarball" -C "$work"
src="$work/$name"
( cd "$src" && sha256sum --quiet -c SHA256SUMS ) || { echo "build-sysext.sh: the tarball's files don't match its SHA256SUMS" >&2; exit 1; }

mv "$src" "$tree/usr/lib/turnpanel"
lib="$tree/usr/lib/turnpanel"
units="$lib/systemd"
# The web server isn't run from an extension (reaching through the proxy socket only), and nothing updates it in place.
rm -f "$lib/bin/caddy"
for unit in turnpanel.service turnpanel-recover.service; do
  sed -e 's|/opt/turnpanel|/usr/lib/turnpanel|g' -e 's|^Environment=TURNPANEL_INSTALL=system$|Environment=TURNPANEL_INSTALL=sysext|' \
    "$units/$unit" > "$tree/usr/lib/systemd/system/$unit"
done
grep -q '^Environment=TURNPANEL_INSTALL=sysext$' "$tree/usr/lib/systemd/system/turnpanel.service" ||
  { echo "build-sysext.sh: turnpanel.service no longer sets TURNPANEL_INSTALL=system; update this script" >&2; exit 1; }
cp "$units/turnpanel-setup.service" "$tree/usr/lib/systemd/system/"
mkdir -p "$tree/usr/lib/systemd/system/turnpanel.service.d"
cat > "$tree/usr/lib/systemd/system/turnpanel.service.d/10-setup.conf" <<'EOF'
# The machine's own part (the account, folders, key, container setup) before every start; see turnpanel-setup.service.
[Unit]
Requires=turnpanel-setup.service
After=turnpanel-setup.service

[Service]
# As install.sh's containers.conf says (space-runtime.md section 9), here too: that file is written by
# turnpanel-setup once a boot, so an update would only reach it at the next reboot, and this one comes with the
# extension. A restore (a backup's or a move's) puts back setgid folders such as /srv/turnpanel and the setuid
# programs in a container's own system, which RestrictSUIDSGID refuses (found 2026-11-13).
RestrictSUIDSGID=no
EOF
rm -rf "$units"
ln -s ../lib/turnpanel/bin/turnpanel "$tree/usr/bin/turnpanel"
{
  echo "ID=${SYSEXT_OS:-flatcar}"
  # A named OS also needs VERSION_ID or SYSEXT_LEVEL to match; a level (Flatcar's is 1.0 across its versions) keeps
  # the image loaded through OS updates, where VERSION_ID would tie it to one.
  [ "${SYSEXT_OS:-flatcar}" = _any ] || echo "SYSEXT_LEVEL=${SYSEXT_LEVEL:-1.0}"
  echo "ARCHITECTURE=$arch"
  # The units are part of the image, so systemd reloads when it is merged or unmerged.
  echo "EXTENSION_RELOAD_MANAGER=1"
} > "$tree/usr/lib/extension-release.d/extension-release.turnpanel"

mkdir -p "$out"
image="$out/turnpanel-$version-$arch.raw"
rm -f "$image"
case "${SYSEXT_FS:-squashfs}" in
  squashfs)
    command -v mksquashfs >/dev/null || { echo "build-sysext.sh: install squashfs-tools (mksquashfs)" >&2; exit 1; }
    mksquashfs "$tree" "$image" -all-root -noappend -quiet -comp zstd
    ;;
  erofs)
    command -v mkfs.erofs >/dev/null || { echo "build-sysext.sh: install erofs-utils (mkfs.erofs)" >&2; exit 1; }
    mkfs.erofs --quiet --all-root -zlz4hc "$image" "$tree"
    ;;
  *) echo "build-sysext.sh: SYSEXT_FS is squashfs or erofs" >&2; exit 2 ;;
esac
( cd "$out" && sha512sum "$(basename "$image")" > "$(basename "$image").sha512" )
echo "wrote $image"
