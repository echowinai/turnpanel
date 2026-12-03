#!/usr/bin/env bash
# Builds libkrunfw (the space VM's Linux kernel) with TurnPanel's kernel patches (packaging/libkrunfw/README.md).
# Every libkrunfw TurnPanel ships comes through here, so a kernel fix libkrunfw hasn't released yet reaches every
# build the same way.
#
#   packaging/scripts/build-libkrunfw.sh prepare <libkrunfw checkout>
#       copy the patches its kernel needs into the checkout's patches/, where libkrunfw's Makefile applies them
#   packaging/scripts/build-libkrunfw.sh install <tag> <prefix>
#       clone libkrunfw at <tag>, prepare, build the kernel and the library, install under <prefix> (Linux)
#   packaging/scripts/build-libkrunfw.sh kernel-c <tag> <out file>
#       the same up to the kernel, bundled as libkrunfw's kernel.c (Linux, for the Mac app's CPU: arm64)
#   packaging/scripts/build-libkrunfw.sh install-kernel-c <tag> <kernel.c> <prefix>
#       build the library around a kernel.c from `kernel-c` and install it under <prefix> (macOS)
#   packaging/scripts/build-libkrunfw.sh check [<kernel release>]
#       say whether a running kernel (`uname -r` by default, so run it inside a space) has every fix the patches
#       carry, and fail when one is missing. A space reporting a plain 6.12.109 runs a libkrunfw built without them.
#
# A patch names the kernel releases that fixed it upstream in a `Fixed-in:` line, one version per stable series.
# It is applied when libkrunfw's kernel is in one of those series and older than the fix, skipped when it already
# has the fix, and the build stops when the kernel is in a series the patch doesn't name: then someone has to
# check whether that series has the fix and add it to the line. A patch without `Fixed-in:` is always applied.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
patches="${TP_KERNEL_PATCHES:-$root/packaging/libkrunfw/patches}"

die() { echo "build-libkrunfw.sh: $*" >&2; exit 1; }

# True when version $1 is older than $2 (dotted numbers, such as 6.12.109 and 6.12.113).
older() {
  local IFS=.
  # shellcheck disable=SC2206 # splitting on dots is the point
  local a=($1) b=($2) i
  for i in 0 1 2; do
    if [ "${a[i]:-0}" -lt "${b[i]:-0}" ]; then return 0; fi
    if [ "${a[i]:-0}" -gt "${b[i]:-0}" ]; then return 1; fi
  done
  return 1
}

kernel_version() {
  local v
  v="$(sed -n 's/^KERNEL_VERSION *= *linux-\([0-9.]*\).*/\1/p' "$1/Makefile" | head -1)"
  [ -n "$v" ] || die "could not find KERNEL_VERSION in $1/Makefile"
  echo "$v"
}

prepare() {
  local dir="$1" kver series p name fixed f hit
  kver="$(kernel_version "$dir")"
  series="$(echo "$kver" | cut -d. -f1-2)"
  for p in "$patches"/*.patch; do
    [ -e "$p" ] || continue
    name="$(basename "$p")"
    case "$name" in 0*) ;; *) die "$name: libkrunfw applies only patches whose names start with 0" ;; esac
    fixed="$(sed -n 's/^Fixed-in: *//p' "$p" | head -1)"
    if [ -n "$fixed" ]; then
      hit=""
      for f in $fixed; do [ "$(echo "$f" | cut -d. -f1-2)" = "$series" ] && hit="$f"; done
      [ -n "$hit" ] || die "$name names no fix for Linux $series (libkrunfw's kernel is $kver). Check that series for the fix and update its Fixed-in line."
      if ! older "$kver" "$hit"; then
        echo "skip $name: Linux $kver already has it (fixed in $hit)"
        continue
      fi
    fi
    [ -e "$dir/patches/$name" ] && die "libkrunfw already has a patch named $name; rename ours"
    cp "$p" "$dir/patches/$name"
    echo "apply $name to Linux $kver"
  done
}

marker_level() {
  sed -n 's/^+-tp\([0-9][0-9]*\)$/\1/p' "$patches"/0999-turnpanel-localversion.patch | head -1
}

# A kernel release has a fix when its upstream version is at least the fixed release of its series, or when it
# carries TurnPanel's marker at the current level (`-tp<N>`, added by 0999-turnpanel-localversion.patch).
check() {
  local release="$1" kver series level want p name fixed cve f hit missing=0
  kver="$(echo "$release" | sed -n 's/^\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p')"
  [ -n "$kver" ] || die "cannot read a kernel version from '$release'"
  series="$(echo "$kver" | cut -d. -f1-2)"
  level="$(echo "$release" | sed -n 's/^[0-9.]*-tp\([0-9][0-9]*\).*/\1/p')"
  want="$(marker_level)"
  [ -n "$want" ] || die "could not find the -tp<N> marker in 0999-turnpanel-localversion.patch"
  for p in "$patches"/*.patch; do
    [ -e "$p" ] || continue
    name="$(basename "$p")"
    fixed="$(sed -n 's/^Fixed-in: *//p' "$p" | head -1)"
    [ -n "$fixed" ] || continue
    cve="$(sed -n 's/^CVE: *//p' "$p" | head -1)"
    hit=""
    for f in $fixed; do [ "$(echo "$f" | cut -d. -f1-2)" = "$series" ] && hit="$f"; done
    if [ -n "$hit" ] && ! older "$kver" "$hit"; then
      echo "fixed ${cve:-$name}: Linux $kver has it upstream (fixed in $hit)"
    elif [ -n "$level" ] && [ "$level" -ge "$want" ]; then
      echo "fixed ${cve:-$name}: $release carries TurnPanel's patches (-tp$level)"
    elif [ -z "$hit" ] && [ -z "$level" ]; then
      echo "unknown ${cve:-$name}: Linux $series is not a series $name names (fixed in $fixed); check it by hand"
      missing=1
    else
      echo "MISSING ${cve:-$name}: $release is older than the fix ($fixed) and lacks -tp$want; run a libkrunfw built by this script"
      missing=1
    fi
  done
  return "$missing"
}

checkout() {
  local tag="$1" dir="$2"
  git clone --quiet --depth 1 --branch "$tag" https://github.com/containers/libkrunfw "$dir"
}

cmd="${1:-}"
[ $# -gt 0 ] && shift
case "$cmd" in
  prepare)
    [ $# -eq 1 ] || die "usage: prepare <libkrunfw checkout>"
    prepare "$1"
    ;;
  install)
    [ $# -eq 2 ] || die "usage: install <tag> <prefix>"
    work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
    checkout "$1" "$work/libkrunfw"
    prepare "$work/libkrunfw"
    # Built from inside the folder, not with `make -C`: libkrunfw hands $(MAKEFLAGS) to the kernel's make, and the
    # bare "w" flag -C adds there is read as a target.
    ( cd "$work/libkrunfw" && make -j"$(nproc)" && make install PREFIX="$2" )
    ;;
  kernel-c)
    [ $# -eq 2 ] || die "usage: kernel-c <tag> <out file>"
    out="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
    work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
    checkout "$1" "$work/libkrunfw"
    prepare "$work/libkrunfw"
    ( cd "$work/libkrunfw" && make -j"$(nproc)" kernel.c )
    cp "$work/libkrunfw/kernel.c" "$out"
    ;;
  install-kernel-c)
    [ $# -eq 3 ] || die "usage: install-kernel-c <tag> <kernel.c> <prefix>"
    [ -s "$2" ] || die "$2 is missing or empty"
    work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
    checkout "$1" "$work/libkrunfw"
    cp "$2" "$work/libkrunfw/kernel.c"
    # With kernel.c in place, libkrunfw's Makefile only compiles it into the library: on macOS it otherwise builds
    # the kernel in a krunvm VM. The header padding lets stage-desktop.mjs rewrite the library's install name.
    ( cd "$work/libkrunfw" && make CC="${CC:-cc} -Wl,-headerpad_max_install_names" && make install PREFIX="$3" )
    ;;
  check)
    [ $# -le 1 ] || die "usage: check [<kernel release>]"
    check "${1:-$(uname -r)}"
    ;;
  *)
    die "usage: prepare <dir> | install <tag> <prefix> | kernel-c <tag> <out> | install-kernel-c <tag> <kernel.c> <prefix> | check [<release>]"
    ;;
esac
