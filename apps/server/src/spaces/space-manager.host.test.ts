import { describe, expect, it } from "vitest";
import { Hub } from "../stream/hub.js";
import { SpaceManager } from "./space-manager.js";

// space-runtime.md section 8, "Closing the host": with `host_access` off nothing starts in Computer or a local space,
// whichever part of the server asks (a job, an automation, an integration, a harness install).
function manager(hostAccess: boolean | undefined) {
  const kinds: Record<string, "super" | "local"> = { spc_computer: "super", spc_lab: "local" };
  const hostLauncher = { name: "host" } as never;
  const m = new SpaceManager({
    dataDir: "/tmp/turnpanel-test",
    store: {
      require: (id: string) => ({ id, kind: kinds[id], homeNodeId: "node_alpha" }),
      get: () => undefined,
    } as never,
    contexts: () => ({}) as never,
    hub: new Hub(),
    audit: {} as never,
    localNodeId: "node_alpha",
    runtime: undefined,
    imageVersion: () => null,
    hostLauncher,
    guestLauncher: () => ({}) as never,
    ...(hostAccess === undefined ? {} : { hostAccess: () => hostAccess }),
  });
  return { m, hostLauncher };
}

describe("the host launcher", () => {
  it("runs Computer's and a local space's processes on the host while the host is open", () => {
    for (const open of [undefined, true]) {
      const { m, hostLauncher } = manager(open);
      expect(m.launcher("spc_computer")).toBe(hostLauncher);
      expect(m.launcher("spc_lab")).toBe(hostLauncher);
    }
  });

  it("starts nothing there where the deployment closes the host", () => {
    const { m } = manager(false);
    for (const space of ["spc_computer", "spc_lab"])
      expect(() => m.launcher(space)).toThrow(expect.objectContaining({ code: "forbidden" }));
  });
});
