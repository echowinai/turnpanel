#!/usr/bin/env node
/** Verify the Chromium distribution and DevTools pipe used by the app renderer. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostChromiumBackend } from "../apps/server/dist/browser/backend.js";
import { CdpClient } from "../apps/server/dist/browser/cdp.js";
import { HostChromium } from "../apps/server/dist/browser/host-chromium.js";
import { ENDPOINTS, findChromium } from "../packages/config/dist/index.js";

const managed = process.argv.includes("--managed");
const dir = mkdtempSync(join(tmpdir(), "tp-renderer-smoke-"));
const log = (m) => console.log(`[smoke] ${m}`);
const chromium = new HostChromium({
  configured: () => undefined,
  download: () => ({ url: ENDPOINTS.chromeForTesting.url }),
  dir: join(dir, "browsers"),
  find: () => (managed ? undefined : findChromium(process.platform)),
  log,
});

const backend = new HostChromiumBackend({
  executable: () => chromium.executable(),
  userDataDir: join(dir, "profile"),
  downloadRoot: join(dir, "downloads"),
  log,
});
try {
  const cdp = new CdpClient((await backend.start()).transport);
  const version = await cdp.send("Browser.getVersion");
  assert.ok(version.product);
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const { result } = await cdp.send(
    "Runtime.evaluate",
    {
      expression:
        'document.body.innerHTML = "<h1>App preview</h1>"; document.querySelector("h1").offsetHeight',
    },
    sessionId,
  );
  assert.ok(result.value > 0, "Expected a rendered heading");
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
  assert.equal(Buffer.from(data, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  log(`App preview rendered in ${version.product}`);
} finally {
  await backend.stop();
  rmSync(dir, { recursive: true, force: true });
}
