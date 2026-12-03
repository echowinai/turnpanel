import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserLiveState } from "@turnpanel/api/browser-live";
import { expect, it } from "vitest";
import { hostSpaceBackend } from "../compose/browser.js";
import { HostChromium } from "./host-chromium.js";
import type { LiveViewer } from "./live.js";
import { BrowserService } from "./service.js";
import { findChrome } from "./testing.js";

/** A space on the host (Computer) put together the way the server does it (compose/browser.ts). */
function computerSpace(dir: string, chromium: HostChromium) {
  const backend = hostSpaceBackend({ hostChromium: chromium, dir, log: () => undefined });
  const service = new BrowserService({
    spaceId: "spc_computer",
    backend,
    files: { canRead: async () => true, canWrite: async () => true, copy: async () => {} },
    audit: () => undefined,
    settings: { cdpEnabled: () => true, maxTabs: () => 8 },
  });
  let state: BrowserLiveState | undefined;
  let frames = 0;
  const viewer: LiveViewer = {
    personId: "usr_sam",
    sendEvent: (event) => {
      if (event.type === "state") state = event;
    },
    sendFrame: () => {
      frames++;
    },
    buffered: () => 0,
  };
  const remove = service.addViewer(viewer, { canControl: true });
  return { service, viewer, remove, state: () => state, frames: () => frames };
}

it("tells the person how to get a browser when Computer has none, instead of spinning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tp-computer-none-"));
  const space = computerSpace(
    dir,
    new HostChromium({
      configured: () => undefined,
      download: () => ({ off: "switched_off" }),
      dir: join(dir, "browsers"),
      find: () => undefined,
    }),
  );
  try {
    await space.service.warm();
    expect(space.state()?.status).toBe("unavailable");
    expect(space.state()?.reason).toMatch(/no Chromium was found on this computer|no browser download/);
    await expect(
      space.service.open(
        { owner: "job_garden" },
        { url: "https://garden.example.org/", device: "desktop", newTab: true },
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
  } finally {
    space.remove();
    await space.service.stop("shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

const chrome = findChrome();
it.skipIf(!chrome)(
  "runs Computer's browser with its own profile: agents open, read, type and click, a person watches and takes over",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-computer-"));
    const site = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(
        `<title>Seed list</title><label>Plant <input id="plant" style="width:600px;height:60px"></label>
        <button onclick="document.title = 'Saved ' + document.getElementById('plant').value">Save</button>`,
      );
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
    const space = computerSpace(
      dir,
      new HostChromium({
        configured: () => chrome as string,
        download: () => ({ off: "switched_off" }),
        dir: join(dir, "browsers"),
        find: () => undefined,
      }),
    );
    const actor = { owner: "job_garden", personId: "usr_sam" };
    const refOf = (snapshot: string, label: string) =>
      Number(/\[ref=(\d+)\]/.exec(snapshot.split("\n").find((l) => l.includes(label)) ?? "")?.[1]);
    try {
      await space.service.warm();
      // Where the computer can't give Chromium its sandbox, the first start fails and the next goes without it.
      await expect.poll(() => space.service.running, { timeout: 30_000 }).toBe(true);
      // The space's own profile and launch log, in the space's folder.
      expect(existsSync(join(dir, "browser", "Default", "Preferences"))).toBe(true);
      expect(readFileSync(join(dir, "browser.log"), "utf8")).toContain(
        `--user-data-dir=${join(dir, "browser")}`,
      );

      let page = await space.service.open(actor, { url, device: "desktop", newTab: true });
      expect(page.title).toBe("Seed list");
      page = await space.service.snapshot(actor);
      const plant = refOf(page.snapshot, "textbox");
      page = await space.service.act(actor, (tab) =>
        tab.type(plant, "Basil", { append: false, submit: false }),
      );
      page = await space.service.act(actor, (tab) => tab.click(refOf(page.snapshot, 'button "Save"'), false));
      await expect.poll(async () => (await space.service.snapshot(actor)).title).toBe("Saved Basil");
      // The view streams the page.
      await expect.poll(space.frames, { timeout: 10_000 }).toBeGreaterThan(0);

      // A person takes over, clicks into the field and types.
      expect(await space.service.handleInput(space.viewer, { type: "take" })).toBeUndefined();
      for (const action of ["down", "up"] as const)
        await space.service.handleInput(space.viewer, {
          type: "mouse",
          action,
          x: 120,
          y: 30,
          button: "left",
          clickCount: 1,
        });
      for (const action of ["down", "up"] as const)
        await space.service.handleInput(space.viewer, {
          type: "key",
          action,
          key: "x",
          code: "KeyX",
          ...(action === "down" ? { text: "x" } : {}),
        });
      expect(await space.service.handleInput(space.viewer, { type: "give_back" })).toBeUndefined();
      await expect
        .poll(async () => (await space.service.snapshot(actor)).snapshot, { timeout: 10_000 })
        .toMatch(/Basilx|textbox "Plant"[^\n]*x/);
    } finally {
      space.remove();
      await space.service.stop("shutdown");
      await new Promise<void>((resolve) => site.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
  90_000,
);
