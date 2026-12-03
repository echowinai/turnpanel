import { describe, expect, it } from "vitest";
import type { CdpClient } from "./cdp.js";
import { Tab } from "./tab.js";

/** A CDP connection that answers Page.getFrameTree and Page.navigate, and can send events before an answer. */
function fakeCdp(onNavigate: (tab: () => Tab) => Record<string, unknown>) {
  let tab: Tab | undefined;
  const cdp = {
    send: async (method: string) => {
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "frame-1", url: "about:blank" } } };
      if (method === "Page.navigate") return onNavigate(() => tab as Tab);
      return {};
    },
  } as unknown as CdpClient;
  tab = new Tab(
    "tab_1",
    "target-1",
    "session-1",
    "job_1",
    cdp,
    { settleMs: 5, toolTimeoutMs: 200 },
    () => "140",
  );
  return tab;
}

describe("a tab navigating", () => {
  it("counts as loading once Chrome has started a new document, before it says the frame started loading", async () => {
    const tab = fakeCdp(() => ({ frameId: "frame-1", loaderId: "loader-1" }));
    await tab.init();
    await tab.navigate("http://127.0.0.1:8080/");
    // On a cold browser Page.frameStartedLoading comes later; reading the page now would find it blank.
    expect(tab.loading).toBe(true);
    tab.handleEvent("Page.frameStoppedLoading", { frameId: "frame-1" });
    expect(tab.loading).toBe(false);
    expect(await tab.settle()).toBe("ok");
  });

  it("doesn't wait for a load that ended before Chrome answered", async () => {
    const tab = fakeCdp((current) => {
      current().handleEvent("Page.frameStartedLoading", { frameId: "frame-1" });
      current().handleEvent("Page.frameStoppedLoading", { frameId: "frame-1" });
      return { frameId: "frame-1", loaderId: "loader-1" };
    });
    await tab.init();
    await tab.navigate("http://127.0.0.1:8080/");
    expect(tab.loading).toBe(false);
  });

  it("isn't loading after a jump within the page, which starts no new document", async () => {
    const tab = fakeCdp(() => ({ frameId: "frame-1" }));
    await tab.init();
    await tab.navigate("http://127.0.0.1:8080/#reviews");
    expect(tab.loading).toBe(false);
  });
});
