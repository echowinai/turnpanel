#!/bin/sh
# TurnPanel local voice launcher
set -eu
cd "$(dirname "$0")"
. ./platform.sh
host_platform
unset NODE_OPTIONS NODE_PATH TRANSCRIBE_LIBRARY
export ORT_DISABLE_TELEMETRY=1
[ -x .runtime/node ] && [ -s .runtime/ready ] || {
  echo "Local voice needs setup.sh for this installation." >&2
  exit 1
}
.runtime/node readiness.mjs
case "${1:-soprano}" in
  --check) echo soprano ;;
  soprano) exec .runtime/node worker.mjs ;;
  *) echo "Usage: run.sh [--check|soprano]" >&2; exit 1 ;;
esac
