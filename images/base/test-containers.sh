#!/usr/bin/env bash
# Runs the container end-to-end test (apps/guest-agent/internal/sandbox/container_vm_test.go) on a real Linux kernel,
# inside a VM booted from a base image, on an Apple silicon Mac with turnpanel-vmm built (apps/vmm/build.sh). It runs
# twice: as root, and as an ordinary account with newuidmap, subordinate ids and a delegated cgroup, as the server
# runs on a Linux host. The second run needs the internet inside the VM, to install newuidmap from Alpine.
#
#   images/base/test-containers.sh [base image]     the newest image in images/base/out by default
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
image="${1:-$(ls -t "$root"/images/base/out/base-*-aarch64.img | head -1)}"
vmm="$root/apps/vmm/dist/turnpanel-vmm"
[ -x "$vmm" ] || { echo "Build turnpanel-vmm first: apps/vmm/build.sh" >&2; exit 1; }
gvproxy_version="$(sed -n 's/^ARG GVPROXY_VERSION=//p' "$root/packaging/docker/Dockerfile")"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/t/agent"
(
  cd "$root/apps/guest-agent"
  export CGO_ENABLED=0 GOOS=linux GOARCH=arm64
  go build -o "$work/t/agent/tp-guest" ./cmd/tp-guest
  go build -o "$work/t/turnpanel-sandbox" ./cmd/turnpanel-sandbox
  go test -c -tags sandboxvm -o "$work/t/sandbox.test" ./internal/sandbox
)
git clone -q --depth 1 --branch "v$gvproxy_version" https://github.com/containers/gvisor-tap-vsock "$work/gvtap" 2>/dev/null
(cd "$work/gvtap" && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -o "$work/t/gvproxy" ./cmd/gvproxy)

name="$(basename "$image")"
cat > "$work/t/inside.sh" <<INSIDE
mount -t proc proc /proc 2>/dev/null; mount -t sysfs sys /sys 2>/dev/null; mount -t devtmpfs dev /dev 2>/dev/null
mount -t tmpfs tmpfs /tmp; mount -t tmpfs tmpfs /run; mount -t tmpfs tmpfs /home
mount -t virtiofs img /srv
mkfs.ext4 -q -F /dev/vdb >/dev/null && mount /dev/vdb /media
echo "nameserver 1.1.1.1" > /tmp/resolv && mount --bind /tmp/resolv /etc/resolv.conf
cd /mnt
export TP_SANDBOX_HELPER=/mnt/turnpanel-sandbox TP_SANDBOX_IMAGE=/srv/$name TP_SANDBOX_AGENT=/mnt/agent/tp-guest TP_SANDBOX_EXPECT_LIMITS=1 TP_SANDBOX_GVPROXY=/mnt/gvproxy

echo "=== as root"
mkdir -p /media/root
TP_SANDBOX_WORK=/media/root TP_SANDBOX_EXPECT_ROOT_UID=0 ./sandbox.test -test.v -test.run TestAContainer
echo "ROOT=\$?"

echo "=== rootless"
mkdir -p /media/ov
for d in etc usr lib var bin sbin; do
  mkdir -p /media/ov/\$d/u /media/ov/\$d/w
  mount -t overlay overlay -o lowerdir=/\$d,upperdir=/media/ov/\$d/u,workdir=/media/ov/\$d/w /\$d
done
echo "nameserver 1.1.1.1" > /etc/resolv.conf
apk add -q shadow-uidmap
adduser -D -u 998 tester
echo "tester:100000:65536" > /etc/subuid; echo "tester:100000:65536" > /etc/subgid
chmod 666 /dev/net/tun
mkdir -p /media/rootless && chown tester /media/rootless
# A delegated cgroup, as systemd gives the service.
echo "+cpu +memory +pids" > /sys/fs/cgroup/cgroup.subtree_control
mkdir -p /sys/fs/cgroup/svc && chown -R tester /sys/fs/cgroup/svc
sh -c 'echo \$\$ > /sys/fs/cgroup/svc/cgroup.procs; exec su tester -s /bin/sh -c "TP_SANDBOX_WORK=/media/rootless TP_SANDBOX_EXPECT_ROOT_UID=998 /mnt/sandbox.test -test.v -test.run TestAContainer"'
echo "ROOTLESS=\$?"
INSIDE

truncate -s 8G "$work/scratch.img"
cat > "$work/vm.json" <<JSON
{ "vcpus": 4, "memoryMiB": 4096,
  "disks": [{"id":"base","path":"$image","readOnly":true},{"id":"scratch","path":"$work/scratch.img"}],
  "rootDisk": {"device":"/dev/vda","fstype":"ext4","options":"ro"},
  "shares": [{"tag":"t","path":"$work/t","kind":"granted"},{"tag":"img","path":"$(dirname "$image")","kind":"granted","readOnly":true}],
  "network": {"mode":"tsi"},
  "exec": {"path":"/bin/sh","args":["-c","mount -t virtiofs t /mnt && exec /bin/sh /mnt/inside.sh"]},
  "consoleOutput": "$work/console.log",
  "protected": {"dataDir": "$work/nonexistent"} }
JSON
"$vmm" "$work/vm.json" >/dev/null 2>&1 || true
cat "$work/console.log"
grep -q "^ROOT=0" "$work/console.log" && grep -q "^ROOTLESS=0" "$work/console.log"
