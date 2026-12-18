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
rm -f "$here/.runtime/ready"
unset NODE_OPTIONS NODE_PATH TRANSCRIBE_LIBRARY
export ORT_DISABLE_TELEMETRY=1
node -e 'if (+process.versions.node.split(".")[0]<22) process.exit(1)' || { echo "Node 22+ required" >&2; exit 1; }
. "$here/platform.sh"
host_platform
catalogue=
if [ "$mode" = --download ]; then
  for offline in "${npm_config_offline:-0}" "${NPM_CONFIG_OFFLINE:-0}" "${HF_HUB_OFFLINE:-0}" "${UV_OFFLINE:-0}"; do
    case "$offline" in
      0|false) ;;
      *) echo "Downloads disabled by offline environment." >&2; exit 1 ;;
    esac
  done
  # Resolve relative TURNPANEL_CONFIG paths from the caller's directory.
  catalogue=$(node "$here/catalogue.mjs")
  [ "$(cd "$here" && npm config get offline --no-update-notifier)" = false ] || {
    echo "Downloads disabled by npm offline configuration." >&2; exit 1
  }
fi
cd "$here"
[ -s SHA256SUMS ] || { echo "Missing model checksums" >&2; exit 1; }
part=
cleanup() {
  if [ -n "$part" ]; then rm -f "$part"; fi
}
trap cleanup EXIT
mkdir -p weights/onnx weights/soprano
cd weights
verify() {
  node --input-type=module -e '
    import {createReadStream} from "node:fs";
    import {createHash} from "node:crypto";
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(process.argv[1])) hash.update(chunk);
    if (hash.digest("hex") !== process.argv[2]) process.exit(1);
  ' "$1" "$hash"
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
    silero_vad.onnx) path=Tinysoft/silero-vad-6.2/resolve/3034960e5d3beb943b860ec0ea1a857bdae4ae96/$file ;;
    parakeet-tdt-0.6b-v2-Q8_0.gguf) path=handy-computer/parakeet-tdt-0.6b-v2-gguf/resolve/58239cf6d0ecb0af921e7936c1e5e0a8dba91dbb/$file ;;
    *) exit 1 ;;
  esac
  curl -q -fsSL --proto '=https' --retry 3 -o "$part" "$catalogue/$path"
  verify "$part" || { echo "Checksum mismatch for $file" >&2; exit 1; }
  mv "$part" "$file"
  part=
done < ../SHA256SUMS
cd ..
[ -x ./run.sh ] || { echo "Missing executable run.sh" >&2; exit 1; }
# No lifecycle hooks, GPU installer, compiler or fallback source builds.
set -- ci --ignore-scripts --include=optional --no-audit --no-fund --no-update-notifier --cache "$PWD/.npm-cache"
if [ -z "$catalogue" ]; then set -- "$@" --offline; fi
npm "$@"
mkdir -p .runtime
ln -sf "$(node -p process.execPath)" .runtime/node
.runtime/node worker.mjs </dev/null
.runtime/node readiness.mjs --publish
if ! ./run.sh --check; then
  rm -f .runtime/ready
  exit 1
fi
echo "Start the server with TURNPANEL_LOCAL_VOICE_WORKER=$PWD/run.sh"
