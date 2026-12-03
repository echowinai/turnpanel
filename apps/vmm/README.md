# turnpanel-vmm

One libkrun microVM per process (docs/specs/space-runtime.md section 2). The server starts one for every running space, and it keeps running if the server restarts.

```sh
./build.sh                          # build, and on macOS sign ad hoc with the hypervisor entitlement
dist/turnpanel-vmm <config.json>    # start the VM; returns when it powers off
dist/turnpanel-vmm --check <config.json>   # validate the config and refuse bad shares, start nothing
dist/turnpanel-vmm --probe          # can libkrun be loaded and a context created
```

The config is written by `LibkrunRuntime` (`apps/server/src/runtime/libkrun-config.ts`); `src/lib.rs` documents every field. The boot token for the guest agent comes in the environment variable `TP_VMM_GUEST_TOKEN` and is passed to the guest as `TP_GUEST_TOKEN`; it is never in the config or on the command line.

Exit codes: 2 bad usage or config, 3 a share was refused (`/`, the home folder or a folder containing it, TurnPanel's data folder or a folder inside it, a system folder, a link to one of these, a space folder that is not where it should be), 4 libkrun refused the setup. Otherwise libkrun exits the process with the guest's status.

## Getting libkrun

macOS (Apple silicon): `packaging/scripts/install-krun-macos.sh` (the release's pinned slp/krun tap, with gvproxy). Linux: your distribution's `libkrun` and `libkrunfw` packages, or build them from github.com/containers/libkrun and github.com/containers/libkrunfw. `build.sh` finds libkrun in `LIBKRUN_LIB_DIR`, the Homebrew prefix, or the usual system folders.

## How it finds libkrun at run time

- libkrun itself: linked as `@rpath/libkrun.1.dylib` (Linux: `libkrun.so`) with rpaths `<exe>/../lib`, `<exe>/lib` and the folder it was built against. A release ships both libraries in `lib/` next to the binary.
- libkrunfw (the kernel): libkrun loads it by bare name with `dlopen`, and macOS searches only system folders for that. On startup the helper looks in `TP_LIBKRUNFW_DIR`, `<exe>/../lib`, `<exe>/lib`, the build-time Homebrew folder and the usual install folders, then starts itself once more with `DYLD_FALLBACK_LIBRARY_PATH` pointing there. A hardened-runtime release build must allow that variable or ship libkrunfw where dyld already looks.

## Signing

`build.sh` signs ad hoc with `entitlements.plist` (`com.apple.security.hypervisor`), which is enough to run on the machine that built it. A release build signs with a Developer ID and the hardened runtime (docs/specs/distribution.md section 5); Homebrew's libkrun is signed by a different team, so such a build also needs the library validation exception or its own signed copy of libkrun.

## Tests

`cargo test` covers the config parser and the share checks (symbolic links, the home folder, the data folder, system folders). The server's tests boot a real VM through it when the image is built (apps/server/src/runtime/libkrun-runtime.vm.test.ts).
