#!/usr/bin/env bash
# Invoked by build.sh after preparing the verified Alpine root and TurnPanel inputs.
set -euo pipefail
work="$1"
here="$(cd "$(dirname "$0")" && pwd)"
touch "$work/share/container-build"
if [[ $(uname -s) == Linux ]]; then
  SUDO=()
  if [[ $(id -u) != 0 ]]; then SUDO=(sudo); fi
  trap '"${SUDO[@]}" rm -rf "$work/bootstrap"' EXIT
  "${SUDO[@]}" unshare --mount sh "$here/guest/container-build.sh" "$work/bootstrap" "$work/share"
  "${SUDO[@]}" chown -R "$(id -u):$(id -g)" "$work/share/out"
else
  linux=(limactl shell --workdir=/ "${TURNPANEL_LIMA_NAME:-tp-containers}" --)
  tmp=$("${linux[@]}" mktemp -d /var/tmp/tp-build.XXXXXXXX)
  [[ $tmp =~ ^/var/tmp/tp-build\.[a-zA-Z0-9]+$ ]] || exit 1
  trap '"${linux[@]}" sudo rm -rf "$tmp"' EXIT
  cp "$here/guest/container-build.sh" "$work/share/"
  COPYFILE_DISABLE=1 tar -C "$work" -cf - bootstrap share | "${linux[@]}" sudo tar --no-same-owner -C "$tmp" -xf -
  "${linux[@]}" sudo unshare --mount sh "$tmp/share/container-build.sh" "$tmp/bootstrap" "$tmp/share"
  "${linux[@]}" sudo tar -C "$tmp/share" -cf - out | tar -C "$work/share" -xf -
fi
