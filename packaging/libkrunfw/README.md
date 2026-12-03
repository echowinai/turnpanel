# TurnPanel's kernel patches

Every space VM runs the Linux kernel inside libkrunfw. When the kernel needs a security fix that the pinned libkrunfw release doesn't have yet, TurnPanel carries the upstream fix here and applies it to every libkrunfw it ships:

| Build | How |
|---|---|
| Docker image and Linux tarball | `packaging/docker/Dockerfile` builds libkrunfw with `packaging/scripts/build-libkrunfw.sh install` |
| Mac app | The private release workflow `kernel-darwin` builds the kernel on Linux arm64 (`build-libkrunfw.sh kernel-c`), the desktop job compiles it into `libkrunfw.5.dylib` (`install-kernel-c`) and `stage-desktop.mjs --krunfw-lib` ships that instead of Homebrew's |
| Sources bundle | `packaging/scripts/sources-bundle.sh` adds the same patches to the libkrunfw source and kernel patches it publishes |

libkrunfw's Makefile applies every `patches/0*.patch` in order, so `build-libkrunfw.sh prepare` copies ours into its `patches/` folder. A patch that fixes an upstream bug has a `Fixed-in:` line naming the first fixed release of each stable series. It is applied while libkrunfw's kernel is older than that release, skipped once libkrunfw catches up, and the build stops if libkrunfw moves to a series the line doesn't name, so nobody ships a kernel without checking the fix is in it. Remove a patch when no supported libkrunfw needs it.

`0999-turnpanel-localversion.patch` adds `-tp<N>` to the kernel release, so `uname -r` in a space shows the running kernel has these patches (`6.12.109-tp1`; a plain `6.12.109` is an unpatched kernel). Bump `N` whenever the set of patches changes.

Development machines that use Homebrew's libkrunfw (`scripts/dev.mjs`, `apps/vmm/README.md`) run the unpatched kernel. Install a libkrunfw built by `build-libkrunfw.sh` (or point `TP_LIBKRUNFW_DIR` at one) to test with the patched kernel.

## Patches

### 0900: CVE-2026-98432, IPv4 TCP use-after-free in IP options

Upstream: "ipv4: free inet_opt and ireq_opt after an RCU grace period", fixed in 6.12.113 (stable commit `11a03ce3c4a6`), 6.18.56, 7.2.10 and 7.3. The patch is that stable commit unchanged.

Applicability, checked 2026-11-04 against libkrunfw 5.6.2 (the version the Dockerfile and release workflow pin):

- libkrunfw 5.6.2 builds Linux 6.12.109 and none of its patches touch `net/ipv4`; libkrunfw's main branch was also still on 6.12.109. A space VM reported `uname -r` 6.12.109 built by `root@libkrunfw`. So the shipped kernel had the bug.
- The bug is in `tcp_v4_syn_recv_sock()`, `inet_sock_destruct()` and `tcp_v4_reqsk_destructor()`: a SYN carrying IPv4 options makes the request socket hold `ireq_opt`, and a retransmitted SYN processed on another CPU can build a SYNACK from those options after the child socket freed them. It needs a listening TCP socket on IPv4, SYNs with IP options, and a race (or request migration with `net.ipv4.tcp_migrate_req=1`). The space kernel has `CONFIG_INET`, so the code is built in.
- From outside the VM: not reachable as far as we can tell. The VM's only network is gvproxy (docs/specs/vm-networking.md), a user-space TCP/IP stack. Previews and login forwards are proxied connections that gvproxy opens to the guest itself, and replies to the guest's own connections come from gvproxy's stack too, so packets from other machines never reach the guest kernel and gvproxy doesn't send IP options. This is the inference from gvproxy's design, not a test of every path.
- From inside the VM: reachable. Any process in a space can open a listener on `127.0.0.1` and connect to it with `setsockopt(IP_OPTIONS)` (record route and timestamp options need no privilege), so code an agent or member runs could try to turn the bug into kernel memory corruption: root in the VM, which would let it bypass the egress rules `tp-guest` loads (docs/specs/vm-networking.md section 3). Leaving the VM still needs a separate hypervisor bug.

Validation: the patch applies cleanly after libkrunfw 5.6.2's own patches to the 6.12.109 source (`git apply`, the same as libkrunfw's `patch -p1`), `struct ip_options_rcu` has the `rcu` head `kfree_rcu()` needs, and `scripts/release-scripts.test.ts` checks that every build path runs it.

Remaining risk: a released build has the fix only after the next release rebuilds libkrunfw (Docker image, Linux tarball, Mac app); spaces pick it up when their VM restarts on the new version. Development Macs on Homebrew's libkrunfw stay unpatched. Confirm in a running space by running `packaging/scripts/build-libkrunfw.sh check` from a checkout of this repository: it reads `uname -r` and fails unless the kernel has every fix the patches carry (`-tp1`, or an upstream release with the fix).

Runtime check, 2026-11-04 (ticket #110): a security scan of a space VM, run against commit `d70faac`, which predates this fix, measured `6.12.109 #1 SMP Mon Sep 21 20:29:27 CEST 2026`, built by `root@libkrunfw`, with no `-tp` marker. `build-libkrunfw.sh check` in a space reports the same kernel as `MISSING CVE-2026-98432`. That is the unpatched libkrunfw 5.6.2 kernel this patch exists for, expected until a release rebuilt through this script reaches the host and the space VM restarts. No listener sweep, exploit traffic or reboot was done. The scan saw only the guest kernel: the kernels of the hosts that run TurnPanel (the Mac, the Linux server, a container host, whose kernel a container space shares) come from their own operating systems and have to be checked and patched there.
