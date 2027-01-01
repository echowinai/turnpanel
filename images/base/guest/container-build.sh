#!/bin/sh
# Build in a private mount namespace on Linux, including a Lima Linux host.
set -eu
root=$1
mount --make-rprivate /
mkdir -p "$root/build"
mount --bind "$2" "$root/build"
mount --bind /dev "$root/dev"
mount -t proc proc "$root/proc"
mount -t sysfs sysfs "$root/sys"
cp -L /etc/resolv.conf "$root/etc/resolv.conf"
chroot "$root" /bin/sh /build/build-inside.sh
# Parallel compression on the build host only. Keep gzip compatibility and
# propagate both tar and compressor failures through tar's compressor option.
compressor=gzip
if command -v pigz >/dev/null 2>&1; then compressor="pigz -p 4"; fi
tar --numeric-owner -C "$root/target" -I "$compressor" -cf "$2/out/base.img" .
wc -c < "$2/out/base.img" > "$2/out/size-bytes"
