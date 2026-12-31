import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { promisify } from "node:util";
import type { settingsTools } from "@turnpanel/api";
import { parseVmStat } from "../models/local-fit.js";
import type { ContainerReason, RuntimeCapabilities } from "../runtime/types.js";

const execFileAsync = promisify(execFile);
export type Run = (command: string, args: string[]) => Promise<string>;
const defaultRun: Run = async (command, args) => {
  const { stdout } = await execFileAsync(command, args, {
    timeout: 8000,
    windowsHide: true,
  });
  return stdout;
};

/** How to turn host disk encryption on, per OS (screens.md section 3, step 2). */
export const ENCRYPTION_HOWTO: Record<"darwin" | "linux" | "win32", string> = {
  darwin: "Open System Settings, Privacy & Security, FileVault, and turn it on.",
  linux:
    "Encrypt the disk holding the data folder with LUKS (your installer offers it when you set up the disk), or put the data folder on an encrypted volume.",
  win32:
    "Open Settings, Privacy & security, Device encryption (or BitLocker drive encryption), and turn it on.",
};

/** Whether the disk holding `dataDir` is encrypted. `unknown` when the OS won't say without administrator rights. */
export async function diskEncryptionState(
  platform: NodeJS.Platform,
  dataDir: string,
  run: Run = defaultRun,
): Promise<"on" | "off" | "unknown"> {
  try {
    if (platform === "darwin") {
      const out = await run("fdesetup", ["status"]);
      if (/FileVault is On/i.test(out)) return "on";
      if (/FileVault is Off/i.test(out)) return "off";
      return "unknown";
    }
    if (platform === "linux") {
      const source = (await run("findmnt", ["-no", "SOURCE", "-T", dataDir])).trim();
      if (!source) return "unknown";
      // `lsblk -s` lists the device and what it sits on; a `crypt` layer is LUKS.
      const types = await run("lsblk", ["-no", "TYPE", "-s", source]);
      return /\bcrypt\b/.test(types) ? "on" : "off";
    }
    if (platform === "win32") {
      const drive = dataDir.slice(0, 2);
      const out = await run("manage-bde", ["-status", drive]);
      if (/Protection Status:\s+Protection On/i.test(out)) return "on";
      if (/Protection Status:\s+Protection Off/i.test(out)) return "off";
      return "unknown";
    }
  } catch {
    return "unknown";
  }
  return "unknown";
}
const VM_REASONS: Record<
  string,
  {
    reason: string;
    fix: string | null;
  }
> = {
  intel_mac: {
    reason: "This is an Intel Mac, and sandboxes need a Mac with Apple silicon.",
    fix: "Run regular spaces on another node (an Apple silicon Mac or a Linux machine), or use this one for the Computer space only.",
  },
  virtual_machine: {
    reason:
      "This computer is itself a virtual machine (a cloud server or a VM on another computer), and its host doesn't let it run virtual machines of its own.",
    fix: "Turn on nested virtualisation for this VM in its hypervisor or cloud provider, or run TurnPanel on a physical machine.",
  },
  no_kvm: {
    reason: "Hardware virtualisation is turned off or missing on this computer.",
    fix: "Turn on virtualisation (VT-x or AMD-V, sometimes called SVM) in the firmware settings, then restart.",
  },
  kvm_permission: {
    reason:
      "The computer can run virtual machines, but TurnPanel's user account isn't allowed to (it can't use /dev/kvm).",
    fix: "Add the TurnPanel service's user to the kvm group, then restart the service.",
  },
  windows: {
    reason: "Sandboxes don't run on Windows yet.",
    fix: "Run regular spaces on another node; this one can hold the Computer space.",
  },
  hypervisor_entitlement_missing: {
    reason: "This build's sandbox helper (turnpanel-vmm) isn't signed to use the Mac's hypervisor.",
    fix: "Use an official build, or sign the helper with the hypervisor entitlement (see apps/vmm).",
  },
  vmm_missing: {
    reason:
      "The computer could run sandboxes, but TurnPanel's sandbox helpers (turnpanel-vmm and gvproxy) aren't installed where the settings say.",
    fix: "Install them next to the server, or set vmm_binary and gvproxy_binary.",
  },
};
export function vmView(caps: RuntimeCapabilities | undefined): {
  available: boolean;
  reason: string | null;
  howToFix: string | null;
  gpu: boolean;
} {
  if (!caps) {
    const r = VM_REASONS.vmm_missing;
    return {
      available: false,
      reason: r?.reason ?? null,
      howToFix: r?.fix ?? null,
      gpu: false,
    };
  }
  if (caps.vms)
    return {
      available: true,
      reason: null,
      howToFix: null,
      gpu: caps.gpu,
    };
  const r = (caps.reason && VM_REASONS[caps.reason]) || undefined;
  return {
    available: false,
    gpu: false,
    reason: r?.reason ?? "This machine can't run space VMs.",
    howToFix:
      caps.reason === "no_kvm" && process.arch !== "x64"
        ? "Check that the Linux host supports KVM and provides /dev/kvm, or use containers."
        : (r?.fix ?? null),
  };
}

/** Why containers can't run here, in plain words, and what to do (space-runtime.md section 9.5). */
const CONTAINER_REASONS: Record<
  ContainerReason,
  {
    reason: string;
    fix: string | null;
  }
> = {
  not_linux: {
    reason: "Containers need Linux.",
    fix: null,
  },
  helper_missing: {
    reason:
      "TurnPanel's container helpers (turnpanel-sandbox and gvproxy) aren't installed where the settings say.",
    fix: "Reinstall TurnPanel, or set sandbox_binary and gvproxy_binary.",
  },
  no_user_namespaces: {
    reason: "This system doesn't let TurnPanel's account make user namespaces.",
    fix: "Ask your administrator to allow unprivileged user namespaces for the TurnPanel container helper.",
  },
  no_subids: {
    reason: "TurnPanel's account has no subordinate user ids for the people in a container.",
    fix: "Ask your administrator to assign unused subordinate UID and GID ranges to the Linux account running TurnPanel.",
  },
  no_newuidmap: {
    reason: "newuidmap and newgidmap aren't installed.",
    fix: "Install the uidmap package (Debian, Ubuntu) or shadow-utils (Fedora).",
  },
  debugfs_missing: {
    reason: "debugfs isn't installed, so the base image can't be unpacked.",
    fix: "Install e2fsprogs.",
  },
  no_tun: {
    reason: "TurnPanel's account can't open /dev/net/tun, which gives each container its network.",
    fix: "Load the tun module; most distributions make /dev/net/tun readable and writable by everyone.",
  },
};
export function containerView(
  caps: RuntimeCapabilities | undefined,
  facts: {
    platform: NodeJS.Platform;
  },
): {
  available: boolean;
  reason: string | null;
  howToFix: string | null;
  limits: boolean;
} {
  if (caps?.containers)
    return {
      available: true,
      reason: null,
      howToFix: null,
      limits: caps.containerLimits === true,
    };
  const why: ContainerReason =
    facts.platform !== "linux" ? "not_linux" : (caps?.containerReason ?? "helper_missing");
  const r = CONTAINER_REASONS[why];
  return {
    available: false,
    reason: r.reason,
    howToFix: r.fix,
    limits: false,
  };
}
export interface ProbeDeps {
  variant?: () => "personal" | "server";
  /** Who this workspace is set up for (editions.md section 0). */

  /** TurnPanel's website when this build knows it (official builds), for links to TurnPanel Server and Cloud. */
  website?(): string | undefined;
  platform?: NodeJS.Platform;
  dataDir: string;
  capabilities(): RuntimeCapabilities | undefined;
  gpu(): Promise<
    {
      name: string;
      memoryBytes?: number | undefined;
    }[]
  >;
  run?: Run;
}
const MIB = 1024 * 1024;
const GIB = 1024 ** 3;
async function macAvailableMiB(run: Run = defaultRun): Promise<number | undefined> {
  try {
    return parseVmStat(await run("vm_stat", []));
  } catch {
    return undefined;
  }
}
export async function probeMachine(d: ProbeDeps): Promise<Omit<settingsTools.MachineView, "baseImage">> {
  const platform = (d.platform ?? process.platform) as "darwin" | "linux" | "win32";
  const fsStats = await statfs(d.dataDir).catch(() => undefined);
  const gpus = await d.gpu().catch(() => []);
  const first = gpus[0];
  // macOS reports almost nothing as free because it keeps caches; what a program can get is free plus reclaimable.
  const reclaimed = platform === "darwin" ? await macAvailableMiB(d.run) : undefined;
  const freeMiB = reclaimed ?? Math.round(freemem() / MIB);
  const gpu = {
    name: first?.name ?? null,
    memoryMiB: first?.memoryBytes ? Math.round(first.memoryBytes / MIB) : null,
  };
  return {
    variant: d.variant?.() ?? "server",
    teamLinks: (() => {
      const site = d.website?.();
      return site
        ? {
            server: `${site}/server`,
            cloud: `${site}/cloud`,
          }
        : null;
    })(),
    platform,
    arch: process.arch,
    vms: vmView(d.capabilities()),
    containers: containerView(d.capabilities(), {
      platform,
    }),
    memory: {
      totalMiB: Math.round(totalmem() / MIB),
      freeMiB,
    },
    cpus: cpus().length,
    gpu,
    disk: {
      dataDir: d.dataDir,
      freeGiB: fsStats ? Math.round(((fsStats.bavail * fsStats.bsize) / GIB) * 10) / 10 : 0,
      totalGiB: fsStats ? Math.round(((fsStats.blocks * fsStats.bsize) / GIB) * 10) / 10 : 0,
    },
    diskEncryption: {
      state: await diskEncryptionState(platform, d.dataDir, d.run),
      howToEnable: ENCRYPTION_HOWTO[platform] ?? ENCRYPTION_HOWTO.linux,
    },
  };
}
