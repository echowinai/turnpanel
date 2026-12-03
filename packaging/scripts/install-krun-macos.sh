#!/usr/bin/env bash
# Installs libkrun, libkrunfw, virglrenderer-krun and gvproxy from the slp/krun Homebrew tap at a pinned commit, the
# ones turnpanel-vmm builds against and packaging/scripts/stage-macos.mjs copies into the Mac server (Apple silicon).
# The release, the Mac build check and CI's VM helper job all install through here.
#
#   packaging/scripts/install-krun-macos.sh
#       tap, pin and qualify the tap, install, and check every version and that each keg came from the tap (macOS)
#   packaging/scripts/install-krun-macos.sh qualify <tap checkout>
#       make the tap's formulae name their siblings with the tap (depends_on "slp/krun/libkrunfw")
#
# Pinned: a new libkrun reaches a release only by changing the lines below (keep LIBKRUN_VERSION, LIBKRUNFW_VERSION
# and GVPROXY_VERSION in step with packaging/docker/Dockerfile, the Linux builds' copy; the check below compares them).
#
# Why qualify: the tap's libkrun says depends_on "libkrunfw", and Homebrew resolves a bare name to homebrew-core
# first. Core gained its own libkrunfw (built from source, a different kernel build), which the macOS 26 runner image
# of 2026-11-02 carries. Homebrew then poured core's libkrunfw for libkrun and refused the tap's one with "Bottle
# destination already exists", and every Mac release failed (ticket #136). Naming the tap makes the pin hold.
set -euo pipefail

TAP=slp/krun
KRUN_TAP_COMMIT=4482693cd9d22a7b7701c718ae38317948c647d2
LIBKRUN_VERSION=1.19.7
LIBKRUNFW_VERSION=5.6.2
GVPROXY_VERSION=0.8.9
VIRGLRENDERER_KRUN_VERSION=0.10.4e

root="$(cd "$(dirname "$0")/../.." && pwd)"

die() {
  echo "::error title=libkrun install failed::$*" >&2
  summary "$*"
  exit 1
}

# A short note in the job's summary, so a failed run says what broke without opening the log.
summary() {
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] || return 0
  {
    echo "### libkrun install failed (packaging/scripts/install-krun-macos.sh)"
    echo
    echo "$1"
    if [ -s "${brew_log:-}" ]; then
      echo
      echo "Last lines of \`brew install\`:"
      echo
      echo '```'
      tail -n 25 "$brew_log"
      echo '```'
    fi
  } >> "$GITHUB_STEP_SUMMARY"
}

# Rewrites depends_on "<name>" to depends_on "$TAP/<name>" for every formula the tap itself has.
qualify() {
  local tap_dir=$1 f name
  local names=()
  for f in "$tap_dir"/Formula/*.rb; do names+=("$(basename "$f" .rb)"); done
  [ ${#names[@]} -gt 0 ] || die "no formulae in $tap_dir/Formula"
  for f in "$tap_dir"/Formula/*.rb; do
    for name in "${names[@]}"; do
      sed "s|depends_on \"$name\"|depends_on \"$TAP/$name\"|g" "$f" > "$f.tmp"
      mv "$f.tmp" "$f"
    done
  done
  grep -q "depends_on \"$TAP/libkrunfw\"" "$tap_dir/Formula/libkrun.rb" \
    || die "the tap's libkrun no longer depends on libkrunfw by that name; check $tap_dir/Formula/libkrun.rb"
}

if [ "${1:-}" = qualify ]; then
  [ $# -eq 2 ] || die "usage: install-krun-macos.sh qualify <tap checkout>"
  qualify "$2"
  exit 0
fi
[ $# -eq 0 ] || die "unknown arguments: $*"
[ "$(uname -s)" = Darwin ] || die "this installs Homebrew formulae for macOS; on Linux libkrun is built (packaging/docker/Dockerfile)"

export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_UPGRADE=1 HOMEBREW_NO_INSTALL_CLEANUP=1
brew_log="$(mktemp)"

for pair in "LIBKRUN_VERSION:$LIBKRUN_VERSION" "LIBKRUNFW_VERSION:$LIBKRUNFW_VERSION" "GVPROXY_VERSION:$GVPROXY_VERSION"; do
  docker="$(sed -n "s/^ARG ${pair%%:*}=//p" "$root/packaging/docker/Dockerfile")"
  [ "$docker" = "${pair#*:}" ] || die "${pair%%:*} is ${pair#*:} here and $docker in packaging/docker/Dockerfile"
done

brew tap "$TAP"
brew trust "$TAP" || true
tap_dir="$(brew --repo "$TAP")"
git -C "$tap_dir" fetch --quiet origin "$KRUN_TAP_COMMIT"
git -C "$tap_dir" checkout --quiet --force --detach "$KRUN_TAP_COMMIT"
qualify "$tap_dir"

if ! brew install "$TAP/libkrunfw" "$TAP/virglrenderer-krun" "$TAP/libkrun" "$TAP/gvproxy" 2>&1 | tee "$brew_log"; then
  die "brew install of the $TAP formulae at $KRUN_TAP_COMMIT failed. A new runner image or homebrew-core formula with one of their names is the usual cause."
fi

prefix="$(brew --prefix)"
check() {
  local name=$1 want=$2 got from
  got="$(brew list --versions "$TAP/$name" | awk '{print $2}')"
  [ "$got" = "$want" ] || die "$name is ${got:-not installed}, expected $want"
  from="$(jq -r '.source.tap // empty' "$prefix/opt/$name/INSTALL_RECEIPT.json")"
  [ "$from" = "$TAP" ] || die "$name $got came from ${from:-an unknown tap}, not $TAP"
  echo "$name $got from $from"
}
check libkrun "$LIBKRUN_VERSION"
check libkrunfw "$LIBKRUNFW_VERSION"
check gvproxy "$GVPROXY_VERSION"
check virglrenderer-krun "$VIRGLRENDERER_KRUN_VERSION"
