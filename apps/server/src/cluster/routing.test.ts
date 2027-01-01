import { expect, it, vi } from "vitest";
import { directorOf, jobToken, session } from "../testing/fakes.js";
import type { NodeLinks } from "./links.js";
import type { NodePresence } from "./presence.js";
import { ToolRouter } from "./routing.js";

function pair() {
  const request = vi.fn(async () => ({}));
  const local = vi.fn(async () => ({}));
  const isUp = vi.fn(() => true);
  const router = new ToolRouter({
    selfId: "mac",
    containerNode: "linux",
    home: () => ({ nodeId: "mac", nodeName: "Studio" }),
    links: { handle: vi.fn(), request, isUp } as unknown as NodeLinks,
    presence: { isOffline: () => false, since: () => undefined } as unknown as NodePresence,
    local,
  });
  return { router, request, local, isUp };
}

it("sends new regular spaces and capacity requests to the paired node, keeping the caller and host tools local where appropriate", async () => {
  const { router, request, local } = pair();
  for (const principal of [session("usr_sam"), directorOf("usr_sam", "spc_d")]) {
    await router.call({ principal, tool: "spaces.create", input: { name: "Studio" } });
    expect(request).toHaveBeenLastCalledWith(
      "linux",
      "tool.call",
      expect.objectContaining({ principal, input: { name: "Studio", runtime: "container" } }),
      expect.any(Number),
    );
    await router.call({ principal, tool: "spaces.create", input: { name: "Studio", nodeId: "mac" } });
    expect(local).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: { name: "Studio", nodeId: "mac", runtime: "container" },
      }),
    );
    expect(router.target({ principal, tool: "spaces.capacity", input: {} })).toBe("linux");
    await router.call({ principal, tool: "spaces.create", input: { name: "Computer", runtime: "host" } });
    expect(local).toHaveBeenCalledWith(expect.objectContaining({ principal }));
    await expect(
      router.call({ principal, tool: "spaces.create", input: { name: "Old", runtime: "vm" } }),
    ).rejects.toMatchObject({ code: "conflict" });
  }
  expect(
    router.target({
      principal: jobToken("usr_sam", "spc_d"),
      tool: "spaces.create",
      input: { name: "Studio" },
    }),
  ).toBe("mac");
});

it("does not fall back to local execution if the paired node drops", async () => {
  const { router, isUp, local } = pair();
  isUp.mockReturnValue(false);
  await expect(
    router.call({ principal: session("usr_sam"), tool: "spaces.create", input: { name: "Notes" } }),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(local).not.toHaveBeenCalled();
});
