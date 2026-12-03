import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserLiveState } from "@turnpanel/api/browser-live";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { HostChromiumBackend } from "./backend.js";
import type { LiveViewer } from "./live.js";
import { BrowserService } from "./service.js";
import { findChrome } from "./testing.js";

const chrome = findChrome();
it.skipIf(!chrome)(
  "keeps a warm browser, denies prompts, answers page dialogs, survives a crash and opens/switches 100 times",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-resilience-"));
    const react = await build({
      stdin: {
        contents: `import React, {useState} from 'react'; import {createRoot} from 'react-dom/client';
        function Form() { const [date,setDate]=useState('2030-01-01'); return <><label>Controlled date<input type="date" value={date} onChange={e=>setDate(e.target.value)} /></label><output>{date}</output></>; }
        createRoot(document.getElementById('root')).render(<Form/>);`,
        resolveDir: import.meta.dirname,
        loader: "jsx",
      },
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
    });
    const site = http.createServer((req, res) => {
      if (req.url === "/controlled") {
        res.setHeader("content-type", "text/html");
        res.end(
          `<title>Controlled garden</title><div id="root"></div><script>${react.outputFiles[0]?.text}</script>`,
        );
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end(
        "<title>Test garden</title><button onclick=\"confirm('Keep the plant?')\">Ask</button><label>Plant<select><option>Rose</option><option>Tulip</option></select></label><label>Date<input type=date></label>",
      );
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    const backend = new HostChromiumBackend({
      executable: chrome as string,
      userDataDir: dir,
      downloadRoot: join(dir, "downloads"),
      noSandbox: process.platform === "linux",
    });
    const audit: string[] = [];
    const service = new BrowserService({
      spaceId: "spc_garden",
      backend,
      files: { canRead: async () => true, canWrite: async () => true, copy: async () => {} },
      audit: (action) => {
        audit.push(action);
      },
      settings: { cdpEnabled: () => true, maxTabs: () => 4 },
      timing: {
        idleMs: 50,
        watchdogMs: 20,
        restartMs: 20,
        settleMs: 250,
      },
    });
    const actor = { owner: "job_garden", personId: "usr_sam" };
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
    try {
      const before = performance.now();
      await service.warm();
      const cold = performance.now() - before;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(service.running).toBe(true);
      const prefs = JSON.parse(readFileSync(join(dir, "Default", "Preferences"), "utf8"));
      expect(prefs.credentials_enable_service).toBe(false);
      expect(prefs.profile.password_manager_enabled).toBe(false);
      expect(prefs.profile.default_content_setting_values.notifications).toBe(2);
      const durations: number[] = [];
      await service.open({ ...actor, owner: "job_other" }, { url, device: "desktop", newTab: true });
      for (let index = 0; index < 100; index++) {
        frames = 0;
        const start = performance.now();
        const opening = index % 2 ? actor : { ...actor, owner: "job_other" };
        const page = await service.open(opening, {
          url,
          device: index % 2 ? "mobile" : "desktop",
          newTab: false,
        });
        expect(page.title).toBe("Test garden");
        durations.push(performance.now() - start);
        await expect.poll(() => frames, { timeout: 5000 }).toBeGreaterThan(0);
      }
      await expect.poll(() => frames).toBeGreaterThan(0);
      const elementRef = (snapshot: string, label: string) => {
        const line = snapshot.split("\n").find((line) => line.includes(label));
        return Number(/\[ref=(\d+)\]/.exec(line ?? "")?.[1]);
      };
      let pickerPage = await service.snapshot(actor);
      const plant = elementRef(pickerPage.snapshot, "combobox");
      pickerPage = await service.act(actor, (tab) => tab.click(plant, false));
      expect(pickerPage.snapshot).toContain("- dialog ");
      const tulip = elementRef(pickerPage.snapshot, 'button "Tulip"');
      pickerPage = await service.act(actor, (tab) => tab.click(tulip, false));
      expect(pickerPage.snapshot).not.toContain("- dialog ");
      const date = elementRef(pickerPage.snapshot, "Date");
      pickerPage = await service.act(actor, (tab) => tab.click(date, false));
      expect(pickerPage.snapshot).toContain("Set value");
      const close = elementRef(pickerPage.snapshot, 'button "Close"');
      await service.act(actor, (tab) => tab.click(close, false));
      await service.open(actor, { url: `${url}/controlled`, device: "desktop", newTab: false });
      let controlled = await service.snapshot(actor);
      const field = elementRef(controlled.snapshot, "Controlled date");
      controlled = await service.act(actor, (tab) => tab.click(field, false));
      const value = elementRef(controlled.snapshot, 'textbox "Value"');
      controlled = await service.act(actor, (tab) =>
        tab.type(value, "2030-04-05", { append: false, submit: false }),
      );
      const save = elementRef(controlled.snapshot, 'button "Set value"');
      controlled = await service.act(actor, (tab) => tab.click(save, false));
      expect(controlled.snapshot).toContain("2030-04-05");
      expect(controlled.snapshot).not.toContain("2030-01-01");
      await service.open(actor, { url, device: "desktop", newTab: false });
      const page = await service.snapshot(actor);
      const ref = Number(/\[ref=(\d+)\].*Ask|Ask.*\[ref=(\d+)\]/.exec(page.snapshot)?.slice(1).find(Boolean));
      expect(ref).toBeGreaterThan(0);
      await service.act(actor, (tab) => tab.click(ref, false));
      await expect.poll(() => state?.dialog?.message).toBe("Keep the plant?");
      await service.handleInput(viewer, { type: "take" });
      await service.handleInput(viewer, { type: "dialog", accept: false });
      await expect.poll(() => state?.dialog).toBeNull();
      await service.handleInput(viewer, { type: "give_back" });
      // Kill the process from below the lifecycle owner, as a real process crash would.
      await backend.stop();
      await expect.poll(() => audit.filter((a) => a === "browser.started").length).toBe(2);
      expect((await service.open(actor, { url, device: "desktop", newTab: false })).title).toBe(
        "Test garden",
      );
      const start = backend.start.bind(backend);
      let failNextStart = true;
      backend.start = () => {
        if (failNextStart) {
          failNextStart = false;
          return Promise.reject(new Error("Injected transient start failure"));
        }
        return start();
      };
      await service.handleInput(viewer, { type: "take" });
      const refused = await service.handleInput(viewer, { type: "restart" });
      expect(refused?.code).toBe("unavailable");
      await expect.poll(() => audit.filter((action) => action === "browser.started").length).toBe(3);
      expect((await service.open(actor, { url, device: "desktop", newTab: false })).title).toBe(
        "Test garden",
      );
      durations.sort((a, b) => a - b);
      const measurements = {
        coldStartMs: Math.round(cold),
        cycles: 100,
        failures: 0,
        warmP50Ms: Math.round(durations[50] ?? 0),
        warmP95Ms: Math.round(durations[95] ?? 0),
      };
      console.log(measurements);
    } finally {
      remove();
      await service.stop("shutdown");
      await new Promise<void>((resolve) => site.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
