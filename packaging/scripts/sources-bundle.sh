#!/usr/bin/env bash
# Builds the sources bundle published next to every release (docs/specs/distribution.md section 6):
# the exact Linux kernel source, config and patches libkrunfw builds, libkrunfw's own source, and the
# build recipes and sources of every Alpine package in the base image.
#
#   packaging/scripts/sources-bundle.sh --version 1.2.3 \
#       --libkrunfw-tag v5.2.0 \
#       --packages images/base/out/base-2026.10.2-aarch64.packages [--packages <another arch>] \
#       --alpine-branch 3.24 [--fetch-upstream] [--out dist/turnpanel-1.2.3-sources.tar.gz]
#
# Needs curl, git, tar and make. --fetch-upstream also downloads each package's upstream source
# tarballs with abuild, so run that step inside an Alpine container (the release workflow does):
#   docker run --rm -v "$PWD:/w" -w /w alpine:3.24 sh -c 'apk add bash curl git tar make abuild && packaging/scripts/sources-bundle.sh ...'
# The .packages files are what images/base/build.sh writes: one `apk list --installed` line per
# package, `name-version arch {origin} (licence) [installed]`.
set -euo pipefail

version="" tag="" branch="" out="" fetch=0
packages=()
while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --libkrunfw-tag) tag="$2"; shift 2 ;;
    --packages) packages+=("$2"); shift 2 ;;
    --alpine-branch) branch="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --fetch-upstream) fetch=1; shift ;;
    *) echo "sources-bundle.sh: unknown option $1" >&2; exit 2 ;;
  esac
done
if [ -z "$version" ] || [ -z "$tag" ] || [ -z "$branch" ] || [ ${#packages[@]} -eq 0 ]; then
  echo "sources-bundle.sh: needs --version, --libkrunfw-tag, --alpine-branch and at least one --packages file." >&2
  exit 2
fi
root="$(cd "$(dirname "$0")/../.." && pwd)"
out="${out:-$root/dist/turnpanel-$version-sources.tar.gz}"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
dir="$work/turnpanel-$version-sources"
mkdir -p "$dir"/{libkrunfw,kernel,alpine/aports,alpine/upstream}

# 1. libkrunfw: its source at the tag we ship, and the kernel it builds.
git clone --quiet --depth 1 --branch "$tag" https://github.com/containers/libkrunfw "$work/libkrunfw"
rm -rf "$work/libkrunfw/.git"
# The kernel TurnPanel ships also has its own patches (packaging/libkrunfw/README.md), added the way every build adds them.
"$root/packaging/scripts/build-libkrunfw.sh" prepare "$work/libkrunfw"
cp -a "$work/libkrunfw/." "$dir/libkrunfw/"
# The Makefile names the kernel tarball it downloads (KERNEL_VERSION = linux-X.Y.Z). The exact source,
# the config (config-libkrunfw_*) and the patches (patches/) all go into the bundle.
kver="$(sed -n 's/^KERNEL_VERSION *= *\(linux-[0-9.]*\).*/\1/p' "$work/libkrunfw/Makefile" | head -1)"
[ -n "$kver" ] || { echo "sources-bundle.sh: could not find KERNEL_VERSION in libkrunfw's Makefile at $tag." >&2; exit 1; }
major="${kver#linux-}"; major="${major%%.*}"
curl -fsSL -o "$dir/kernel/$kver.tar.xz" "https://cdn.kernel.org/pub/linux/kernel/v${major}.x/$kver.tar.xz"
cp "$work"/libkrunfw/config-libkrunfw_* "$dir/kernel/" 2>/dev/null || true
cp -a "$work/libkrunfw/patches" "$dir/kernel/patches" 2>/dev/null || true
echo "$kver from libkrunfw $tag" > "$dir/kernel/VERSION"

# 2. Alpine: every installed package's origin (the source package it was built from), with its
# APKBUILD, patches and, with --fetch-upstream, the upstream tarballs.
git clone --quiet --depth 1 --branch "${branch}-stable" https://gitlab.alpinelinux.org/alpine/aports "$work/aports"
: > "$dir/alpine/PACKAGES.txt"
for f in "${packages[@]}"; do cat "$f" >> "$dir/alpine/PACKAGES.txt"; done
sort -u -o "$dir/alpine/PACKAGES.txt" "$dir/alpine/PACKAGES.txt"
origins="$(sed -n 's/.*{\([^}]*\)}.*/\1/p' "$dir/alpine/PACKAGES.txt" | sort -u)"
[ -n "$origins" ] || { echo "sources-bundle.sh: no packages found in the .packages files. Rebuild the base image." >&2; exit 1; }
missing=0
for o in $origins; do
  src=""
  for repo in main community; do [ -f "$work/aports/$repo/$o/APKBUILD" ] && src="$work/aports/$repo/$o" && break; done
  if [ -z "$src" ]; then echo "missing: $o" >> "$dir/alpine/MISSING.txt"; missing=1; continue; fi
  mkdir -p "$dir/alpine/aports/$o"; cp -a "$src/." "$dir/alpine/aports/$o/"
  if [ "$fetch" = 1 ]; then
    # abuild downloads the files named in the APKBUILD's source= into SRCDEST and checks their checksums.
    ( cd "$src" && SRCDEST="$dir/alpine/upstream" abuild -F fetch ) || { echo "fetch failed: $o" >> "$dir/alpine/MISSING.txt"; missing=1; }
  fi
done
[ "$missing" = 0 ] || { echo "sources-bundle.sh: some sources are missing (see alpine/MISSING.txt in the bundle). A release must not ship without them." >&2; mkdir -p "$(dirname "$out")"; tar -C "$work" -czf "$out.incomplete" "turnpanel-$version-sources"; exit 1; }

cat > "$dir/README.txt" <<TXT
TurnPanel $version: corresponding source for the GPL and similar components in the release.
kernel/       the Linux kernel source libkrunfw builds, with its config and patches (TurnPanel's own included)
libkrunfw/    libkrunfw at $tag, with TurnPanel's kernel patches added to patches/
alpine/       the packages in the base image: PACKAGES.txt lists them, aports/ holds each source
              package's build recipe and patches, upstream/ the original source tarballs
TXT
mkdir -p "$(dirname "$out")"
tar -C "$work" -czf "$out" "turnpanel-$version-sources"
( cd "$(dirname "$out")" && sha256sum "$(basename "$out")" > "$(basename "$out").sha256" )
echo "wrote $out"
