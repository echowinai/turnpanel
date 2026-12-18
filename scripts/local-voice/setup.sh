#!/bin/sh
set -eu
umask 077
mode=
for arg do
  case "$arg" in
    --download|--offline)
      if [ -n "$mode" ] && [ "$mode" != "$arg" ]; then echo "Conflicting network options" >&2; exit 1; fi
      mode=$arg ;;
    *) echo "Usage: setup.sh [--offline|--download]" >&2; exit 1 ;;
  esac
done
here=$(CDPATH= cd "$(dirname "$0")" && pwd)
# Invalidate the previous check before any upgrade step can fail.
rm -f "$here/.venv/ready"
. "$here/platform.sh"
host_platform
catalogue=
if [ "$mode" = --download ]; then
  case "${UV_OFFLINE:-0}:${HF_HUB_OFFLINE:-0}" in
    0:0|false:0|0:false|false:false) ;;
    *) echo "Downloads disabled by offline environment." >&2; exit 1 ;;
  esac
  # Resolve relative TURNPANEL_CONFIG paths from the caller's directory.
  catalogue=$(node "$here/catalogue.mjs")
else
  export UV_OFFLINE=1 UV_PYTHON_DOWNLOADS=never
fi
cd "$here"
export HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 TOKENIZERS_PARALLELISM=false
if [ -x .venv/bin/python ]; then
  .venv/bin/python -c 'import sys; sys.exit(sys.version_info[:2] != (3, 12))' || {
    echo "Use a fresh local-voice directory with Python 3.12." >&2
    exit 1
  }
elif [ -d .venv ]; then
  echo "Incomplete environment. Use a fresh local-voice directory." >&2
  exit 1
else
  uv venv --python 3.12 .venv
fi
[ -s SHA256SUMS ] || { echo "Missing model checksums" >&2; exit 1; }
uv pip install --python .venv/bin/python --only-binary :all: --require-hashes -r requirements.txt
part=
vad=
cleanup() {
  if [ -n "$part" ]; then rm -f "$part"; fi
  if [ -n "$vad" ]; then rm -rf "$vad"; fi
}
trap cleanup EXIT
mkdir -p weights/onnx weights/soprano
cd weights
verify() {
  ../.venv/bin/python -c 'import hashlib,sys
with open(sys.argv[1],"rb") as f:
    sys.exit(hashlib.file_digest(f,"sha256").hexdigest()!=sys.argv[2])' "$1" "$hash"
}
while read -r hash file; do
  if [ -f "$file" ] && verify "$file"; then continue; fi
  if [ -z "$catalogue" ]; then
    echo "Offline setup: missing or corrupt weights/$file. Restore it from the verified bundle." >&2
    exit 1
  fi
  part=$(mktemp "$file.XXXXXXXX")
  case "$file" in
    onnx/*) path=KevinAHM/soprano-onnx/resolve/a56698359d77ab8d0bcba5f8b096762b6bdb738e/$file ;;
    soprano/tokenizer.json) path=mlx-community/Soprano-80M-bf16/resolve/b7da048eff3dfd556409a44b78b9c61a9dd4ccfa/${file#soprano/} ;;
    silero_vad.onnx)
      # Extract only the pinned graph. Inference uses the existing ONNX runtime.
      vad=$(mktemp -d ../.venv/vad.XXXXXXXX)
      uv pip install --python ../.venv/bin/python --no-deps --only-binary :all: --require-hashes --target "$vad" -r ../silero-requirements.txt
      cp "$vad/silero_vad/data/silero_vad.onnx" "$part"
      rm -rf "$vad"
      vad= ;;
    parakeet-tdt-0.6b-v2-Q8_0.gguf) path=handy-computer/parakeet-tdt-0.6b-v2-gguf/resolve/58239cf6d0ecb0af921e7936c1e5e0a8dba91dbb/$file ;;
    *) exit 1 ;;
  esac
  if [ "$file" != silero_vad.onnx ]; then
    curl -q -fsSL --proto '=https' --retry 3 -o "$part" "$catalogue/$path"
  fi
  verify "$part" || { echo "Checksum mismatch for $file" >&2; exit 1; }
  mv "$part" "$file"
  part=
done < ../SHA256SUMS
cd ..
check_files
[ -x ./run.sh ] || { echo "Missing executable run.sh" >&2; exit 1; }
.venv/bin/python -B worker.py </dev/null
printf 'soprano-parakeet-v2\n' > .venv/ready.tmp
mv .venv/ready.tmp .venv/ready
if ! ./run.sh --check; then
  rm -f .venv/ready
  exit 1
fi
echo "Start the server with TURNPANEL_LOCAL_VOICE_WORKER=$PWD/run.sh"
