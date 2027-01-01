#!/usr/bin/env bash
# A dedicated Linux container node for an Apple-silicon source checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -sm) == "Darwin arm64" ]] || { echo "Use the Linux sandbox directly on Linux." >&2; exit 1; }
name=${TURNPANEL_LIMA_NAME:-tp-containers}
guest=(limactl shell --workdir=/ "$name" --)
case "${1:-}" in
  grant|revoke) node apps/server/scripts/lima-share.mjs "$@" ;;
  prepare)
    if grep -qx "$name" < <(limactl list --format '{{.Name}}'); then
      limactl start -y "$name"
    else
      limactl start -y --name="$name" --vm-type=vz --containerd=none --mount-none \
        --cpus=4 --memory=6 --disk=128 --set='.portForwards = [{"guestIP":"0.0.0.0","guestIPMustBeZero":false,"guestPortRange":[1,65535],"ignore":true}]' template:debian-13
    fi
    "${guest[@]}" sudo bash -se <<'LINUX'
if command -v cloud-init >/dev/null; then cloud-init status --wait || [[ $? == 2 ]]; fi
apt-get -o Acquire::Retries=3 update -qq
apt-get -o DPkg::Lock::Timeout=180 install -y -qq uidmap restic e2fsprogs fuse2fs fuse3 pigz
if ! id turnpanel >/dev/null 2>&1; then
  useradd --create-home --home-dir /var/lib/turnpanel --shell /usr/sbin/nologin turnpanel
fi
grep '^turnpanel:' /etc/subuid
grep '^turnpanel:' /etc/subgid
LINUX
    ;;
  stage)
    # Send only build inputs and UI output. No .dev folder, project data or user home.
    image=${2:?supply the container archive from images/base/out}
    manifest=${image%.tar.gz}.json
    [[ $image == *-container.tar.gz && -f $manifest && -f apps/ui/dist/index.html ]]
    sha=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).sha256' "$manifest")
    echo "$sha  $image" | shasum -a 256 -c -
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    nodever=24.24.0
    pnpmver=$(node -p 'require("./package.json").packageManager')
    (cd "$work"; npm pack --ignore-scripts --silent "node-linux-arm64@$nodever" "$pnpmver")
    gv=$(sed -n 's/^ARG GVPROXY_VERSION=//p' packaging/docker/Dockerfile)
    git clone -q --depth 1 --branch "v$gv" https://github.com/containers/gvisor-tap-vsock "$work/gvtap"
    (cd "$work/gvtap"; CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -o "$work/gvproxy" ./cmd/gvproxy)
    make -C apps/guest-agent linux-arm64
    dest=$("${guest[@]}" mktemp -d /var/tmp/tp-stage.XXXXXXXX)
    [[ $dest =~ ^/var/tmp/tp-stage\.[a-zA-Z0-9]+$ ]]
    limactl copy apps/cli/dist/turnpanel.mjs "$work"/*.tgz "$work/gvproxy" apps/guest-agent/dist/turnpanel-sandbox-linux-arm64 "$image" "$name:$dest/"
    git ls-files -z -- apps/server apps/ui/package.json apps/cli/package.json packages package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json |
      COPYFILE_DISABLE=1 tar --no-xattrs -cf - --null -T - | "${guest[@]}" tar -C "$dest" -xf -
    # Include new source files from an uncommitted implementation.
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - apps/server/src apps/server/migrations apps/server/scripts apps/ui/dist scripts/desktop-guest-probe.mjs | "${guest[@]}" tar -C "$dest" -xf -
    "${guest[@]}" bash -se -- "$dest" "$sha" <<'LINUX'
cd "$1"
echo "$2  $(basename ./*-container.tar.gz)" | sha256sum -c -
mkdir node pnpm
tar -xzf node-linux-*.tgz --strip-components=1 -C node
tar -xzf pnpm-*.tgz --strip-components=1 -C pnpm
export PATH="$PWD/node/bin:$PATH"
node pnpm/bin/pnpm.mjs --filter @turnpanel/server... install --frozen-lockfile
node pnpm/bin/pnpm.mjs --filter @turnpanel/server build
# Runtime data belongs to the unprivileged service, code stays read-only to it.
sudo install -d -o turnpanel -g turnpanel /var/lib/turnpanel/images
sudo install -o turnpanel -g turnpanel -m 0644 ./*-container.tar.gz /var/lib/turnpanel/images/"$2".tar.gz
release="/opt/$(basename "$PWD")"
sudo mv "$PWD" "$release"
cd "$release"
sudo chmod 755 "$PWD"
sudo tee /etc/systemd/system/turnpanel-containers.service >/dev/null <<UNIT
[Unit]
Description=TurnPanel container development node
[Service]
User=turnpanel
Group=turnpanel
WorkingDirectory=$PWD
Environment=PATH=$PWD/node/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin
Environment=TURNPANEL_DATA_DIR=/var/lib/turnpanel/data
Environment=TURNPANEL_BASE_IMAGE=/var/lib/turnpanel/images/$2.tar.gz
Environment=TURNPANEL_SANDBOX_BINARY=$PWD/turnpanel-sandbox-linux-arm64
Environment=TURNPANEL_GVPROXY_BINARY=$PWD/gvproxy
Environment=TURNPANEL_RESTIC_BINARY=/usr/bin/restic
Environment=TURNPANEL_LISTEN=127.0.0.1:7440
Environment=TURNPANEL_CLUSTER_LISTEN=127.0.0.1:7441
Environment=TURNPANEL_BROWSER_DOWNLOAD=off
ExecStart=$PWD/node/bin/node $PWD/apps/server/dist/main.js
Delegate=cpu memory pids
DelegateSubgroup=server
KillMode=process
Restart=on-failure
RestartSec=3
TimeoutStopSec=90
UNIT
sudo systemctl daemon-reload
LINUX
    ;;
  dev-link)
    # Keep VM spaces on the Mac during incremental migration. Only the cluster port is forwarded.
    tunnel=""
    trap 'if [[ -n $tunnel ]]; then kill "$tunnel" 2>/dev/null || true; fi; exit 0' EXIT INT TERM
    while true; do
      if limactl start -y "$name" && "${guest[@]}" sudo systemctl start turnpanel-containers; then
        ssh -F "${LIMA_HOME:-$HOME/.lima}/$name/ssh.config" -o ControlPath=none -o ExitOnForwardFailure=yes \
          -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -NT \
          -L 127.0.0.1:7441:127.0.0.1:7441 -R 127.0.0.1:7338:127.0.0.1:7338 "lima-$name" &
        tunnel=$!
        wait "$tunnel" || true
        tunnel=""
      fi
      echo "Container link interrupted. Reconnecting in three seconds." >&2
      sleep 3
    done
    ;;
  native)
    limactl start -y "$name"
    "${guest[@]}" sudo systemctl start turnpanel-containers
    node_info=$("${guest[@]}" sudo -u turnpanel sh -ec '
      for i in $(seq 60); do
        if curl -fsS http://127.0.0.1:7440/api/v1/health >/dev/null 2>&1; then
          cat /var/lib/turnpanel/data/node/node.json
          exit 0
        fi
        sleep 1
      done
      exit 1')
    TURNPANEL_CONTAINER_NODE=$(node -p 'JSON.parse(process.argv[1]).id' "$node_info")
    export TURNPANEL_CONTAINER_NODE
    [[ $TURNPANEL_CONTAINER_NODE =~ ^node_[a-z0-9]{26}$ ]]
    # Isolated from the packaged desktop, its database and the normal dev server.
    profile="$PWD/.dev/native-containers"
    (umask 077; mkdir -p "$profile")
    export TURNPANEL_DATA_DIR="$profile/data"
    export TURNPANEL_SECRET_KEY_FILE="$profile/secret.key"
    if [[ ! -f $TURNPANEL_SECRET_KEY_FILE ]]; then
      [[ ! -e $TURNPANEL_DATA_DIR/cluster.db ]] || { echo "Restore this profile's missing secret key." >&2; exit 1; }
      (umask 077; set -C; openssl rand -base64 32 > "$TURNPANEL_SECRET_KEY_FILE")
    fi
    export TURNPANEL_LISTEN=127.0.0.1:7440 TURNPANEL_CLUSTER_LISTEN=127.0.0.1:7443
    export TURNPANEL_BROWSER_DOWNLOAD=off
    echo "Local Mac server on http://127.0.0.1:7440. Pair $TURNPANEL_CONTAINER_NODE once with the join command."
    node apps/server/dist/main.js &
    server=$!
    tunnel=""
    cleanup_native() {
      if [[ -n $tunnel ]]; then kill "$tunnel" 2>/dev/null || true; fi
      kill -TERM "$server" 2>/dev/null || true
      wait "$server" 2>/dev/null || true
    }
    trap cleanup_native EXIT
    trap 'exit 130' INT TERM
    while kill -0 "$server" 2>/dev/null; do
      ssh -F "${LIMA_HOME:-$HOME/.lima}/$name/ssh.config" -o ControlPath=none -o ExitOnForwardFailure=yes \
        -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -NT \
        -L 127.0.0.1:7441:127.0.0.1:7441 -R 127.0.0.1:7443:127.0.0.1:7443 "lima-$name" &
      tunnel=$!
      while kill -0 "$server" 2>/dev/null && kill -0 "$tunnel" 2>/dev/null; do sleep 1; done
      if ! kill -0 "$server" 2>/dev/null; then wait "$server"; break; fi
      wait "$tunnel" || true
      tunnel=""
      echo "Container link interrupted. Reconnecting in three seconds." >&2
      sleep 3
    done
    ;;
  join)
    # Keep the one-time invite out of shell history and process arguments.
    read -r -s -p "Paste the invite from the Mac node: " invite
    echo
    printf '%s\n' "$invite" | "${guest[@]}" bash -ec '
      dir=$(systemctl show -p WorkingDirectory --value turnpanel-containers)
      cd "$dir"
      exec sudo -u turnpanel env TURNPANEL_DATA_DIR=/var/lib/turnpanel/data "$dir/node/bin/node" \
        --input-type=module -e "import {readFileSync} from \"node:fs\"; process.argv=[process.execPath,\"turnpanel.mjs\",\"cluster\",\"join\",readFileSync(0,\"utf8\").trim()];await import(\"./turnpanel.mjs\");"'
    ;;
  test-move)
    file=apps/server/scripts/lima-smoke.mjs
    release=$("${guest[@]}" systemctl show -p WorkingDirectory --value turnpanel-containers)
    limactl copy "$file" "$name:$release/$file"
    node "$file" "${2:?supply a VM base image}"
    ;;
  test-peer)
    exec ssh -F "${LIMA_HOME:-$HOME/.lima}/$name/ssh.config" -o ControlPath=none -o ExitOnForwardFailure=yes \
      -T -L 127.0.0.1:17441:127.0.0.1:17441 -R 127.0.0.1:17443:127.0.0.1:17443 "lima-$name" '
      set -eu
      dir=$(systemctl show -p WorkingDirectory --value turnpanel-containers)
      cd "$dir"
      sha=$(sha256sum ./*-container.tar.gz | cut -d" " -f1)
      exec sudo systemd-run --quiet --wait --pipe --collect --uid=turnpanel -p Delegate=yes -p DelegateSubgroup=server \
       -p WorkingDirectory="$dir" env PATH="$dir/node/bin:/usr/bin:/bin:/usr/sbin" \
       "$dir/node/bin/node" apps/server/scripts/lima-smoke.mjs "/var/lib/turnpanel/images/$sha.tar.gz" turnpanel-sandbox-linux-arm64 gvproxy'
    ;;
  check)
    mode=${2:-open}
    [[ $mode == offline || $mode == open || $mode == benchmark || $mode == agents || $mode == desktop || $mode == folders ]] || exit 2
    "${guest[@]}" bash -se -- "$mode" <<'LINUX'
dir=$(systemctl show -p WorkingDirectory --value turnpanel-containers)
cd "$dir"
sha=$(sha256sum ./*-container.tar.gz | cut -d" " -f1)
sudo systemd-run --wait --pipe --collect --uid=turnpanel -p Delegate=yes -p DelegateSubgroup=server \
  -p WorkingDirectory="$dir" env PATH="$dir/node/bin:/usr/bin:/bin:/usr/sbin" \
  "$dir/node/bin/node" apps/server/scripts/container-smoke.mjs "/var/lib/turnpanel/images/$sha.tar.gz" turnpanel-sandbox-linux-arm64 gvproxy "$1"
LINUX
    ;;
  start)
    limactl start -y "$name"
    "${guest[@]}" sudo systemctl start turnpanel-containers
    "${guest[@]}" sh -ec 'for i in $(seq 60); do if curl -fsS http://127.0.0.1:7440/api/v1/health 2>/dev/null; then exit 0; fi; sleep 1; done; exit 1'
    echo "Open http://127.0.0.1:7440 while this command runs. Ctrl+C closes the tunnel."
    exec ssh -F "${LIMA_HOME:-$HOME/.lima}/$name/ssh.config" -o ControlPath=none -o ExitOnForwardFailure=yes -NT -L 127.0.0.1:7440:127.0.0.1:7440 "lima-$name"
    ;;
  stop) "${guest[@]}" sudo systemctl stop turnpanel-containers ;;
  *) echo "usage: $0 prepare | stage <archive> | dev-link | native | join | grant <name> <absolute path> [ro|rw] | revoke <name> | test-move <image> | check [open|offline|benchmark|agents|desktop|folders] | start | stop" >&2; exit 2 ;;
esac
