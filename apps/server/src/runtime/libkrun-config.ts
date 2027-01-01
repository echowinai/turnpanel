import { accessSync, constants, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { NetworkPolicy } from "@turnpanel/api";
import type { ContainerReason, RuntimeCapabilities, SpaceSpec } from "./types.js";

// Everything here is a pure function of its inputs, so the VM's configuration and the
// capability decision can be tested without a hypervisor.

/** gvproxy's default network (vm-networking.md section 1). The guest address is fixed, so no DHCP wait. */
export const GUEST_NET = {
  mac: "5a:94:ef:e4:0c:ee",
  /** The host as the guest sees it: gvproxy maps this address to the host's loopback. */
  hostAddr: "192.168.127.254",
} as const;

/** The vsock port the guest agent dials (apps/guest-agent, agent.EnvPort default). */
export const GUEST_VSOCK_PORT = 1024;

/** What a space needs from the host, decided before the VM is started. */
export interface VmLayout {
  spaceId: string;
  spec: SpaceSpec;
  dataDir: string;
  /** The read-only base image file. */
  baseImage: string;
  /** Short folder for the Unix sockets (paths must fit in 104 bytes). */
  socketDir: string;
  consoleLog: string;
  /** Host ports behind the guest's turnpanel.internal and proxy.turnpanel.internal. */
  internalPort: number;
  egressPort?: number;
  /** The GPU window, set only when the VM gets the GPU. */
  gpuVramMiB?: number;
}

export const spaceFolderPath = (dataDir: string, spaceId: string, spec?: SpaceSpec): string =>
  spec?.folder ?? join(dataDir, "spaces", spaceId, "folder");

export const dataDiskPath = (dataDir: string, spaceId: string): string =>
  join(dataDir, "spaces", spaceId, "disks", "data.img");

export const runDirPath = (dataDir: string, spaceId: string): string =>
  join(dataDir, "spaces", spaceId, "run");

/** A container space's data folder, its counterpart of the data disk (space-runtime.md section 9.2). */
export const containerDataPath = (dataDir: string, spaceId: string): string =>
  join(dataDir, "spaces", spaceId, "disks", "data");

/** Where a base image is unpacked for containers: next to the image file, `<image>.rootfs`. */
export const rootfsPath = (imageFile: string): string =>
  `${imageFile.replace(/\.(img|tar\.gz)$/, "")}.rootfs`;

/** The JSON file turnpanel-sandbox reads (apps/guest-agent/internal/sandbox/config.go, `Config`). */
export interface SandboxConfig {
  spaceId: string;
  vcpus: number;
  memoryMiB: number;
  /** CPU and memory without limits: the container may use all of the node's. */
  uncapped?: boolean;
  image: string;
  rootfs: string;
  data: string;
  shares: VmmConfig["shares"];
  guestSocket: string;
  network: { socket: string; local: string; mac: string };
  exec: { path: string; args: string[] };
  env: Record<string, string>;
  consoleOutput: string;
  protected: { dataDir: string; home: string };
}

/** A container's configuration: a VM's, with folders in place of the disks and a Unix socket in place of vsock. */
export function buildSandboxConfig(input: BuildConfigInput & { localNetSocket: string }): SandboxConfig {
  const vm = buildVmmConfig(input);
  const { layout } = input;
  return {
    spaceId: layout.spec.spaceId,
    vcpus: vm.vcpus,
    memoryMiB: vm.memoryMiB,
    ...(layout.spec.capped === false ? { uncapped: true } : {}),
    image: layout.baseImage,
    rootfs: rootfsPath(layout.baseImage),
    data: containerDataPath(layout.dataDir, layout.spec.spaceId),
    shares: vm.shares,
    guestSocket: input.guestSocket,
    network: { socket: input.netSocket, local: input.localNetSocket, mac: GUEST_NET.mac },
    exec: { path: vm.exec.path, args: ["-mode", "container"] },
    env: { ...vm.env, TP_GUEST_MODE: "container" },
    consoleOutput: vm.consoleOutput,
    protected: vm.protected,
  };
}

/** The JSON file turnpanel-vmm reads (apps/vmm/src/lib.rs, `Config`). */
export interface VmmConfig {
  vcpus: number;
  memoryMiB: number;
  disks: { id: string; path: string; readOnly?: boolean }[];
  rootDisk: { device: string; fstype: string; options: string };
  shares: {
    tag: string;
    path: string;
    kind: "space" | "granted";
    readOnly?: boolean;
    expectedPath?: string;
  }[];
  vsock: { port: number; socket: string };
  network: { mode: "gvproxy"; socket: string; mac: string };
  gpu?: { vramMiB: number };
  exec: { path: string; args: string[] };
  env: Record<string, string>;
  consoleOutput: string;
  logLevel: number;
  protected: { dataDir: string; home: string };
}

export function policyName(policy: NetworkPolicy): "open" | "allowlist" | "offline" {
  return policy.mode === "allow_list" ? "allowlist" : policy.mode;
}

/** What tp-guest reads in VM mode (apps/guest-agent/internal/vmsetup/options.go). None of it is secret. */
export function guestEnvironment(layout: VmLayout): Record<string, string> {
  const { spec } = layout;
  const env: Record<string, string> = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: "/root",
    TP_GUEST_MODE: "vm",
    TP_GUEST_IMAGE_VERSION: spec.imageVersion,
    TP_GUEST_PORT: String(GUEST_VSOCK_PORT),
    TP_GUEST_POLICY: policyName(spec.network),
    TP_GUEST_HOST_ADDR: GUEST_NET.hostAddr,
    TP_GUEST_INTERNAL_PORT: String(layout.internalPort),
    TP_GUEST_HOSTNAME: hostnameFor(spec.spaceId),
  };
  if (layout.egressPort) env.TP_GUEST_EGRESS_PORT = String(layout.egressPort);
  if (spec.folders.length > 0) {
    env.TP_GUEST_SHARES = spec.folders.map((f) => `${f.mountName}=${f.readOnly ? "ro" : "rw"}`).join(",");
  }
  return env;
}

/** A DNS-safe host name from a space id (letters, digits and dashes, at most 32 characters). */
export function hostnameFor(spaceId: string): string {
  const clean = spaceId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (clean || "space").slice(0, 32);
}

const MOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

/** Rejects mount names the guest would refuse, so the mistake shows up at `ensure`, not at boot. */
export function validateFolders(folders: SpaceSpec["folders"]): string | null {
  const seen = new Set<string>();
  for (const f of folders) {
    if (!MOUNT_NAME.test(f.mountName) || f.mountName === "space") {
      return `"${f.mountName}" cannot be a folder name inside the space. Use letters, digits, dots, dashes and underscores, starting with a letter or digit, and not "space".`;
    }
    if (seen.has(f.mountName))
      return `The folder name "${f.mountName}" is used twice. Give each folder its own name.`;
    seen.add(f.mountName);
  }
  return null;
}

export interface BuildConfigInput {
  layout: VmLayout;
  home: string;
  netSocket: string;
  guestSocket: string;
  logLevel?: number;
}

export function buildVmmConfig(input: BuildConfigInput): VmmConfig {
  const { layout, home } = input;
  const { spec, dataDir } = layout;
  const spaceFolder = spaceFolderPath(dataDir, spec.spaceId, spec);
  return {
    vcpus: spec.vcpus,
    memoryMiB: spec.memoryMiB,
    // Disk order is the guest's device order: /dev/vda is the base, /dev/vdb the data disk.
    disks: [
      { id: "base", path: layout.baseImage, readOnly: true },
      { id: "data", path: dataDiskPath(dataDir, spec.spaceId) },
    ],
    rootDisk: { device: "/dev/vda", fstype: "ext4", options: "ro" },
    shares: [
      { tag: "space", path: spaceFolder, kind: "space", expectedPath: spaceFolder },
      ...spec.folders.map((f) => ({
        tag: f.mountName,
        path: f.hostPath,
        kind: "granted" as const,
        readOnly: f.readOnly,
      })),
    ],
    vsock: { port: GUEST_VSOCK_PORT, socket: input.guestSocket },
    network: { mode: "gvproxy", socket: input.netSocket, mac: GUEST_NET.mac },
    ...(layout.gpuVramMiB ? { gpu: { vramMiB: layout.gpuVramMiB } } : {}),
    exec: { path: "/usr/lib/turnpanel/tp-guest", args: ["-mode", "vm"] },
    env: guestEnvironment(layout),
    consoleOutput: layout.consoleLog,
    logLevel: input.logLevel ?? 1,
    protected: { dataDir, home },
  };
}

/** Guest memory and the GPU window together must fit in 64 GiB less 2 GiB (apps/vmm, MAX_MEMORY_AND_VRAM_MIB). */
const MAX_MEMORY_AND_VRAM_MIB = 63488;
/**
 * Room left for the device windows libkrun places before the GPU's (the virtio-fs caches and the
 * MMIO hole): with 512 MiB of memory the GPU window starts at 3.5 GiB, not 3, so krunkit's sizing
 * alone would end it at 64.5 GiB, past the guest's 36-bit address space.
 */
const OTHER_WINDOWS_MIB = 8192;

/**
 * The GPU window for a VM with this much memory: what is left of the guest's address space after
 * its memory (rounded up to the next whole GiB) and the other device windows, and no more than the
 * host's memory. Zero when nothing is left. It is mapped as the guest uses it, so it reserves nothing.
 */
export function gpuWindowMiB(memoryMiB: number, hostMemoryMiB: number): number {
  const rounded = (Math.floor(memoryMiB / 1024) + 1) * 1024;
  return Math.max(0, Math.min(MAX_MEMORY_AND_VRAM_MIB - rounded - OTHER_WINDOWS_MIB, hostMemoryMiB));
}

// -- capabilities ---------------------------------------------------------

/** What the host can tell us; replaced in tests. */
export interface HostProbes {
  platform: NodeJS.Platform;
  arch: string;
  /** macOS: `sysctl kern.hv_support` is 1. */
  hypervisorSupported(): boolean;
  /** Linux: whether /dev/kvm exists and this process may use it. */
  kvm(): "ok" | "missing" | "denied";
  /**
   * Whether this computer is itself a virtual machine (a cloud server, a VM on a desktop hypervisor), so missing
   * virtualisation is its host's nested virtualisation being off rather than a firmware switch. False when unknown.
   */
  insideVm?(): boolean;
  /** Whether the turnpanel-vmm binary is there. */
  vmmPresent(): boolean;
  /** Whether turnpanel-vmm's libkrun has its GPU device (`turnpanel-vmm --probe`). */
  gpu(): boolean;
  cpus: number;
  totalMemMiB: number;
}

export function detectCapabilities(p: HostProbes): RuntimeCapabilities {
  const base = { maxVcpus: p.cpus, memoryMiB: p.totalMemMiB, gpu: false };
  const no = (reason: NonNullable<RuntimeCapabilities["reason"]>): RuntimeCapabilities => ({
    vms: false,
    reason,
    ...base,
  });
  if (p.platform === "win32") return no("windows");
  if (p.platform === "darwin") {
    if (p.arch !== "arm64") return no("intel_mac");
    // Apple silicon Macs always have the framework; a false answer means a virtual machine without nested virtualization.
    if (!p.hypervisorSupported()) return no(p.insideVm?.() ? "virtual_machine" : "no_kvm");
  } else if (p.platform === "linux") {
    const kvm = p.kvm();
    if (kvm === "missing") return no(p.insideVm?.() ? "virtual_machine" : "no_kvm");
    if (kvm === "denied") return no("kvm_permission");
  } else {
    return no("no_kvm");
  }
  if (!p.vmmPresent()) return no("vmm_missing");
  return { vms: true, ...base, gpu: p.gpu() };
}

/** The probes for this machine. `sysctl` is only run on macOS. */
export function realProbes(vmmBinary: string, run: (cmd: string, args: string[]) => string): HostProbes {
  // The answer is fixed by the installed libkrun, so the helper is asked once.
  let gpu: boolean | undefined;
  return {
    platform: process.platform,
    arch: process.arch,
    hypervisorSupported: () => {
      try {
        return run("/usr/sbin/sysctl", ["-n", "kern.hv_support"]).trim() === "1";
      } catch {
        return false;
      }
    },
    insideVm: () => {
      try {
        // macOS says so itself; Linux CPUs carry the "hypervisor" flag when they are a guest's.
        if (process.platform === "darwin")
          return run("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"]).trim() === "1";
        return /^flags\s*:.*\bhypervisor\b/m.test(readFileSync("/proc/cpuinfo", "utf8"));
      } catch {
        return false;
      }
    },
    kvm: () => {
      try {
        accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
        return "ok";
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "denied";
      }
    },
    vmmPresent: () => {
      try {
        accessSync(vmmBinary, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    gpu: () => {
      if (gpu === undefined) {
        try {
          gpu = (JSON.parse(run(vmmBinary, ["--probe"])) as { gpu?: unknown }).gpu === true;
        } catch {
          gpu = false;
        }
      }
      return gpu;
    },
    cpus: os.availableParallelism(),
    totalMemMiB: Math.floor(os.totalmem() / 2 ** 20),
  };
}

/** What turnpanel-sandbox --probe prints (apps/guest-agent/internal/sandbox, `ProbeResult`). */
export interface SandboxProbe {
  containers: boolean;
  reason?: string;
  message?: string;
  limits: boolean;
  /** Whether the service account can make mapped user namespaces, which Linux VMs run in too. */
  userNamespaces?: boolean;
}

/** What to do about each reason a node cannot run containers (space-runtime.md section 9.5). */
export const CONTAINER_HELP: Record<ContainerReason, string> = {
  not_linux: "Containers need Linux. On a Mac, spaces run in VMs; on Windows, use a local space.",
  helper_missing:
    "turnpanel-sandbox or gvproxy was not found. Reinstall TurnPanel, or set sandbox_binary and gvproxy_binary.",
  no_user_namespaces:
    "Allow unprivileged user namespaces for the TurnPanel container helper in your system policy.",
  no_subids: "Assign unused subordinate UID and GID ranges to the Linux account running TurnPanel.",
  no_newuidmap:
    "newuidmap and newgidmap are missing. Install the uidmap package (Debian, Ubuntu) or shadow-utils (Fedora).",
  debugfs_missing: "debugfs is missing, so the base image can't be unpacked. Install e2fsprogs.",
  no_tun:
    "The service account can't open /dev/net/tun. Load the tun module; most distributions make it readable and writable by everyone.",
};

/** What a node can do with containers, from the helper's probe; `not_linux` is decided before. */
export function containerCapabilities(
  probe: SandboxProbe | undefined,
): Pick<RuntimeCapabilities, "containers" | "containerReason" | "containerLimits"> {
  if (!probe) return { containers: false, containerReason: "helper_missing", containerLimits: false };
  if (probe.containers) return { containers: true, containerLimits: probe.limits };
  const known = Object.hasOwn(CONTAINER_HELP, probe.reason ?? "");
  return {
    containers: false,
    containerReason: (known ? probe.reason : "no_user_namespaces") as ContainerReason,
    containerLimits: false,
  };
}

/** What to do about each reason a node cannot run VMs (space-runtime.md section 6). */
export const CAPABILITY_HELP: Record<NonNullable<RuntimeCapabilities["reason"]>, string> = {
  intel_mac: "Intel Macs cannot run space VMs. This node can only host the Computer space.",
  virtual_machine:
    "This machine is itself a virtual machine whose host doesn't pass hardware virtualization through. Turn on nested virtualization in the hypervisor or cloud provider, or use a physical machine.",
  no_kvm:
    "This machine has no hardware virtualization available. On Linux, enable KVM (check that /dev/kvm exists); in a container, pass --device /dev/kvm.",
  kvm_permission:
    "The TurnPanel service account cannot use /dev/kvm. Add it to the group that owns /dev/kvm (usually 'kvm') and restart the service.",
  windows: "Windows cannot run space VMs yet. This node can only host the Computer space.",
  hypervisor_entitlement_missing:
    "turnpanel-vmm is not signed with the hypervisor entitlement. Run apps/vmm/build.sh, or install a signed build.",
  vmm_missing:
    "turnpanel-vmm was not found or is not executable. Build it with apps/vmm/build.sh, or reinstall TurnPanel.",
};
