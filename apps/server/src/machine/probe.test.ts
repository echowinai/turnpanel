import { describe, expect, it } from "vitest";
import { containerView, vmView } from "./probe.js";

const caps = (reason: NonNullable<Parameters<typeof vmView>[0]>["reason"]) => ({
  vms: false,
  reason,
  maxVcpus: 8,
  memoryMiB: 16384,
  gpu: false,
});

describe("why sandboxes aren't available", () => {
  it("says this computer is itself a virtual machine, and how to fix it", () => {
    const v = vmView(caps("virtual_machine"));
    expect(v.available).toBe(false);
    expect(v.reason).toMatch(/itself a virtual machine/);
    expect(v.howToFix).toMatch(/nested virtualisation/);
  });

  it("names the machine's reason in plain words, not a missing helper", () => {
    expect(vmView(caps("windows")).reason).toBe("Sandboxes don't run on Windows yet.");
    expect(vmView(caps("intel_mac")).reason).toMatch(/Intel Mac/);
    expect(vmView(caps("no_kvm")).howToFix).not.toMatch(/or use containers/);
    expect(vmView(caps("no_kvm")).reason).toMatch(/virtualisation is turned off or missing/);
  });

  it("blames the helpers only when the computer could run sandboxes", () => {
    expect(vmView(caps("vmm_missing")).reason).toMatch(/could run sandboxes, but .*aren't installed/);
  });
});

describe("whether containers are available", () => {
  const linuxServer = {
    platform: "linux" as const,
  };

  it("says yes, and whether they get limits, when the helper can run them", () => {
    expect(
      containerView({ ...caps("virtual_machine"), containers: true, containerLimits: false }, linuxServer),
    ).toEqual({
      available: true,
      reason: null,
      howToFix: null,
      limits: false,
    });
  });
});
