#!/usr/bin/env bash
# Assembles the Linux tarball (docs/specs/distribution.md section 1) for one CPU.
#
#   packaging/scripts/build-linux-tarball.sh <version> <x64|arm64> [node-runtime-dir]
#
# Run after `pnpm build`, apps/guest-agent `make`, apps/vmm/build.sh and with a Linux Node runtime
# for the target CPU (nodejs.org's linux-x64 or linux-arm64 folder) in node-runtime-dir. llama-server
# comes from LLAMA_SERVER, gvproxy from GVPROXY and Caddy from CADDY (paths), as in the Docker image, restic from RESTIC (fetched
# and checked with scripts/bundle-restic.mjs when unset), and the third-party notices from NOTICES_FILE
# (default dist/NOTICES.md). The release builds it in Docker (packaging/docker/Dockerfile, target linux-tarball). Writes dist/turnpanel-<version>-linux-<cpu>.tar.gz
# and a SHA256SUMS file inside it; signing the tarball is the release workflow's job.
set -euo pipefail
version="${1:?usage: build-linux-tarball.sh <version> <x64|arm64> [node-runtime-dir]}"
cpu="${2:?give the CPU: x64 or arm64}"
node_dir="${3:-}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
case "$cpu" in x64) go=amd64 ;; arm64) go=arm64 ;; *) echo "CPU must be x64 or arm64" >&2; exit 2 ;; esac

stage="$root/dist/stage/turnpanel-$version-linux-$cpu"
rm -rf "$stage"; mkdir -p "$stage"/{bin,lib,systemd}

cd "$root"
node packaging/scripts/deploy-app.mjs "$stage"

if [ -n "$node_dir" ]; then cp -a "$node_dir" "$stage/node"; ln -s ../node/bin/node "$stage/bin/node"; fi
cp "apps/guest-agent/dist/tp-guest-linux-$go" "$stage/bin/"
# Container spaces (space-runtime.md section 9).
cp "apps/guest-agent/dist/turnpanel-sandbox-linux-$go" "$stage/bin/turnpanel-sandbox"
[ -x apps/vmm/dist/turnpanel-vmm ] && cp apps/vmm/dist/turnpanel-vmm "$stage/bin/"
[ -d apps/vmm/dist/lib ] && cp -a apps/vmm/dist/lib/. "$stage/lib/"
[ -n "${GVPROXY:-}" ] && cp "$GVPROXY" "$stage/bin/gvproxy"
[ -n "${CADDY:-}" ] && cp "$CADDY" "$stage/bin/caddy"
[ -n "${LLAMA_SERVER:-}" ] && cp "$LLAMA_SERVER" "$stage/bin/llama-server"
# Backups (backups.md section 2): restic's own release binary, pinned and checked in packaging/restic.lock.json.
if [ -n "${RESTIC:-}" ]; then
  install -m 0755 "$RESTIC" "$stage/bin/restic"
else
  node scripts/bundle-restic.mjs --out "$root/dist/restic-linux-$cpu" --platforms "linux-$cpu"
  install -m 0755 "$root/dist/restic-linux-$cpu/bin/restic" "$stage/bin/restic"
fi
# Managed GitHub sign-in uses the real CLI, including its complete credential lifecycle.
if [ -n "${GITHUB_CLI:-}" ]; then
  install -m 0755 "$GITHUB_CLI" "$stage/bin/gh"
  install -m 0644 "$GITHUB_CLI.LICENSE" "$stage/bin/gh.LICENSE"
else
  node scripts/bundle-github-cli.mjs --out "$stage" --platform "linux-$cpu"
fi
# shellcheck disable=SC2016 # $0 and $@ belong to the launcher being written, not to this script.
# It resolves its own path first: install.sh links it into /usr/local/bin (or ~/.local/bin), and node is beside the
# real file, not the link.
printf '#!/bin/sh\nhere="$(dirname "$(readlink -f "$0")")"\nexec "$here/node" "$here/../cli/dist/main.js" "$@"\n' > "$stage/bin/turnpanel"
chmod 0755 "$stage/bin/turnpanel"

# The bundled, signed add-on for this CPU (official builds; scripts/bundle-addon.mjs, addon.md section 2.1).
[ -d "addon-bundle/$cpu/addon" ] && cp -a "addon-bundle/$cpu/addon" "$stage/addon"
cp packaging/linux/install.sh "$stage/install.sh"
cp packaging/linux/turnpanel.service packaging/linux/turnpanel-user.service packaging/linux/turnpanel-web.service \
  packaging/linux/turnpanel-update.service packaging/linux/turnpanel-update.path \
  packaging/linux/turnpanel-recover.service packaging/linux/turnpanel-setup.service "$stage/systemd/"
install -m 0755 packaging/linux/turnpanel-restart "$stage/bin/turnpanel-restart"
cp LICENSE NOTICE "$stage/"
notices="${NOTICES_FILE:-dist/NOTICES.md}"
[ -f "$notices" ] && cp "$notices" "$stage/NOTICES.md"

# shellcheck disable=SC2094 # find leaves out SHA256SUMS, so the file being written is never read.
( cd "$stage" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS )
tar --sort=name --owner=0 --group=0 --numeric-owner -C "$root/dist/stage" -czf "$root/dist/turnpanel-$version-linux-$cpu.tar.gz" "turnpanel-$version-linux-$cpu"
echo "wrote dist/turnpanel-$version-linux-$cpu.tar.gz"
