import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@turnpanel/api";
import type { BrowserLiveEvent, LiveFrame } from "@turnpanel/api/browser-live";
import { BROWSER_TOOLS, type PageState } from "@turnpanel/api/tools/browser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { type BrowserBackend, HostChromiumBackend, type RawFrame } from "./backend.js";
import { HostBrowserFiles } from "./files.js";
import { jpegSize, type LiveViewer } from "./live.js";
import { BrowserManager } from "./manager.js";
import { findChrome } from "./testing.js";
import { registerBrowserTools } from "./tools.js";

// These tests drive a real Chromium over the same DevTools pipe the space VM relays. Without one
// installed they skip and say so.
const chrome = findChrome();
if (!chrome)
  console.warn("Skipping the real browser tests: no Chrome for Testing, Chromium or Chrome was found.");

const PAGE = `<!doctype html><title>Garden Shop</title><meta name=viewport content="width=device-width">
<h1>Garden Shop</h1>
<a href="/about">About us</a>
<button id=add onclick="document.getElementById('out').textContent='clicked add'">Add to cart</button>
<p id=out>nothing yet</p>
<label>Name <input id=name></label>
<label>Plant <select id=plant><option>Rose</option><option>Tulip</option></select></label>
<label>Delivery <input id=when type=date></label>
<label>Password <input id=pw type=password></label>
<a href="/receipt.txt" download>Get receipt</a>
<button id=alert onclick="alert('Add this to your basket?')">Ask</button>
<label>Upload <input id=file type=file></label>`;

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .person("usr_priya", "member")
  .space("spc_alpha")
  .space("spc_beta")
  .member("usr_sam", "spc_alpha", "member")
  .member("usr_sam", "spc_beta", "member")
  .member("usr_priya", "spc_alpha", "member");

const encoderRequests: { on: boolean; keyframe?: boolean }[] = [];

/** Stands in for the VM's display encoder: one H.264 keyframe per request for one. */
function withFakeEncoder(backend: HostChromiumBackend): BrowserBackend {
  const handlers = new Set<(f: RawFrame) => void>();
  const keyframe: RawFrame = {
    codec: "h264",
    keyframe: true,
    captureTime: 0,
    width: 390,
    height: 844,
    payload: Uint8Array.from([0, 0, 0, 1, 0x65, 1]),
  };
  return Object.assign(Object.create(backend) as BrowserBackend, {
    video: {
      request: async (req: { on: boolean; keyframe?: boolean }) => {
        encoderRequests.push(req);
        if (req.on && req.keyframe) for (const h of handlers) h(keyframe);
      },
      onFrame: (h: (f: RawFrame) => void) => {
        handlers.add(h);
        return () => handlers.delete(h);
      },
    },
  });
}

class FakeViewer implements LiveViewer {
  frames: LiveFrame[] = [];
  events: BrowserLiveEvent[] = [];
  constructor(readonly personId: string) {}
  sendEvent(e: BrowserLiveEvent) {
    this.events.push(e);
  }
  sendFrame(f: LiveFrame) {
    this.frames.push(f);
  }
  buffered() {
    return 0;
  }
  get lastState() {
    return [...this.events].reverse().find((e) => e.type === "state");
  }
}

describe.skipIf(!chrome)(
  "the agent browser, driven through the registry with a real Chromium",
  // A real Chromium on a loaded CI machine can take far longer than on a desk; every call has its own
  // timeout (timing.toolTimeoutMs below), so this is only the backstop for a hang.
  { timeout: 90_000 },
  () => {
    let dir: string;
    let site: http.Server;
    let base: string;
    let manager: BrowserManager;
    let registry: ToolRegistry;
    let audit: MemoryAudit;
    const notices: string[] = [];
    const jobA = jobToken("usr_sam", "spc_alpha", "job_a");
    const jobB = jobToken("usr_priya", "spc_alpha", "job_b");

    const call = async <T = unknown>(p: Principal, tool: string, input: unknown = {}) =>
      (await registry.call({ principal: p, tool, space: "spc_alpha", input })) as T;
    const refOf = (page: PageState, text: string): number => {
      const line = page.snapshot.split("\n").find((l) => l.includes(text));
      const m = line && /\[ref=(\d+)\]/.exec(line);
      if (!m) throw new Error(`no element "${text}" in:\n${page.snapshot}`);
      return Number(m[1]);
    };

    /** Each request the test site got, as its path and the browser's user agent. */
    const agents: string[] = [];

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "tpbr-"));
      site = http.createServer((req, res) => {
        agents.push(`${req.url} ${req.headers["user-agent"] ?? ""}`);
        if (req.url === "/receipt.txt") {
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-disposition": 'attachment; filename="receipt.txt"',
          });
          res.end("Receipt for 2 roses\n");
        } else if (req.url === "/pointers") {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(
            "<!doctype html><title>Pointers</title><style>body{margin:0;font:20px sans-serif}a,p,div{position:absolute;left:0;margin:0}</style>" +
              '<a href="/about" style="top:0;width:300px;height:40px;display:block">A link</a>' +
              '<p style="top:100px">Some words to read</p>' +
              '<div style="top:200px;width:300px;height:40px;cursor:grab"></div>',
          );
        } else if (req.url === "/long") {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(
            `<!doctype html><title>Plant care</title><meta name=viewport content="width=device-width">${"<p>Water the roses in the morning.</p>".repeat(200)}`,
          );
        } else if (req.url === "/about") {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<!doctype html><title>About</title><h1>About the shop</h1>");
        } else {
          res.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=abc123; Path=/" });
          res.end(PAGE);
        }
      });
      await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

      audit = new MemoryAudit();
      registry = new ToolRegistry(new Broker(facts), audit, BROWSER_TOOLS);
      const files = new HostBrowserFiles([dir]);
      manager = new BrowserManager({
        backendFor: (spaceId) => {
          const backend = new HostChromiumBackend({
            executable: chrome as string,
            userDataDir: join(dir, `profile-${spaceId}`),
            downloadRoot: join(dir, "downloads"),
            noSandbox: process.platform === "linux",
          });
          // spc_beta plays a VM space, whose main picture is H.264.
          return spaceId === "spc_beta" ? withFakeEncoder(backend) : backend;
        },
        filesFor: () => files,
        audit: (_space, action, who, details) =>
          audit.record({
            action,
            actor: { type: who.jobId ? "job" : "person", id: who.jobId ?? who.personId ?? "system" },
            outcome: "success",
            details,
          }),
        handoffNotice: (_s, jobId, reason) => notices.push(`${jobId}: ${reason}`),
        settings: () => ({ cdpEnabled: () => true, maxTabs: () => 4 }),
        timing: { settleMs: 120, toolTimeoutMs: 20_000, videoLingerMs: 50, watchdogMs: 200 },
      });
      registerBrowserTools(registry, { service: (id) => manager.service(id) });
    }, 90_000);

    afterAll(async () => {
      await manager?.stopAll();
      site?.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("opens a page and returns an outline with numbered elements", async () => {
      const page = await call<PageState>(jobA, "browser.open", { url: base });
      expect(page.title).toBe("Garden Shop");
      expect(page.snapshot).toContain('heading "Garden Shop"');
      expect(page.snapshot).toMatch(/button "Add to cart" \[ref=\d+\]/);
      expect(page.snapshot).toMatch(/link "About us" \[url=.*\/about\] \[ref=\d+\]/);
      expect(page.status).toBe("ok");
    });

    /** The watched-from-inside facts of a job's current tab: its viewport, touch support and user agent. */
    const pageView = async (p: Principal) => {
      const r = await call<{ result: { result: { value: string } } }>(p, "browser.cdp", {
        method: "Runtime.evaluate",
        params: {
          expression:
            "JSON.stringify([innerWidth, innerHeight, navigator.maxTouchPoints, navigator.userAgent])",
          returnByValue: true,
        },
      });
      const [width, height, touch, ua] = JSON.parse(r.result.result.value) as [
        number,
        number,
        number,
        string,
      ];
      return { width, height, touch, mobile: /Mobile|Android/.test(ua) };
    };

    it("opens a job's tab as a desktop Chrome at 1280 by 800, with no touch or mobile user agent", async () => {
      agents.length = 0;
      const page = await call<PageState>(jobB, "browser.open", { url: `${base}/about`, newTab: true });
      const tabs = await call<{ tabs: { tabId: string; device: string }[] }>(jobB, "browser.tabs");
      expect(tabs.tabs.find((t) => t.tabId === page.tabId)?.device).toBe("desktop");
      expect(await pageView(jobB)).toEqual({ width: 1280, height: 800, touch: 0, mobile: false });
      const asked = agents.filter((a) => a.startsWith("/about "));
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every((a) => /X11; Linux/.test(a) && !/Mobile/.test(a))).toBe(true);
      await call(jobB, "browser.closeTab", { tabId: page.tabId });
    });

    it("keeps a tab's view when browser.open leaves out the device, and switches only when asked", async () => {
      const page = await call<PageState>(jobB, "browser.open", { url: base, device: "mobile", newTab: true });
      expect(await pageView(jobB)).toMatchObject({ width: 390, height: 844, mobile: true });
      await call(jobB, "browser.open", { url: base });
      expect(await pageView(jobB)).toMatchObject({ width: 390, mobile: true });
      await call(jobB, "browser.open", { url: base, device: "desktop" });
      expect(await pageView(jobB)).toEqual({ width: 1280, height: 800, touch: 0, mobile: false });
      await call(jobB, "browser.open", { url: `${base}/about` });
      expect(await pageView(jobB)).toMatchObject({ width: 1280, mobile: false });
      await call(jobB, "browser.closeTab", { tabId: page.tabId });
    });

    it("gives a popup its opener's view even when nobody is watching", async () => {
      const opener = await call<PageState>(jobB, "browser.open", {
        url: base,
        device: "mobile",
        newTab: true,
      });
      type Tabs = { tabs: { tabId: string; device: string; url: string }[] };
      const popupTab = async () =>
        (await call<Tabs>(jobB, "browser.tabs")).tabs.find((t) => t.tabId !== opener.tabId);
      try {
        await call(jobB, "browser.cdp", {
          method: "Runtime.evaluate",
          params: { expression: `window.open('${base}/', '_blank', 'popup,width=500,height=500')` },
        });
        await expect.poll(async () => (await popupTab())?.device, { timeout: 5_000 }).toBe("mobile");
        await call(jobB, "browser.selectTab", { tabId: (await popupTab())?.tabId });
        await expect
          .poll(() => pageView(jobB), { timeout: 5_000 })
          .toMatchObject({ width: 390, mobile: true });
      } finally {
        const popup = await popupTab();
        if (popup) await call(jobB, "browser.closeTab", { tabId: popup.tabId });
        await call(jobB, "browser.closeTab", { tabId: opener.tabId });
      }
    });

    it("clicks, types, selects and sets a date, each time returning the page as it now looks", async () => {
      let page = await call<PageState>(jobA, "browser.snapshot");
      page = await call<PageState>(jobA, "browser.click", { ref: refOf(page, 'button "Add to cart"') });
      expect(page.snapshot).toContain("clicked add");
      page = await call<PageState>(jobA, "browser.type", {
        ref: refOf(page, 'textbox "Name"'),
        text: "Sam Rivera",
      });
      expect(page.snapshot).toContain('value="Sam Rivera"');
      page = await call<PageState>(jobA, "browser.type", {
        ref: refOf(page, 'textbox "Name"'),
        text: " Jr",
        append: true,
      });
      expect(page.snapshot).toContain('value="Sam Rivera Jr"');
      page = await call<PageState>(jobA, "browser.selectOption", {
        ref: refOf(page, 'combobox "Plant"'),
        values: ["Tulip"],
      });
      expect(page.snapshot).toContain('value="Tulip"');
      await expect(
        call(jobA, "browser.selectOption", { ref: refOf(page, 'combobox "Plant"'), values: ["Cactus"] }),
      ).rejects.toThrow(/Rose, Tulip/);
      page = await call<PageState>(jobA, "browser.setDate", {
        ref: refOf(page, 'Date "Delivery"'),
        value: "2026-03-14",
      });
      const typed = await call<{ result: { result: { value: string } } }>(jobA, "browser.cdp", {
        method: "Runtime.evaluate",
        params: { expression: "document.getElementById('when').value", returnByValue: true },
      });
      expect(typed.result.result.value).toBe("2026-03-14");
    });

    it("never types into a password field", async () => {
      const page = await call<PageState>(jobA, "browser.snapshot");
      await expect(
        call(jobA, "browser.type", { ref: refOf(page, 'textbox "Password"'), text: "hunter2" }),
      ).rejects.toMatchObject({
        code: "forbidden",
        message: expect.stringMatching(/handToPerson/),
      });
    });

    it("follows a link, goes back, and refuses numbers that are not on the page", async () => {
      let page = await call<PageState>(jobA, "browser.snapshot");
      page = await call<PageState>(jobA, "browser.click", { ref: refOf(page, 'link "About us"') });
      expect(page.title).toBe("About");
      page = await call<PageState>(jobA, "browser.back");
      expect(page.title).toBe("Garden Shop");
      await expect(call(jobA, "browser.click", { ref: 9999 })).rejects.toMatchObject({
        code: "invalid_input",
      });
    });

    it("keeps jobs to their own tabs while sharing the session's cookies", async () => {
      const b = await call<PageState>(jobB, "browser.open", { url: `${base}/about`, device: "desktop" });
      expect(b.title).toBe("About");
      const aTabs = await call<{ tabs: { tabId: string }[] }>(jobA, "browser.tabs");
      const bTabs = await call<{ tabs: { tabId: string; device: string }[] }>(jobB, "browser.tabs");
      expect(aTabs.tabs).toHaveLength(1);
      expect(bTabs.tabs).toHaveLength(1);
      expect(bTabs.tabs[0]?.device).toBe("desktop");
      await expect(call(jobB, "browser.selectTab", { tabId: aTabs.tabs[0]?.tabId })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(call(jobB, "browser.closeTab", { tabId: aTabs.tabs[0]?.tabId })).rejects.toMatchObject({
        code: "not_found",
      });
      // The cookie job A's page set is in the one profile.
      const sites = await manager.service("spc_alpha").sites();
      expect(sites.map((s) => s.domain)).toContain("127.0.0.1");
    });

    it("answers dialogs through browser.handleDialog", async () => {
      let page = await call<PageState>(jobA, "browser.snapshot");
      page = await call<PageState>(jobA, "browser.click", { ref: refOf(page, 'button "Ask"') });
      expect(page.notes.join(" ")).toMatch(/dialog is open/);
      const req = await call<{ dialog: { message: string } | null }>(jobA, "browser.requests");
      expect(req.dialog?.message).toBe("Add this to your basket?");
      await expect(call(jobA, "browser.snapshot").then((p) => (p as PageState).snapshot)).resolves.toMatch(
        /dialog/,
      );
      page = await call<PageState>(jobA, "browser.handleDialog", { action: "accept" });
      expect(page.snapshot).toContain("Garden Shop");
    });

    it("takes a screenshot of the page and of one element", async () => {
      const page = await call<PageState>(jobA, "browser.snapshot");
      const shot = await call<{ mime: string; width: number; height: number; dataBase64?: string }>(
        jobA,
        "browser.screenshot",
      );
      expect(shot.mime).toBe("image/png");
      // The job's tab is the desktop view, so the screenshot is what a person watching it sees.
      expect([shot.width, shot.height]).toEqual([1280, 800]);
      expect(
        Buffer.from(shot.dataBase64 ?? "", "base64")
          .subarray(1, 4)
          .toString(),
      ).toBe("PNG");
      const part = await call<{ width: number; height: number }>(jobA, "browser.screenshot", {
        ref: refOf(page, 'button "Add to cart"'),
      });
      expect(part.width).toBeLessThan(1280);
      const full = await call<{ height: number }>(jobA, "browser.screenshot", { fullPage: true });
      expect(full.height).toBeGreaterThan(100);
    });

    it("saves downloads into the job's folder and can copy a finished one elsewhere", async () => {
      let page = await call<PageState>(jobA, "browser.snapshot");
      page = await call<PageState>(jobA, "browser.click", { ref: refOf(page, 'link "Get receipt"') });
      let list: { downloads: { id: string; state: string; path?: string }[] } = { downloads: [] };
      for (let i = 0; i < 50 && list.downloads[0]?.state !== "completed"; i++) {
        await new Promise((r) => setTimeout(r, 100));
        list = await call(jobA, "browser.download", { action: "list" });
      }
      const dl = list.downloads[0];
      expect(dl?.state).toBe("completed");
      expect(dl?.path).toBe(join(dir, "downloads", "job_a", "receipt.txt"));
      expect(readFileSync(dl?.path as string, "utf8")).toBe("Receipt for 2 roses\n");
      mkdirSync(join(dir, "out"));
      await call(jobA, "browser.download", { action: "save", id: dl?.id, saveTo: join(dir, "out", "r.txt") });
      expect(readFileSync(join(dir, "out", "r.txt"), "utf8")).toContain("2 roses");
      await expect(
        call(jobA, "browser.download", { action: "save", id: dl?.id, saveTo: "/etc/passwd" }),
      ).rejects.toMatchObject({ code: "forbidden" });
      // Another job sees none of it.
      expect((await call<{ downloads: unknown[] }>(jobB, "browser.download")).downloads).toHaveLength(0);
    });

    it("uploads only files the job can read", async () => {
      writeFileSync(join(dir, "plan.txt"), "plan");
      let page = await call<PageState>(jobA, "browser.snapshot");
      await call(jobA, "browser.click", { ref: refOf(page, 'button "Upload"') });
      expect((await call<{ fileChooser: unknown }>(jobA, "browser.requests")).fileChooser).toEqual({
        multiple: false,
      });
      await expect(call(jobA, "browser.chooseFiles", { paths: ["/etc/hosts"] })).rejects.toMatchObject({
        code: "forbidden",
      });
      page = await call<PageState>(jobA, "browser.chooseFiles", { paths: [join(dir, "plan.txt")] });
      expect(page.snapshot).toContain("plan.txt");
    });

    it("refuses raw DevTools commands that read credentials or leave http(s)", async () => {
      const ok = await call<{ result: { result: { value: number } } }>(jobA, "browser.cdp", {
        method: "Runtime.evaluate",
        params: { expression: "1+1", returnByValue: true },
      });
      expect(ok.result.result.value).toBe(2);
      for (const [method, params] of [
        ["Network.getAllCookies", {}],
        ["Storage.getCookies", {}],
        ["Page.navigate", { url: "file:///etc/passwd" }],
        ["Runtime.evaluate", { expression: "document.cookie" }],
      ] as const) {
        await expect(call(jobA, "browser.cdp", { method, params })).rejects.toMatchObject({
          code: "forbidden",
        });
      }
    });

    it("limits tabs per space", async () => {
      await call(jobB, "browser.open", { url: base, newTab: true });
      await call(jobB, "browser.open", { url: base, newTab: true });
      await expect(call(jobB, "browser.open", { url: base, newTab: true })).rejects.toMatchObject({
        code: "quota_exceeded",
      });
      const tabs = await call<{ tabs: { tabId: string }[] }>(jobB, "browser.tabs");
      for (const t of tabs.tabs.slice(1)) await call(jobB, "browser.closeTab", { tabId: t.tabId });
    });

    it("opens only http and https", async () => {
      await expect(call(jobA, "browser.open", { url: "file:///etc/passwd" })).rejects.toMatchObject({
        code: "invalid_input",
      });
    });

    describe("the live view", () => {
      it("sends JPEG frames of the watched tab, only while someone watches", async () => {
        const viewer = new FakeViewer("usr_sam");
        const svc = manager.service("spc_alpha");
        const detach = svc.addViewer(viewer, { canControl: true });
        expect(viewer.lastState).toMatchObject({
          type: "state",
          status: "running",
          video: "jpeg",
          canControl: true,
        });
        await call(jobA, "browser.scroll", { direction: "down", pixels: 50 });
        await expect.poll(() => viewer.frames.length, { timeout: 10_000 }).toBeGreaterThan(0);
        const f = viewer.frames[0] as LiveFrame;
        expect(f.codec).toBe("jpeg");
        expect([f.payload[0], f.payload[1]]).toEqual([0xff, 0xd8]);
        detach();
      });

      it("hands the browser to a person: the job waits, tools answer person_in_control, giving back resumes the job", async () => {
        const svc = manager.service("spc_alpha");
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        const waiting = call<{ status: string; page: PageState }>(jobA, "browser.handToPerson", {
          reason: "Sign in to the shop",
        });
        await expect.poll(() => notices.length).toBe(1);
        expect(notices[0]).toContain("job_a: Sign in to the shop");
        await expect
          .poll(() => (viewer.lastState as { handoff: unknown }).handoff)
          .toMatchObject({ jobId: "job_a", reason: "Sign in to the shop" });

        // Only someone in control may use the page.
        expect(await svc.handleInput(viewer, { type: "mouse", action: "move", x: 5, y: 5 })).toMatchObject({
          code: "conflict",
        });
        expect(await svc.handleInput(viewer, { type: "take" })).toBeUndefined();
        expect((viewer.lastState as { controller: unknown }).controller).toEqual({ personId: "usr_sam" });
        await expect(call(jobB, "browser.snapshot")).rejects.toMatchObject({
          code: "conflict",
          details: { reason: "person_in_control" },
        });
        const other = new FakeViewer("usr_priya");
        const detachOther = svc.addViewer(other, { canControl: true });
        expect(await svc.handleInput(other, { type: "take" })).toMatchObject({ code: "conflict" });
        detachOther();

        // The person types into the page through the live view.
        const page = await call<PageState>(jobA, "browser.snapshot").catch(() => undefined);
        expect(page).toBeUndefined();
        expect(
          await svc.handleInput(viewer, { type: "key", action: "down", key: "x", code: "KeyX" }),
        ).toBeUndefined();

        expect(await svc.handleInput(viewer, { type: "give_back" })).toBeUndefined();
        const result = await waiting;
        expect(result.status).toBe("resumed");
        expect(result.page.title).toBe("Garden Shop");
        expect(audit.actions()).toEqual(
          expect.arrayContaining([
            "browser.handoff_requested",
            "browser.control_taken",
            "browser.control_returned",
            "browser.handoff_resolved",
          ]),
        );
        // The agent has the browser again.
        await expect(call(jobB, "browser.snapshot")).resolves.toBeDefined();
        detach();
      });

      it("tells the job when the site refuses sign-in", async () => {
        const svc = manager.service("spc_alpha");
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        const waiting = call<{ status: string; note: string }>(jobA, "browser.handToPerson", {
          reason: "Sign in",
        });
        await expect.poll(() => (viewer.lastState as { handoff: unknown }).handoff).not.toBeNull();
        await svc.handleInput(viewer, { type: "take" });
        await svc.handleInput(viewer, { type: "signin_unavailable" });
        const r = await waiting;
        expect(r.status).toBe("signin_unavailable");
        expect(r.note).toMatch(/Don't work around it/);
        detach();
      });

      it("lets a watcher without the right to act see the browser but not take control", async () => {
        const svc = manager.service("spc_alpha");
        const viewer = new FakeViewer("usr_priya");
        const detach = svc.addViewer(viewer, { canControl: false });
        expect(await svc.handleInput(viewer, { type: "take" })).toMatchObject({ code: "forbidden" });
        detach();
      });

      it("gives control back by itself when the person who has it leaves", async () => {
        const svc = manager.service("spc_alpha");
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        await svc.handleInput(viewer, { type: "take" });
        detach();
        await expect(call(jobA, "browser.snapshot")).resolves.toBeDefined();
      });

      it("shows a page that isn't changing to a new viewer at once", async () => {
        const svc = manager.service("spc_alpha");
        await call(jobA, "browser.open", { url: `${base}/` });
        await new Promise((r) => setTimeout(r, 300));
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        await expect.poll(() => viewer.frames.length, { timeout: 5_000 }).toBeGreaterThan(0);
        expect(viewer.frames[0]?.codec).toBe("jpeg");
        detach();
      });

      it("shows a page that isn't changing at once to a viewer who comes straight back (a reload of the page)", async () => {
        const svc = manager.service("spc_alpha");
        await call(jobA, "browser.open", { url: `${base}/` });
        await new Promise((r) => setTimeout(r, 300));
        for (let i = 0; i < 3; i++) {
          const first = new FakeViewer("usr_sam");
          const detachFirst = svc.addViewer(first, { canControl: true });
          await expect.poll(() => first.frames.length, { timeout: 5_000 }).toBeGreaterThan(0);
          detachFirst();
          // Back before the picture stops (the linger is 50 ms here): nothing on the page repaints meanwhile.
          const back = new FakeViewer("usr_sam");
          const detachBack = svc.addViewer(back, { canControl: true });
          await expect.poll(() => back.frames.length, { timeout: 1_000 }).toBeGreaterThan(0);
          expect(back.frames[0]?.codec).toBe("jpeg");
          detachBack();
          await new Promise((r) => setTimeout(r, 200));
        }
      });

      it("switches between mobile and desktop with every picture after the switch at the new size, desktop fitting the panel", async () => {
        const svc = manager.service("spc_alpha");
        await call(jobA, "browser.open", { url: `${base}/long` });
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        try {
          await svc.handleInput(viewer, { type: "take" });
          // The person's panel, reported while the tab is still mobile.
          await svc.handleInput(viewer, { type: "device", device: "mobile" });
          await svc.handleInput(viewer, { type: "resize", width: 1100, height: 640 });
          const settle = async () => {
            // Scrolling makes the page paint, so frames keep coming.
            for (let i = 0; i < 5; i++) {
              await new Promise((r) => setTimeout(r, 150));
              await svc.handleInput(viewer, { type: "wheel", x: 50, y: 50, dx: 0, dy: i % 2 ? -40 : 40 });
            }
            await new Promise((r) => setTimeout(r, 300));
          };
          const expectSize = async (width: number, height: number) => {
            await expect.poll(() => viewer.frames.length, { timeout: 5_000 }).toBeGreaterThan(0);
            const frames = viewer.frames;
            // Every picture sent since the change is the new size, none painted before it, and each one's image is
            // the size its frame says (not the old shape stretched to it).
            expect(frames.map((f) => `${f.width}x${f.height}`)).toEqual(
              frames.map(() => `${width}x${height}`),
            );
            expect(frames.map((f) => jpegSize(f.payload))).toEqual(frames.map(() => ({ width, height })));
          };
          for (const [device, width, height] of [
            ["desktop", 1100, 640],
            ["mobile", 390, 844],
            ["desktop", 1100, 640],
          ] as const) {
            viewer.frames = [];
            expect(await svc.handleInput(viewer, { type: "device", device })).toBeUndefined();
            await settle();
            await expectSize(width, height);
          }
          // Resizes in quick succession: each new size shows at once, and at full size (not scaled to an older one).
          for (const [width, height] of [
            [1200, 700],
            [1030, 600],
            [1150, 660],
          ] as const) {
            viewer.frames = [];
            await svc.handleInput(viewer, { type: "resize", width, height });
            await settle();
            await expect
              .poll(() => viewer.frames.some((f) => f.width === width && f.height === height), {
                timeout: 5_000,
                message: `Waiting for a ${width}×${height} picture after resize`,
              })
              .toBe(true);
            // After the first picture at the new size, every later picture must match it.
            const first = viewer.frames.findIndex((f) => f.width === width && f.height === height);
            viewer.frames = viewer.frames.slice(first);
            await settle();
            await expectSize(width, height);
          }
          // A narrow panel (a side pane, a phone) never makes the desktop view phone-sized: it stops at 1024 by 600
          // and the panel shows it scaled down.
          viewer.frames = [];
          await svc.handleInput(viewer, { type: "resize", width: 420, height: 380 });
          await expect
            .poll(() => viewer.frames.some((f) => f.width === 1024 && f.height === 600), { timeout: 5_000 })
            .toBe(true);
          viewer.frames = viewer.frames.slice(
            viewer.frames.findIndex((f) => f.width === 1024 && f.height === 600),
          );
          await settle();
          await expectSize(1024, 600);
          await svc.handleInput(viewer, { type: "device", device: "mobile" });
          await svc.handleInput(viewer, { type: "give_back" });
        } finally {
          detach();
        }
      }, 45_000);

      it("sends JPEG beside the H.264 stream to a viewer that can't decode H.264", async () => {
        const svc = manager.service("spc_beta");
        await registry.call({
          principal: jobToken("usr_sam", "spc_beta", "job_c"),
          tool: "browser.open",
          space: "spc_beta",
          input: { url: base },
        });
        const decodes = new FakeViewer("usr_sam");
        const plain = new FakeViewer("usr_sam");
        const detachDecodes = svc.addViewer(decodes, { canControl: true });
        const detachPlain = svc.addViewer(plain, { canControl: true });
        expect(plain.lastState).toMatchObject({ video: "h264" });
        await svc.handleInput(plain, { type: "video", codec: "jpeg" });
        expect(plain.lastState).toMatchObject({ video: "jpeg" });
        expect(decodes.lastState).toMatchObject({ video: "h264" });
        plain.frames = [];
        await expect.poll(() => plain.frames.length, { timeout: 5_000 }).toBeGreaterThan(0);
        expect(plain.frames.every((f) => f.codec === "jpeg")).toBe(true);
        expect(decodes.frames.length).toBeGreaterThan(0);
        expect(decodes.frames.every((f) => f.codec === "h264")).toBe(true);
        detachPlain();
        detachDecodes();
      });

      it("pauses JPEG viewers without losing state, releases control, and resumes on the same viewer", async () => {
        const svc = manager.service("spc_warm");
        await svc.open(
          { owner: "job_warm", personId: "usr_sam" },
          { url: base, device: "mobile", newTab: false },
        );
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        try {
          await expect.poll(() => viewer.frames.length).toBeGreaterThan(0);
          await svc.handleInput(viewer, { type: "take" });
          expect(await svc.handleInput(viewer, { type: "pause", paused: true })).toBeUndefined();
          await expect.poll(() => viewer.lastState).toMatchObject({ viewers: 0, controller: null });
          viewer.frames = [];
          await svc.open(
            { owner: "job_warm", personId: "usr_sam" },
            { url: `${base}/about`, device: "mobile", newTab: false },
          );
          expect(viewer.frames).toHaveLength(0);
          expect(viewer.lastState?.tabs.some((tab) => tab.url.endsWith("/about"))).toBe(true);
          await svc.handleInput(viewer, { type: "pause", paused: false });
          await expect.poll(() => viewer.frames.length).toBeGreaterThan(0);
          await expect.poll(() => viewer.lastState).toMatchObject({ viewers: 1 });
          await svc.handleInput(viewer, { type: "pause", paused: false });
          await expect.poll(() => viewer.lastState).toMatchObject({ viewers: 1 });
        } finally {
          detach();
        }
      });

      it("pauses an H.264 viewer independently of another active viewer and preserves its JPEG choice", async () => {
        const svc = manager.service("spc_beta");
        await registry.call({
          principal: jobToken("usr_sam", "spc_beta", "job_c"),
          tool: "browser.open",
          space: "spc_beta",
          input: { url: base },
        });
        const first = new FakeViewer("usr_sam");
        const second = new FakeViewer("usr_priya");
        const detachFirst = svc.addViewer(first, { canControl: true });
        const detachSecond = svc.addViewer(second, { canControl: true });
        try {
          await svc.handleInput(first, { type: "pause", paused: true });
          expect(encoderRequests.at(-1)?.on).toBe(true);
          first.frames = [];
          second.frames = [];
          await svc.handleInput(second, { type: "keyframe" });
          expect(first.frames).toHaveLength(0);
          expect(second.frames.length).toBeGreaterThan(0);
          await svc.handleInput(second, { type: "pause", paused: true });
          expect(encoderRequests.at(-1)?.on).toBe(false);
          await svc.handleInput(first, { type: "video", codec: "jpeg" });
          expect(first.frames).toHaveLength(0);
          await svc.handleInput(first, { type: "pause", paused: false });
          await expect.poll(() => first.frames.length).toBeGreaterThan(0);
          expect(first.frames.every((frame) => frame.codec === "jpeg")).toBe(true);
        } finally {
          detachFirst();
          detachSecond();
        }
      });

      it("counts viewers and says which job is acting while a tool call runs", async () => {
        const svc = manager.service("spc_alpha");
        const sam = new FakeViewer("usr_sam");
        const detachSam = svc.addViewer(sam, { canControl: true });
        const priya = new FakeViewer("usr_priya");
        const detachPriya = svc.addViewer(priya, { canControl: true });
        await expect.poll(() => (sam.lastState as { viewers?: number }).viewers).toBe(2);
        await call(jobA, "browser.open", { url: `${base}/` });
        expect(sam.events.some((e) => e.type === "state" && e.acting?.includes("job_a"))).toBe(true);
        await expect.poll(() => (sam.lastState as { acting?: string[] }).acting).toEqual([]);
        detachPriya();
        await expect.poll(() => (sam.lastState as { viewers?: number }).viewers).toBe(1);
        detachSam();
      });

      it("lets the person in control go to an address, back, forward and reload, and switch the device", async () => {
        const svc = manager.service("spc_alpha");
        await call(jobA, "browser.open", { url: `${base}/`, device: "mobile" });
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        // Not in control: refused.
        expect(await svc.handleInput(viewer, { type: "navigate", url: `${base}/about` })).toMatchObject({
          code: "conflict",
        });
        await svc.handleInput(viewer, { type: "take" });
        expect(await svc.handleInput(viewer, { type: "navigate", url: "file:///etc/hosts" })).toMatchObject({
          code: "invalid_input",
        });
        expect(await svc.handleInput(viewer, { type: "navigate", url: `${base}/about` })).toBeUndefined();
        const watched = () => {
          const s = viewer.lastState as {
            tabs: { tabId: string; url: string; device: string }[];
            watching: string;
          };
          return s.tabs.find((t) => t.tabId === s.watching);
        };
        await expect.poll(() => watched()?.url).toBe(`${base}/about`);
        expect(await svc.handleInput(viewer, { type: "history", action: "back" })).toBeUndefined();
        await expect.poll(() => watched()?.url).toBe(`${base}/`);
        expect(await svc.handleInput(viewer, { type: "history", action: "forward" })).toBeUndefined();
        await expect.poll(() => watched()?.url).toBe(`${base}/about`);
        expect(await svc.handleInput(viewer, { type: "history", action: "forward" })).toMatchObject({
          code: "conflict",
        });
        expect(await svc.handleInput(viewer, { type: "history", action: "reload" })).toBeUndefined();
        expect(await svc.handleInput(viewer, { type: "history", action: "stop" })).toBeUndefined();
        // A job's tab asked for the mobile view; switching loads the page again as a desktop browser, so the site can send
        // its desktop layout.
        agents.length = 0;
        expect(await svc.handleInput(viewer, { type: "device", device: "desktop" })).toBeUndefined();
        await expect.poll(() => watched()?.device).toBe("desktop");
        // (The reload just before may still land after the clear, in the mobile view; the switch's own load follows.)
        await expect
          .poll(() =>
            agents.some((a) => a.startsWith("/about ") && /X11; Linux/.test(a) && !/Mobile/.test(a)),
          )
          .toBe(true);
        await svc.handleInput(viewer, { type: "give_back" });
        detach();
      });

      it("watches a popup and returns to its opener when it closes", async () => {
        const svc = manager.service("spc_alpha");
        const opened = await call<PageState>(jobA, "browser.open", { url: base, device: "desktop" });
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        try {
          await call(jobA, "browser.cdp", {
            method: "Runtime.evaluate",
            params: { expression: `window.open('${base}/about', '_blank', 'popup,width=500,height=500')` },
          });
          await expect.poll(() => viewer.lastState?.watching).not.toBe(opened.tabId);
          const popup = viewer.lastState?.tabs.find((t) => t.tabId === viewer.lastState?.watching);
          expect(popup).toMatchObject({
            owner: viewer.lastState?.tabs.find((t) => t.tabId === opened.tabId)?.owner,
            device: "desktop",
          });
          await svc.handleInput(viewer, { type: "take" });
          await svc.handleInput(viewer, { type: "close_tab", tabId: popup?.tabId });
          await expect.poll(() => viewer.lastState?.watching).toBe(opened.tabId);
        } finally {
          await svc.handleInput(viewer, { type: "give_back" });
          detach();
        }
      });

      it("inserts punctuation between existing text without deleting either side", async () => {
        const svc = manager.service("spc_alpha");
        await call(jobA, "browser.open", { url: base, device: "desktop" });
        await call(jobA, "browser.cdp", {
          method: "Runtime.evaluate",
          params: {
            expression:
              "(()=>{const field=document.querySelector('#name');field.value='leftright';field.focus();field.setSelectionRange(4,4)})()",
          },
        });
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        const punctuation = ".,-/;[]\\'`=!@#$%^&*():?<>{}|\"~+_";
        try {
          await svc.handleInput(viewer, { type: "take" });
          for (const key of punctuation) {
            await svc.handleInput(viewer, { type: "key", action: "down", key, text: key });
            await svc.handleInput(viewer, { type: "key", action: "up", key });
          }
          await svc.handleInput(viewer, { type: "give_back" });
          const result = await call(jobA, "browser.cdp", {
            method: "Runtime.evaluate",
            params: {
              expression: "document.querySelector('#name').value",
            },
          });
          expect(result).toMatchObject({ result: { result: { value: `left${punctuation}right` } } });
        } finally {
          await svc.handleInput(viewer, { type: "give_back" });
          detach();
        }
      });

      for (const modifiers of [2, 4]) {
        for (const key of ["ArrowLeft", "ArrowRight"]) {
          it(`moves by a word with ${modifiers === 2 ? "Control" : "Meta"}+${key}, with Shift extending selection`, async () => {
            const svc = manager.service("spc_alpha");
            await call(jobA, "browser.open", { url: base, device: "desktop" });
            const viewer = new FakeViewer("usr_sam");
            const detach = svc.addViewer(viewer, { canControl: true });
            try {
              for (const shift of [0, 8]) {
                const at = key === "ArrowLeft" ? 16 : 0;
                await call(jobA, "browser.cdp", {
                  method: "Runtime.evaluate",
                  params: {
                    expression: `(()=>{const field=document.querySelector('#name');field.value='alpha beta gamma';field.focus();field.setSelectionRange(${at},${at})})()`,
                  },
                });
                await svc.handleInput(viewer, { type: "take" });
                await svc.handleInput(viewer, {
                  type: "key",
                  action: "down",
                  key,
                  code: key,
                  modifiers: modifiers | shift,
                });
                await svc.handleInput(viewer, {
                  type: "key",
                  action: "up",
                  key,
                  code: key,
                  modifiers: modifiers | shift,
                });
                await svc.handleInput(viewer, { type: "give_back" });
                const selection = await call<{ result: { result: { value: [number, number] } } }>(
                  jobA,
                  "browser.cdp",
                  {
                    method: "Runtime.evaluate",
                    params: {
                      expression:
                        "[document.querySelector('#name').selectionStart,document.querySelector('#name').selectionEnd]",
                      returnByValue: true,
                    },
                  },
                );
                const [start, end] = selection.result.result.value;
                if (key === "ArrowLeft") expect([start, end]).toEqual([11, shift ? 16 : 11]);
                else {
                  // Chromium's platform editing behavior puts the forward boundary before or after the space.
                  expect([5, 6]).toContain(end);
                  expect(start).toBe(shift ? 0 : end);
                }
              }
            } finally {
              await svc.handleInput(viewer, { type: "give_back" });
              detach();
            }
          });
        }
      }

      it("tells the person in control which pointer the page shows under their mouse", async () => {
        const svc = manager.service("spc_alpha");
        await call(jobA, "browser.open", { url: `${base}/pointers`, device: "desktop" });
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        await svc.handleInput(viewer, { type: "take" });
        const pointerAt = async (x: number, y: number) => {
          viewer.events = [];
          await svc.handleInput(viewer, {
            type: "mouse",
            action: "move",
            x,
            y,
            button: "none",
            clickCount: 0,
            modifiers: 0,
          });
          await expect.poll(() => viewer.events.some((e) => e.type === "cursor")).toBe(true);
          return (viewer.events.findLast((e) => e.type === "cursor") as { cursor: string }).cursor;
        };
        expect(await pointerAt(20, 20)).toBe("pointer");
        expect(await pointerAt(20, 115)).toBe("text");
        expect(await pointerAt(20, 215)).toBe("grab");
        expect(await pointerAt(600, 400)).toBe("default");
        await svc.handleInput(viewer, { type: "give_back" });
        detach();
      });

      it("lets the person in control open and close tabs: owned by them, watched at once, within the limit", async () => {
        const svc = manager.service("spc_alpha");
        await call(jobA, "browser.open", { url: `${base}/`, device: "mobile" });
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        type Snapshot = {
          tabs: { tabId: string; url: string; owner: string; device: string }[];
          watching: string | null;
        };
        const view = () => viewer.lastState as unknown as Snapshot;
        // Not in control: refused, nothing opens.
        const before = view().tabs.length;
        expect(await svc.handleInput(viewer, { type: "new_tab" })).toMatchObject({ code: "conflict" });
        expect(view().tabs).toHaveLength(before);
        await svc.handleInput(viewer, { type: "take" });
        // The job's tab (which asked for mobile) stays in mobile when the person takes over.
        expect(view().tabs.find((t) => t.owner === "job_a")?.device).toBe("mobile");
        // Only http and https, and nothing opens for a refused address.
        expect(await svc.handleInput(viewer, { type: "new_tab", url: "file:///etc/hosts" })).toMatchObject({
          code: "invalid_input",
        });
        expect(view().tabs).toHaveLength(before);
        // A tab with an address, owned by the person, watched, and in the desktop view: the site is asked for by a
        // desktop browser.
        agents.length = 0;
        expect(await svc.handleInput(viewer, { type: "new_tab", url: `${base}/about` })).toBeUndefined();
        const opened = view().tabs.find((t) => t.owner === "person:usr_sam");
        expect(opened).toBeDefined();
        expect(opened?.device).toBe("desktop");
        expect(view().watching).toBe(opened?.tabId);
        await expect
          .poll(() => view().tabs.find((t) => t.tabId === opened?.tabId)?.url)
          .toBe(`${base}/about`);
        const asked = agents.filter((a) => a.startsWith("/about "));
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.every((a) => /X11; Linux/.test(a) && !/Mobile/.test(a))).toBe(true);
        // The job's tab is still in mobile.
        expect(view().tabs.find((t) => t.owner === "job_a")?.device).toBe("mobile");
        // Blank tabs until the limit (4 tabs in this space).
        let refused: unknown;
        for (let i = 0; i < 5 && !refused; i++) refused = await svc.handleInput(viewer, { type: "new_tab" });
        expect(refused).toMatchObject({ code: "quota_exceeded" });
        expect(view().tabs).toHaveLength(4);
        // The job's own tab can be closed by the person; the job finds it gone, then opens a new one.
        const jobTab = view().tabs.find((t) => t.owner === "job_a");
        expect(jobTab).toBeDefined();
        expect(
          await svc.handleInput(viewer, { type: "close_tab", tabId: jobTab?.tabId ?? "" }),
        ).toBeUndefined();
        expect(view().tabs.find((t) => t.tabId === jobTab?.tabId)).toBeUndefined();
        expect(await svc.handleInput(viewer, { type: "close_tab", tabId: "t_missing" })).toMatchObject({
          code: "not_found",
        });
        await svc.handleInput(viewer, { type: "give_back" });
        await expect(call(jobA, "browser.snapshot")).rejects.toMatchObject({ code: "not_found" });
        await call(jobA, "browser.open", { url: `${base}/` });
        // Close the person's tabs; the view moves to a tab that is left.
        await svc.handleInput(viewer, { type: "take" });
        for (const t of view().tabs.filter((x) => x.owner === "person:usr_sam"))
          expect(await svc.handleInput(viewer, { type: "close_tab", tabId: t.tabId })).toBeUndefined();
        expect(view().tabs.some((t) => t.owner === "person:usr_sam")).toBe(false);
        expect(view().tabs.map((t) => t.tabId)).toContain(view().watching);
        await svc.handleInput(viewer, { type: "give_back" });
        detach();
      });

      it("closes a job's tabs when it is done, never a tab opened by hand or one a person controls (ticket #228)", async () => {
        const svc = manager.service("spc_alpha");
        // Nothing to close, and no browser started, in a space whose browser never ran.
        expect(await manager.closeJobTabs("spc_gamma", "job_a", "job-archived")).toEqual([]);
        expect(manager.jobTabs("spc_gamma", "job_a")).toEqual([]);
        for (const t of svc.tabsOf({ owner: "job_a" })) await svc.closeTab({ owner: "job_a" }, t.tabId);
        await call(jobA, "browser.open", { url: `${base}/`, newTab: true });
        await call(jobA, "browser.open", { url: `${base}/about`, newTab: true });
        await call(jobB, "browser.open", { url: `${base}/about` });
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        await svc.handleInput(viewer, { type: "take" });
        expect(await svc.handleInput(viewer, { type: "new_tab", url: `${base}/about` })).toBeUndefined();
        await svc.handleInput(viewer, { type: "give_back" });
        const byHand = svc.tabsOf({ owner: "person:usr_sam" });
        expect(byHand).toHaveLength(1);

        const mine = manager.jobTabs("spc_alpha", "job_a");
        expect(mine).toHaveLength(2);
        expect(mine.every((t) => !t.personHas)).toBe(true);
        // A person in control of the browser, watching one of the job's tabs: that one stays.
        const [first, second] = mine;
        await svc.selectTab({ owner: "job_a" }, first?.tabId as string);
        await svc.handleInput(viewer, { type: "take" });
        await expect
          .poll(() => manager.jobTabs("spc_alpha", "job_a").find((t) => t.personHas)?.tabId)
          .toBe(first?.tabId);
        audit.events.length = 0;
        expect(await manager.closeJobTabs("spc_alpha", "job_a", "person")).toEqual([second?.tabId]);
        await svc.handleInput(viewer, { type: "give_back" });
        expect(await manager.closeJobTabs("spc_alpha", "job_a", "job-archived")).toEqual([first?.tabId]);
        expect(manager.jobTabs("spc_alpha", "job_a")).toEqual([]);
        expect(audit.events.filter((e) => e.action === "browser.tab_closed").map((e) => e.details)).toEqual([
          { tabId: second?.tabId, reason: "person" },
          { tabId: first?.tabId, reason: "job-archived" },
        ]);
        // Another job's tab and the tab opened by hand are untouched.
        expect(svc.tabsOf({ owner: "job_b" })).toHaveLength(1);
        expect(svc.tabsOf({ owner: "person:usr_sam" }).map((t) => t.tabId)).toEqual(
          byHand.map((t) => t.tabId),
        );
        for (const t of byHand) await svc.handleInput(viewer, { type: "close_tab", tabId: t.tabId });
        detach();
      });

      it("starts a stopped browser when the person opens a tab", async () => {
        const svc = manager.service("spc_alpha");
        await svc.stop("requested");
        const viewer = new FakeViewer("usr_sam");
        const detach = svc.addViewer(viewer, { canControl: true });
        await svc.handleInput(viewer, { type: "take" });
        expect(await svc.handleInput(viewer, { type: "new_tab", url: `${base}/about` })).toBeUndefined();
        expect(svc.running).toBe(true);
        await expect
          .poll(() => (viewer.lastState as unknown as { tabs: { url: string }[] }).tabs.map((t) => t.url))
          .toContain(`${base}/about`);
        await svc.handleInput(viewer, { type: "give_back" });
        detach();
      });
    });

    it("clears one site, then everything, and records it", async () => {
      await call(session("usr_sam"), "browser.clearData", { scope: "site", origin: base });
      expect((await manager.service("spc_alpha").sites()).map((s) => s.domain)).not.toContain("127.0.0.1");
      await call(session("usr_sam"), "browser.clearData", { scope: "cache" });
      await call(session("usr_sam"), "browser.clearData", { scope: "all" });
      expect(audit.actions().filter((a) => a === "browser.data_cleared")).toHaveLength(3);
      await expect(call(session("usr_sam"), "browser.clearData", { scope: "site" })).rejects.toBeDefined();
    });

    it("stops by itself after the idle time and starts again on the next call", async () => {
      const svc = manager.service("spc_alpha");
      await svc.stop("requested");
      expect(svc.running).toBe(false);
      const page = await call<PageState>(jobA, "browser.open", { url: base });
      expect(page.title).toBe("Garden Shop");
      expect(svc.running).toBe(true);
      expect(audit.actions().filter((a) => a === "browser.started").length).toBeGreaterThanOrEqual(2);
    });
  },
);
