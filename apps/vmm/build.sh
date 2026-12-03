#!/usr/bin/env bash
# Builds turnpanel-vmm into apps/vmm/dist/turnpanel-vmm and, on macOS, signs it ad hoc with
# the hypervisor entitlement (entitlements.plist). Release builds are signed with a Developer
# ID and the hardened runtime instead (docs/specs/distribution.md section 5).
#
#   ./build.sh            release build
#   LIBKRUN_LIB_DIR=/path/to/lib ./build.sh   build against libkrun somewhere else
#
# Where the binary finds libkrun at run time: on macOS it is linked as @rpath/libkrun.1.dylib
# with these rpaths, tried in order: <exe>/../lib, <exe>/lib, then the folder it was built
# against (Homebrew's /opt/homebrew/opt/libkrun/lib). libkrun then loads libkrunfw by name
# with dlopen, so keep libkrunfw.5.dylib in one of the same folders or in the dyld fallback path.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v cargo >/dev/null 2>&1; then
  for p in "$(brew --prefix rustup 2>/dev/null)/bin" "$HOME/.cargo/bin"; do
    [ -x "$p/cargo" ] && PATH="$p:$PATH" && break
  done
fi
command -v cargo >/dev/null 2>&1 || { echo "build.sh: cargo is not installed. Install Rust with rustup." >&2; exit 1; }

cargo build --release
mkdir -p dist
cp target/release/turnpanel-vmm dist/turnpanel-vmm

if [ "$(uname -s)" = "Darwin" ]; then
  # Make the libkrun reference relocatable so a bundled copy next to the binary wins.
  current=$(otool -L dist/turnpanel-vmm | awk '/libkrun\.[0-9]*\.dylib/ {print $1; exit}')
  if [ -n "$current" ] && [ "${current#@rpath/}" = "$current" ]; then
    install_name_tool -change "$current" "@rpath/$(basename "$current")" dist/turnpanel-vmm
  fi
  codesign --force --sign - --entitlements entitlements.plist dist/turnpanel-vmm
  codesign --verify --verbose=1 dist/turnpanel-vmm
fi
echo "built $(pwd)/dist/turnpanel-vmm"
