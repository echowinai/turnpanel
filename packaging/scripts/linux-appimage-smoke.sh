#!/usr/bin/env bash
# Boot the packaged desktop shell and its bundled server on a disposable X11 display and profile.
set -euo pipefail
appimage="$(realpath "${1:?pass an AppImage}")"
profile="$(mktemp -d)"
health=http://127.0.0.1:7337/api/v1/health
if curl -fsS --max-time 2 "$health" >/dev/null 2>&1; then
  rmdir "$profile"
  echo "A server is already listening on the desktop health endpoint." >&2
  exit 1
fi

# Called by the EXIT trap.
# shellcheck disable=SC2329
cleanup() {
  if [[ -n "${app_pid:-}" ]]; then
    kill -TERM -- "-$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  # The bundled server runs from the profile and can outlive the shell's process group for a moment, still writing
  # its logs, so stop whatever runs from the profile and retry: a passing smoke test must not fail in its cleanup.
  local exe pid attempt
  for exe in /proc/[0-9]*/exe; do
    if [[ "$(readlink "$exe" 2>/dev/null)" == "$profile"/* ]]; then
      pid="${exe#/proc/}"
      kill -TERM "${pid%/exe}" 2>/dev/null || true
    fi
  done
  for ((attempt = 0; attempt < 10; attempt++)); do
    rm -rf "$profile" 2>/dev/null && return 0
    sleep 1
  done
  rm -rf "$profile" || echo "Could not remove the smoke test's profile $profile." >&2
}
trap cleanup EXIT

# Check the final AppImage as well as the staging tree, including dynamic linking of the VM helper.
(
  cd "$profile"
  "$appimage" --appimage-extract > /dev/null
  sandbox="$(find squashfs-root -type f -name turnpanel-sandbox -print -quit)"
  test -n "$sandbox"
  bin="$(dirname "$sandbox")"
  test -s "$bin/../appimage-build-id"
  test -x "$bin/gvproxy"
  test -s "$bin/../lib/libkrunfw.so.5"
  "$bin/turnpanel-vmm" --version
  "$sandbox" --probe | jq -e 'has("containers") and has("limits")'
)
build_id="$(find "$profile/squashfs-root" -name appimage-build-id -type f -exec cat {} +)"
[[ "$build_id" =~ ^[0-9a-f]{32}$ ]]
rm -rf "$profile/squashfs-root"

export XDG_CONFIG_HOME="$profile/config"
export XDG_DATA_HOME="$profile/data"
export XDG_CACHE_HOME="$profile/cache"
export APPIMAGE_EXTRACT_AND_RUN=1
export TURNPANEL_APPIMAGE_SMOKE=1
setsid xvfb-run --auto-servernum "$appimage" >"$profile/app.log" 2>&1 &
app_pid=$!
runtime="$XDG_DATA_HOME/com.turnpanel.desktop/appimage-runtime/$build_id"
for ((attempt = 0; attempt < 90; attempt++)); do
  kill -0 "$app_pid" 2>/dev/null || break
  # Reaching the workspace requires the startup page to run JavaScript and invoke the
  # desktop bridge. Server health alone can pass while WebKit has already aborted.
  if grep -Fxsq "TurnPanel AppImage workspace loaded" "$profile/app.log" &&
     curl -fsS --max-time 2 "$health" >/dev/null 2>&1; then
    for exe in /proc/[0-9]*/exe; do
      if [[ "$(readlink "$exe" 2>/dev/null)" == "$runtime/node/bin/node" ]]; then
        test -x "$runtime/bin/gvproxy"
        test -x "$runtime/bin/llama-server"
        "$runtime/bin/turnpanel-vmm" --version
        echo "The AppImage loaded the workspace and ran its bundled server from persistent storage."
        exit 0
      fi
    done
    echo "The bundled server is healthy but is not running from $runtime." >&2
    break
  fi
  sleep 1
done
cat "$profile/app.log" >&2
server_log="$XDG_DATA_HOME/com.turnpanel.desktop/logs/server.log"
if [[ -f "$server_log" ]]; then
  cat "$server_log" >&2
fi
echo "The AppImage did not load the workspace with a healthy server on persistent storage." >&2
sha256sum "$appimage" >&2
exit 1
