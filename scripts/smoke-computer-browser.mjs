#!/usr/bin/env node
/**
 * Smoke test of Computer's browser (browser.md section 1) on the machine it runs on: gets the browser the way the
 * server does (with --managed, only TurnPanel's pinned Chrome for Testing, downloaded and checked against its
 * SHA-256), starts it with a space's own profile, then opens a page, reads it, types, clicks and receives the
 * live view's pictures. CI runs it on each platform after the build.
 * Build first: pnpm build. Run: node scripts/smoke-computer-browser.mjs [--managed]
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostChromium } from "../apps/server/dist/browser/host-chromium.js";
import { BrowserService } from "../apps/server/dist/browser/service.js";
import { hostSpaceBackend } from "../apps/server/dist/compose/browser.js";
import { ENDPOINTS, findChromium } from "../packages/config/dist/index.js";

const managed = process.argv.includes("--managed");
const dir = mkdtempSync(join(tmpdir(), "tp-computer-smoke-"));
const log = (m) => console.log(`[smoke] ${m}`);
const site = http.createServer((_req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(
    `<title>Seed list</title><label>Plant <input></label>
    <button onclick="document.title = 'Saved ' + document.querySelector('input').value">Save</button>`,
  );
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${site.address().port}/`;

const chromium = new HostChromium({
  configured: () => undefined,
  download: () => ({ url: ENDPOINTS.chromeForTesting.url }),
  dir: join(dir, "browsers"),
  find: () => (managed ? undefined : findChromium(process.platform)),
  log,
});
let progress = "";
const backend = hostSpaceBackend({ hostChromium: chromium, dir: join(dir, "space"), log });
const service = new BrowserService({
  spaceId: "spc_smoke",
  backend,
  files: { canRead: async () => true, canWrite: async () => true, copy: async () => {} },
  audit: () => undefined,
});
let frames = 0;
const remove = service.addViewer(
  {
    personId: "usr_smoke",
    sendEvent: (e) => {
      if (e.type === "state" && e.status === "starting" && e.reason && e.reason !== progress) {
        progress = e.reason;
        if (/: \d*0%$|Unpacking/.test(progress)) log(progress);
      }
    },
    sendFrame: () => {
      frames++;
    },
    buffered: () => 0,
  },
  { canControl: true },
);
const actor = { owner: "job_smoke" };
const refOf = (snapshot, label) =>
  Number(/\[ref=(\d+)\]/.exec(snapshot.split("\n").find((l) => l.includes(label)) ?? "")?.[1]);
const until = async (check, what, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
try {
  const started = Date.now();
  await service.warm();
  await until(() => service.running, "the browser to start", 600_000);
  log(`started in ${Date.now() - started} ms with ${managed ? chromium.managedPath() : "the browser found"}`);
  let page = await service.open(actor, { url, device: "desktop", newTab: true });
  assert.equal(page.title, "Seed list");
  page = await service.snapshot(actor);
  await service.act(actor, (tab) =>
    tab.type(refOf(page.snapshot, "textbox"), "Basil", { append: false, submit: false }),
  );
  page = await service.snapshot(actor);
  await service.act(actor, (tab) => tab.click(refOf(page.snapshot, 'button "Save"'), false));
  await until(async () => (await service.snapshot(actor)).title === "Saved Basil", "the click");
  await until(() => frames > 0, "a picture for the live view");
  log(`opened, read, typed, clicked and streamed ${frames} picture(s)`);
} finally {
  remove();
  await service.stop("shutdown");
  site.close();
  rmSync(dir, { recursive: true, force: true });
}
