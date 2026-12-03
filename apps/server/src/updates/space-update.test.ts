import { describe, expect, it } from "vitest";
import type { SpaceRuntime } from "../runtime/types.js";
import type { SpaceRecord } from "../spaces/space-store.js";
import { applySpaceImage } from "./space-update.js";

function setup() {
  const recorded = { imageVersion: "base-2030.1.2" } as SpaceRecord;
  let guestImage = "base-2030.1.1";
  const calls: string[] = [];
  const d: Parameters<typeof applySpaceImage>[0] = {
    store: { require: () => recorded },
    manager: {
      // A crash left the record updated but the old guest alive: the manager's same-version path is a no-op.
      updateImage: async () => ({
        imageVersion: recorded.imageVersion as string,
        previous: recorded.imageVersion,
        rolledBack: false,
      }),
      bringUp: async () => {
        calls.push("start");
      },
      restart: async () => {
        calls.push("restart");
        guestImage = recorded.imageVersion as string;
      },
    },
    runtime: {
      status: () => "running",
      agent: () =>
        ({ hello: async () => ({ imageVersion: guestImage }) }) as ReturnType<SpaceRuntime["agent"]>,
    },
  };
  return { d, calls, guest: () => guestImage };
}

describe("confirmation of the actual space image", () => {
  it("restarts a surviving old guest when a crash left the new version recorded before boot", async () => {
    const s = setup();
    await applySpaceImage(s.d, "spc_database", "base-2030.1.2");
    expect(s.calls).toEqual(["restart"]);
    expect(s.guest()).toBe("base-2030.1.2");
  });

  it("refuses success when restarting still leaves the guest on the wrong image", async () => {
    const s = setup();
    s.d.manager.restart = async () => {};
    await expect(applySpaceImage(s.d, "spc_database", "base-2030.1.2")).rejects.toThrow(
      "guest reports image base-2030.1.1",
    );
  });
});
