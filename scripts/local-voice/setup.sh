#!/bin/sh
# Explicit, one-time network setup. No downloads in the server or worker.
set -eu
cd "$(dirname "$0")"
umask 077
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    python=3.12
    # Apple Silicon wheels come from PyPI, not the Linux CPU index.
    set -- 'torch==2.15.0'
    ;;
  Linux-*)
    python="cpython-3.12-linux-$(uname -m)-gnu"
    set -- --torch-backend cpu 'torch==2.16.0'
    ;;
  *) echo "Local voice setup supports Linux and Apple Silicon Macs (macOS 14+)." >&2; exit 1 ;;
esac
uv venv --allow-existing --python "$python" .venv
uv pip install --python .venv/bin/python "$@" 'numpy==2.5.5' 'onnxruntime==1.32.0' 'scipy==1.18.1' 'safetensors==0.8.0' 'tokenizers==0.23.3'
mkdir -p weights
cd weights
verify() {
  ../.venv/bin/python -c 'import hashlib,sys
with open(sys.argv[1],"rb") as f:
    sys.exit(hashlib.file_digest(f,"sha256").hexdigest()!=sys.argv[2])' "$1" "$hash"
}
while read -r hash file; do
  if [ -f "$file" ] && verify "$file"; then continue; fi
  case "$file" in
    nano.onnx) path=gn64/cohere-transcribe-2-nano-onnx-int8/resolve/d8df1420ce818b73c4c422eed4074c93d58f7c46/cohere-transcribe-2-nano.int8.onnx ;;
    *) path=naklecha/caramel-2/resolve/c9d3330b16626cbbf49339387c67386326aed792/$file ;;
  esac
  curl -fL --retry 3 -o "$file.part" "https://huggingface.co/$path"
  verify "$file.part" || { echo "Checksum mismatch for $file" >&2; exit 1; }
  mv "$file.part" "$file"
done < ../SHA256SUMS
cd ..
# Build the int8 cache before the first interactive session.
./run.sh </dev/null
echo "Start the server with TURNPANEL_LOCAL_VOICE_WORKER=$PWD/run.sh"
