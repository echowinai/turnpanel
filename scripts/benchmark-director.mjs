/**
 * Run after pnpm typecheck with node scripts/benchmark-director.mjs [--chromium path].
 * A production build, local fictional tool traffic and a fresh Chromium context.
 * TaskDuration measures renderer main-thread time. Force GC before each heap reading.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../apps/ui/package.json", import.meta.url));
const { build, preview } = await import(require.resolve("vite"));
const { chromium } = require("playwright");
const root = fileURLToPath(new URL("../apps/ui", import.meta.url));
const outDir = await mkdtemp(join(tmpdir(), "director-benchmark-"));
const arg = process.argv.indexOf("--chromium");
const executablePath = arg < 0 ? process.env.CHROMIUM_PATH : process.argv[arg + 1];
let browser;
let server;
try {
  await build({
    root,
    logLevel: "error",
    build: { outDir, rolldownOptions: { input: join(root, "fixtures/director.html") } },
  });
  server = await preview({
    root,
    configFile: false,
    build: { outDir },
    preview: { host: "127.0.0.1", port: 0 },
  });
  browser = await chromium.launch({ executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/fixtures/director.html?benchmark`);
  await page.getByPlaceholder("Message Director…").waitFor();
  await page.waitForTimeout(1000);
  await page.evaluate(() => {
    window.benchmark.scrolls = 0;
    document.addEventListener("scroll", () => window.benchmark.scrolls++, true);
  });
  async function measure() {
    await cdp.send("HeapProfiler.collectGarbage");
    const { metrics } = await cdp.send("Performance.getMetrics");
    const values = Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
    return {
      taskMs: Math.round(values.TaskDuration * 1000),
      scriptMs: Math.round(values.ScriptDuration * 1000),
      heapBytes: values.JSHeapUsedSize,
      nodes: values.Nodes,
      ...(await page.evaluate(() => ({ ...window.benchmark.counts(), scrolls: window.benchmark.scrolls }))),
    };
  }

  const before = await measure();
  await page.evaluate(async () => {
    const { job, change } = window.benchmark;
    job("turn.started", { by: { type: "person", id: "usr_avery" }, messageId: "live" });
    for (let i = 0; i < 100; i++) {
      const callId = `call_${i}`;
      job("tool.started", {
        callId,
        name: "mcp__turnpanel__jobs_get",
        title: "Review",
        category: "turnpanel",
        input: { jobId: "job_orchard" },
      });
      job("tool.output", { callId, text: JSON.stringify({ id: callId, notes: "x".repeat(49152) }) });
      job("tool.ended", { callId, status: "ok" });
      if (i % 5 === 0) for (let n = 0; n < 5; n++) change();
      await new Promise((resolve) => setTimeout(resolve, 55));
    }
  });
  await page.waitForFunction(() => document.querySelectorAll("[data-tool-label]").length === 100);
  await page.evaluate(() => window.benchmark.job("turn.ended", { outcome: "done" }));
  await page.waitForTimeout(500);
  const settled = await measure();
  await page.evaluate(() => window.benchmark.unmount());
  const unmounted = await measure();
  console.table({ before, settled, unmounted });
  console.log({
    taskMs: settled.taskMs - before.taskMs,
    scriptMs: settled.scriptMs - before.scriptMs,
    retainedBytes: settled.heapBytes - before.heapBytes,
    refreshReads: settled.toolReads - before.toolReads,
  });
  assert.deepEqual(errors, []);
  assert.equal(unmounted.subscriptions, 0);
} finally {
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
