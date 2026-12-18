#!/bin/sh
set -eu
cd "$(dirname "$0")"
export HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 TOKENIZERS_PARALLELISM=false
. ./platform.sh
missing() {
  echo "Local voice is missing $1. Run setup.sh for this installation." >&2
  exit 1
}
[ -x .venv/bin/python ] || missing .venv/bin/python
if [ -r .venv/ready ]; then
  voices=$(cat .venv/ready)
elif [ "${1:-}" != --check ] && [ -s weights/trelis/weights.safetensors ]; then
  # Keep explicitly configured full installations running until setup is rerun.
  voices="soprano trelis"
else
  missing .venv/ready
fi
case "$voices" in
  soprano) host_platform soprano ;;
  "soprano trelis") host_platform trelis; . ./runtime.sh ;;
  *) missing "a valid setup marker" ;;
esac
case "${1:-soprano}" in
  --check)
    for file in SHA256SUMS worker.py soprano.py speech_detector.py speech_guard.py trelis/en_spoken_normalizer.py; do
      [ -s "$file" ] || missing "$file"
    done
    while read -r hash file; do
      case "$file" in trelis-src/*|decoder/*) continue ;; esac
      [ -s "weights/$file" ] || missing "weights/$file"
    done < SHA256SUMS
    if [ "$voices" = "soprano trelis" ]; then
      for file in trelis/aoife.npz trelis/model.py trelis/engine.py weights/trelis/config.json weights/trelis/tokenizer.json weights/trelis/weights.safetensors; do
        [ -s "$file" ] || missing "$file"
      done
    fi
    echo "$voices"
    exit 0 ;;
  soprano|trelis) set -- "${1:-soprano}" ;;
  *) echo "Usage: run.sh [--check|soprano|trelis]" >&2; exit 1 ;;
esac
if [ "$voices" = soprano ]; then set -- "$@" --soprano-only; fi
exec .venv/bin/python -B worker.py "$@"
