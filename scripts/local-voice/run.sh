#!/bin/sh
# TurnPanel local voice launcher
set -eu
cd "$(dirname "$0")"
export HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 TOKENIZERS_PARALLELISM=false
. ./platform.sh
missing() {
  echo "Local voice is missing $1. Run setup.sh for this installation." >&2
  exit 1
}
[ -x .venv/bin/python ] || missing .venv/bin/python
[ -r .venv/ready ] && [ "$(cat .venv/ready)" = soprano-parakeet-v2 ] || missing "a valid setup marker"
host_platform
case "${1:-soprano}" in
  --check) check_files; echo soprano; exit 0 ;;
  soprano) exec .venv/bin/python -B worker.py ;;
  *) echo "Usage: run.sh [--check|soprano]" >&2; exit 1 ;;
esac
