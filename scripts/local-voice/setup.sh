#!/bin/sh
set -eu
umask 077
profile=
backend=cpu
mode=
for arg do
  case "$arg" in
    --download|--offline)
      if [ -n "$mode" ] && [ "$mode" != "$arg" ]; then echo "Conflicting network options" >&2; exit 1; fi
      mode=$arg ;;
    --soprano-only|--trelis|cpu|cuda12|cuda13)
      if [ -n "$profile" ]; then echo "Choose one voice profile" >&2; exit 1; fi
      case "$arg" in
        --soprano-only) profile=soprano ;;
        --trelis) profile=trelis ;;
        *) profile=trelis; backend=$arg ;;
      esac ;;
    *) echo "Usage: setup.sh [--offline|--download] [--soprano-only | --trelis | cpu | cuda12 | cuda13]" >&2; exit 1 ;;
  esac
done
here=$(CDPATH= cd "$(dirname "$0")" && pwd)
. "$here/platform.sh"
if [ -z "$profile" ]; then
  profile=soprano
  if [ -f "$here/.venv/ready" ]; then
    if [ "$(cat "$here/.venv/ready")" = "soprano trelis" ]; then profile=trelis; fi
  elif [ -f "$here/weights/trelis/weights.safetensors" ]; then
    profile=trelis
  fi
  if [ "$profile" = trelis ]; then
    for dist in "$here"/.venv/lib/python3.12/site-packages/mlx_cuda_*-*.dist-info; do
      [ -d "$dist" ] || continue
      case "${dist##*/}" in
        mlx_cuda_12-*) backend=cuda12 ;;
        mlx_cuda_13-*) backend=cuda13 ;;
      esac
    done
  fi
fi
host_platform "$profile"
if [ "$backend" != cpu ] && [ "$(uname -s)-$profile" != Linux-trelis ]; then
  echo "CUDA backends require Linux with Trelis." >&2
  exit 1
fi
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
set -- -r requirements.txt
if [ "$profile" = trelis ]; then
  set -- "$@" -r trelis-requirements.txt
  if [ "$(uname -s)" = Linux ]; then
    # Backend wheels share a library path. Never uninstall or overwrite another backend.
    check_backend .venv/lib/python3.12/site-packages "$backend"
    set -- "$@" -r "$backend-requirements.txt"
  fi
fi
if [ -x .venv/bin/python ]; then
  .venv/bin/python -c 'import sys; sys.exit(sys.version_info[:2] != (3, 12))' || {
    echo "Use a fresh local-voice directory with Python 3.12." >&2
    exit 1
  }
else
  uv venv --python 3.12 .venv
fi
[ -s SHA256SUMS ] || { echo "Missing model checksums" >&2; exit 1; }
uv pip install --python .venv/bin/python --only-binary :all: --require-hashes "$@"
part=
vad=
cleanup() {
  if [ -n "$part" ]; then rm -f "$part"; fi
  if [ -n "$vad" ]; then rm -rf "$vad"; fi
}
trap cleanup EXIT
mkdir -p weights/onnx weights/soprano weights/trelis-src weights/decoder
cd weights
verify() {
  ../.venv/bin/python -c 'import hashlib,sys
with open(sys.argv[1],"rb") as f:
    sys.exit(hashlib.file_digest(f,"sha256").hexdigest()!=sys.argv[2])' "$1" "$hash"
}
while read -r hash file; do
  case "$file" in
    trelis-src/*|decoder/*) if [ "$profile" = soprano ]; then continue; fi ;;
  esac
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
    nano.onnx) path=gn64/cohere-transcribe-2-nano-onnx-int8/resolve/d8df1420ce818b73c4c422eed4074c93d58f7c46/cohere-transcribe-2-nano.int8.onnx ;;
    trelis-src/*) path=Trelis/streaming-text-to-speech-1-en/resolve/aeb02e812bd5f1a1381f4894ee0bf51edd84db29/${file#trelis-src/} ;;
    decoder/*) path=Qwen/Qwen3-TTS-Tokenizer-12Hz/resolve/7dd38ad4e9bad454aae9cd937d0cd577604fe229/${file#decoder/} ;;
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
if [ "$profile" = trelis ]; then
  . ./runtime.sh
  .venv/bin/python -B -m trelis.convert --talker-bits 8 --cp-bits 4 --out trelis
  .venv/bin/python -B worker.py trelis </dev/null
fi
.venv/bin/python -B worker.py soprano </dev/null
voices=soprano
if [ "$profile" = trelis ]; then voices="soprano trelis"; fi
printf '%s\n' "$voices" > .venv/ready.tmp
mv .venv/ready.tmp .venv/ready
./run.sh --check
echo "Start the server with TURNPANEL_LOCAL_VOICE_WORKER=$PWD/run.sh"
