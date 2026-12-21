#!/bin/sh
# Only verified model paths and npm's content cache. Never archive logs or user config.
set -eu
umask 077
cd "$(dirname "$0")"
./run.sh --check >/dev/null
[ -d .npm-cache/_cacache ] || { echo "Missing dependency cache" >&2; exit 1; }
{
  awk '{print "weights/" $2}' SHA256SUMS
  echo .npm-cache/_cacache
} | tar -cf - -T -
