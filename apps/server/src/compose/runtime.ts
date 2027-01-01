import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { ServerConfig } from "@turnpanel/config";
import { containerCapabilities, detectCapabilities, realProbes } from "../runtime/libkrun-config.js";
import { LibkrunRuntime, probeSandbox, releaseCgroups } from "../runtime/libkrun-runtime.js";
import { SandboxRuntimes } from "../runtime/sandbox-runtimes.js";
import type { RuntimeCapabilities, SpaceRuntime } from "../runtime/types.js";
import { readApkPackages, readEnvFile } from "../secrets/space-env-file.js";
import type { Layout } from "./layout.js";

interface SelectOptions {
  /** Pairing changes new placement without stranding existing local VM spaces. */
  hasLegacyVMs: boolean;
  config: ServerConfig;
  dataDir: string;
  /** The egress proxy's port for a space; the proxy is built after the runtime, so this looks it up late. */
  egressPort(spaceId: string): number | undefined;
  log(line: string): void;
}

/**
 * The runtimes for regular spaces (space-runtime.md §1, §9): libkrun VMs when this machine can run them and the
 * helpers are where the settings say, and on Linux containers when `turnpanel-sandbox` can run them. With neither
 * only teardown is available, and only Computer and local spaces can run.
 */
export function selectRuntime(o: SelectOptions): SandboxRuntimes {
  const cfg = o.config.values;
  const gvproxy = cfg.gvproxyBinary as string;
  if (!existsSync(gvproxy)) {
    o.log(`No sandboxes on this node: gvproxy isn't at ${gvproxy}. Set gvproxy_binary.`);
  }
  const baseImage = cfg.baseImage;
  const common = {
    dataDir: o.dataDir,
    vmmBinary: cfg.vmmBinary as string,
    gvproxyBinary: gvproxy,
    ...(baseImage ? { imagePath: () => baseImage } : {}),
    egressProxyPort: o.egressPort,
    log: (spaceId: string, line: string) => o.log(`space ${spaceId}: ${line}`),
  };
  // On Linux the container helper is asked once: containers use it, and VMs run in its user namespaces when it can
  // make them, so members can write /space (space-runtime.md §2).
  const sandbox = cfg.sandboxBinary as string;
  const sandboxProbe =
    process.platform === "linux" && existsSync(sandbox) ? probeSandbox(sandbox) : undefined;
  const userNamespace = sandboxProbe?.userNamespaces === true;
  const cleanupVm = new LibkrunRuntime({
    ...common,
    ...(userNamespace ? { vmmUserNamespace: { sandboxBinary: sandbox } } : {}),
  });
  let vm: LibkrunRuntime | undefined;
  if ((cfg.containerNode && !o.hasLegacyVMs) || baseImage?.endsWith(".tar.gz")) {
    o.log("Container profile configured. VM execution is disabled.");
  } else if (!existsSync(common.vmmBinary)) {
    o.log(
      `No VMs on this node: the turnpanel-vmm helper isn't at ${common.vmmBinary}. Set vmm_binary, or build apps/vmm.`,
    );
  } else {
    vm = existsSync(gvproxy) ? cleanupVm : undefined;
    const caps = vm?.capabilities();
    if (!caps?.vms) {
      o.log(`No VMs on this node (${caps?.reason ?? "unsupported"}).`);
      vm = undefined;
    } else if (process.platform === "linux" && !userNamespace) {
      o.log(
        `VMs here run without a user namespace (${sandboxProbe?.reason ?? "helper_missing"}), so only the guest's root can make files in /space.`,
      );
    }
  }
  const cleanupContainer = new LibkrunRuntime({
    ...common,
    container: { sandboxBinary: sandbox, probe: () => sandboxProbe },
  });
  let container: LibkrunRuntime | undefined;
  if (process.platform === "linux" && existsSync(gvproxy)) {
    container = cleanupContainer;
    const caps = container.capabilities();
    if (!caps.containers) {
      o.log(`No containers on this node (${caps.containerReason ?? "unsupported"}).`);
      container = undefined;
    } else if (!caps.containerLimits) {
      o.log(
        "Containers run here without cgroup limits: the service's cgroup isn't delegated (Delegate=yes).",
      );
    } else {
      // However the server ends (a stop, an update, a crash), the controllers go off, or systemd can't start it again
      // while a container outlives it. A kill no handler sees is left to install.sh, which does the same as root.
      process.once("exit", () => {
        const failed = releaseCgroups(sandbox);
        if (failed) o.log(`Turning the cgroup controllers off failed: ${failed}`);
      });
    }
  }
  if (!vm && !container) {
    o.log("Only the Computer space and local spaces run on this node.");
  }
  return new SandboxRuntimes(vm, container, () => hostVmCapabilities(o.config), {
    vm: cleanupVm,
    container: cleanupContainer,
  });
}

const hostFacts = new WeakMap<ServerConfig, RuntimeCapabilities>();

/**
 * Why this machine can or can't run space VMs, asked of the machine itself, for when there is no runtime to ask
 * (selectRuntime gave up). The machine comes first (Windows, an Intel Mac, a virtual machine without nested
 * virtualisation, no KVM) and the helpers last, so a missing turnpanel-vmm is named only when nothing else stands in
 * the way: the desktop app on Windows ships none, and saying it's missing would send people after the wrong fix.
 * On Linux it asks the container helper too, so a node with neither says why containers can't run instead of
 * losing the reason with the runtime (space-runtime.md §9.5). Asked once per configuration: the answer doesn't
 * change while the server runs.
 */
export function hostVmCapabilities(config: ServerConfig): RuntimeCapabilities {
  const known = hostFacts.get(config);
  if (known) return known;
  const vmm = config.values.vmmBinary as string;
  const caps = detectCapabilities(
    realProbes(vmm, (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" })),
  );
  const vmFacts: RuntimeCapabilities =
    caps.vms && !existsSync(config.values.gvproxyBinary as string)
      ? { ...caps, vms: false, reason: "vmm_missing", gpu: false }
      : caps;
  const sandbox = config.values.sandboxBinary as string;
  const facts: RuntimeCapabilities =
    process.platform === "linux"
      ? {
          ...vmFacts,
          ...containerCapabilities(existsSync(sandbox) ? probeSandbox(sandbox) : undefined),
          // Without gvproxy no container starts either, whatever the helper says.
          ...(existsSync(config.values.gvproxyBinary as string)
            ? {}
            : { containers: false, containerReason: "helper_missing" as const }),
        }
      : vmFacts;
  if (config.values.containerNode || config.values.baseImage?.endsWith(".tar.gz")) {
    facts.vms = false;
    facts.gpu = false;
  }
  hostFacts.set(config, facts);
  return facts;
}

/** The base image version spaces boot: the image file's name when one is configured, else `dev`. */
/** The version of a base image file named in the config, or null when none is. */
export function imageVersion(config: ServerConfig): string | null {
  const image = config.values.baseImage;
  return image ? basename(image).replace(/\.(img|tar\.gz)$/, "") : null;
}

/** Installs the packages in a space's environment file into its running VM (`space.env.toml`, base-image.md §4). */
export function applyEnvironment(
  runtime: SpaceRuntime | undefined,
  layout: Layout,
  spaceId: string,
  onError: (error: Error) => void,
): void {
  if (runtime?.status(spaceId) !== "running") return;
  const packages = readApkPackages(readEnvFile(layout.envFilePath(spaceId)));
  // A file with no packages (a new space's, or one whose last package was removed) leaves nothing to install, and
  // the agent refuses an empty list.
  if (packages.length === 0) return;
  void runtime
    .agent(spaceId)
    .applyEnvironment(packages)
    .then(async (proc) => {
      for await (const _chunk of proc.output) {
        // The package manager's output is only drained here; the VM's console log keeps it.
      }
    })
    .catch(onError);
}
