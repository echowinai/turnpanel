import { describe, expect, it } from "vitest";
import {
  buildSandboxConfig,
  buildVmmConfig,
  detectCapabilities,
  GUEST_NET,
  gpuWindowMiB,
  guestEnvironment,
  type HostProbes,
  hostnameFor,
  type VmLayout,
  validateFolders,
} from "./libkrun-config.js";
import type { SpaceSpec } from "./types.js";

const spec: SpaceSpec = {
  spaceId: "spc_8f2kq1",
  vcpus: 2,
  memoryMiB: 2048,
  diskGiB: 20,
  imageVersion: "base-2026.10.1",
  folders: [
    { hostPath: "/Users/sam/projects/site", mountName: "site", readOnly: false },
    { hostPath: "/Users/sam/Documents/notes", mountName: "notes", readOnly: true },
  ],
  network: { mode: "allow_list", hosts: ["example.org"], extraPorts: [] },
};

const layout: VmLayout = {
  spaceId: spec.spaceId,
  spec,
  dataDir: "/Users/sam/.turnpanel",
  baseImage: "/Users/sam/.turnpanel/images/base-2026.10.1.img",
  socketDir: "/Users/sam/.turnpanel/run/abc",
  consoleLog: "/Users/sam/.turnpanel/node/logs/spc_8f2kq1-console.log",
  internalPort: 40123,
  egressPort: 3128,
};

// The VM helper runs on macOS and Linux only (docs/specs/README.md, "Platforms"); its paths here are POSIX ones.
describe.skipIf(process.platform === "win32")("buildVmmConfig", () => {
  const config = buildVmmConfig({
    layout,
    home: "/Users/sam",
    netSocket: "/s/n.sock",
    guestSocket: "/s/g.sock",
  });

  it("attaches the base image read-only first and the data disk second", () => {
    expect(config.disks).toEqual([
      { id: "base", path: layout.baseImage, readOnly: true },
      { id: "data", path: "/Users/sam/.turnpanel/spaces/spc_8f2kq1/disks/data.img" },
    ]);
    expect(config.rootDisk).toMatchObject({ device: "/dev/vda", options: "ro" });
  });

  it("shares /space from the space folder and each granted folder with its read-only flag", () => {
    const folder = "/Users/sam/.turnpanel/spaces/spc_8f2kq1/folder";
    expect(config.shares).toEqual([
      { tag: "space", path: folder, kind: "space", expectedPath: folder },
      { tag: "site", path: "/Users/sam/projects/site", kind: "granted", readOnly: false },
      { tag: "notes", path: "/Users/sam/Documents/notes", kind: "granted", readOnly: true },
    ]);
  });

  it("uses a custom space folder when the spec names one", () => {
    const c = buildVmmConfig({
      layout: { ...layout, spec: { ...spec, folder: "/Users/sam/space-folder" } },
      home: "/Users/sam",
      netSocket: "/s/n.sock",
      guestSocket: "/s/g.sock",
    });
    expect(c.shares[0]).toMatchObject({
      path: "/Users/sam/space-folder",
      expectedPath: "/Users/sam/space-folder",
    });
  });

  it("maps the vsock port to the host socket and puts the VM behind gvproxy", () => {
    expect(config.vsock).toEqual({ port: 1024, socket: "/s/g.sock" });
    expect(config.network).toEqual({ mode: "gvproxy", socket: "/s/n.sock", mac: GUEST_NET.mac });
  });

  it("protects the data folder and the home folder", () => {
    expect(config.protected).toEqual({ dataDir: "/Users/sam/.turnpanel", home: "/Users/sam" });
  });

  it("never puts the boot token in the config", () => {
    expect(JSON.stringify(config)).not.toMatch(/token/i);
  });

  it("adds the GPU only with a window to give it", () => {
    expect(config.gpu).toBeUndefined();
    const c = buildVmmConfig({
      layout: { ...layout, gpuVramMiB: 32768 },
      home: "/Users/sam",
      netSocket: "/s/n.sock",
      guestSocket: "/s/g.sock",
    });
    expect(c.gpu).toEqual({ vramMiB: 32768 });
  });
});

describe("gpuWindowMiB", () => {
  it("gives what the guest's address space has left, up to the host's memory", () => {
    // 2 GiB rounds up to 3 GiB; with 8 GiB kept for the other device windows, 51 GiB of the 62 are left.
    expect(gpuWindowMiB(2048, 32768)).toBe(32768);
    expect(gpuWindowMiB(2048, 131072)).toBe(63488 - 3072 - 8192);
    expect(gpuWindowMiB(54 * 1024, 131072)).toBe(0);
  });
});

describe("guestEnvironment", () => {
  it("tells tp-guest its mode, ports, policy and shares", () => {
    const env = guestEnvironment(layout);
    expect(env).toMatchObject({
      TP_GUEST_MODE: "vm",
      TP_GUEST_IMAGE_VERSION: "base-2026.10.1",
      TP_GUEST_POLICY: "allowlist",
      TP_GUEST_INTERNAL_PORT: "40123",
      TP_GUEST_EGRESS_PORT: "3128",
      TP_GUEST_SHARES: "site=rw,notes=ro",
      TP_GUEST_HOST_ADDR: "192.168.127.254",
    });
    expect(env.TP_GUEST_TOKEN).toBeUndefined();
  });

  it("leaves the egress port out while there is no proxy", () => {
    const { egressPort: _omit, ...noProxy } = layout;
    expect(guestEnvironment(noProxy).TP_GUEST_EGRESS_PORT).toBeUndefined();
  });

  it("maps the other policies", () => {
    expect(
      guestEnvironment({ ...layout, spec: { ...spec, network: { mode: "offline" } } }).TP_GUEST_POLICY,
    ).toBe("offline");
    expect(
      guestEnvironment({ ...layout, spec: { ...spec, network: { mode: "open", extraPorts: [] } } })
        .TP_GUEST_POLICY,
    ).toBe("open");
  });
});

describe("folder and host names", () => {
  it("accepts plain folder names and refuses the rest", () => {
    expect(validateFolders(spec.folders)).toBeNull();
    expect(validateFolders([{ hostPath: "/a", mountName: "../etc", readOnly: false }])).toContain(
      "cannot be a folder name",
    );
    expect(validateFolders([{ hostPath: "/a", mountName: "space", readOnly: false }])).toContain(
      "cannot be a folder name",
    );
    expect(
      validateFolders([
        { hostPath: "/a", mountName: "docs", readOnly: false },
        { hostPath: "/b", mountName: "docs", readOnly: true },
      ]),
    ).toContain("used twice");
  });

  it("makes a DNS-safe host name", () => {
    expect(hostnameFor("spc_8f2kq1")).toBe("spc-8f2kq1");
    expect(hostnameFor("___")).toBe("space");
    expect(hostnameFor("a".repeat(80))).toHaveLength(32);
  });
});

describe("detectCapabilities", () => {
  const probes = (over: Partial<HostProbes>): HostProbes => ({
    platform: "darwin",
    arch: "arm64",
    hypervisorSupported: () => true,
    kvm: () => "ok",
    vmmPresent: () => true,
    gpu: () => true,
    cpus: 10,
    totalMemMiB: 32768,
    ...over,
  });

  it("allows VMs on Apple silicon with the hypervisor", () => {
    expect(detectCapabilities(probes({}))).toEqual({ vms: true, maxVcpus: 10, memoryMiB: 32768, gpu: true });
  });

  it("reports the GPU from the helper's libkrun, and none without VMs", () => {
    expect(detectCapabilities(probes({ gpu: () => false })).gpu).toBe(false);
    expect(detectCapabilities(probes({ arch: "x64" })).gpu).toBe(false);
  });

  it("refuses Intel Macs", () => {
    expect(detectCapabilities(probes({ arch: "x64" }))).toMatchObject({ vms: false, reason: "intel_mac" });
  });

  it("reports a Mac without the hypervisor", () => {
    expect(detectCapabilities(probes({ hypervisorSupported: () => false }))).toMatchObject({
      vms: false,
      reason: "no_kvm",
    });
  });

  it("tells missing KVM from a permission problem on Linux", () => {
    const linux = { platform: "linux" as const, arch: "x64" };
    expect(detectCapabilities(probes({ ...linux, kvm: () => "ok" })).vms).toBe(true);
    expect(detectCapabilities(probes({ ...linux, kvm: () => "missing" }))).toMatchObject({
      reason: "no_kvm",
    });
    expect(detectCapabilities(probes({ ...linux, kvm: () => "denied" }))).toMatchObject({
      reason: "kvm_permission",
    });
  });

  it("says when this computer is itself a VM without nested virtualization, on Linux and on a Mac", () => {
    const linux = { platform: "linux" as const, arch: "x64" };
    expect(
      detectCapabilities(probes({ ...linux, kvm: () => "missing", insideVm: () => true })),
    ).toMatchObject({
      vms: false,
      reason: "virtual_machine",
    });
    expect(
      detectCapabilities(probes({ hypervisorSupported: () => false, insideVm: () => true })),
    ).toMatchObject({ vms: false, reason: "virtual_machine" });
    // A VM that does pass virtualization through runs sandboxes like any machine.
    expect(detectCapabilities(probes({ ...linux, kvm: () => "ok", insideVm: () => true })).vms).toBe(true);
  });

  it("names the machine's own reason before a missing helper", () => {
    expect(
      detectCapabilities(probes({ platform: "win32", arch: "x64", vmmPresent: () => false })),
    ).toMatchObject({ reason: "windows" });
    expect(
      detectCapabilities(
        probes({ platform: "linux", arch: "x64", kvm: () => "missing", vmmPresent: () => false }),
      ),
    ).toMatchObject({ reason: "no_kvm" });
  });

  it("refuses Windows", () => {
    expect(detectCapabilities(probes({ platform: "win32", arch: "x64" }))).toMatchObject({
      vms: false,
      reason: "windows",
    });
  });

  it("says when the helper binary is missing", () => {
    expect(detectCapabilities(probes({ vmmPresent: () => false }))).toMatchObject({
      vms: false,
      reason: "vmm_missing",
    });
  });
});

describe.skipIf(process.platform === "win32")("buildSandboxConfig", () => {
  const sandbox = (capped?: boolean) =>
    buildSandboxConfig({
      layout: { ...layout, spec: { ...spec, ...(capped === undefined ? {} : { capped }) } },
      home: "/Users/sam",
      netSocket: "/s/n.sock",
      guestSocket: "/s/g.sock",
      localNetSocket: "/s/l.sock",
    });

  it("tells the helper to leave an uncapped container's CPU and memory without limits", () => {
    expect(sandbox(false)).toMatchObject({ vcpus: 2, memoryMiB: 2048, uncapped: true });
    expect(sandbox()).not.toHaveProperty("uncapped");
    expect(sandbox(true)).not.toHaveProperty("uncapped");
  });
});
