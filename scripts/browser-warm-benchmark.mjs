/** Loopback JPEG switch benchmark with real Chromium capture, WebSocket delivery and canvas decoding.
 * Build first: pnpm typecheck. Run: node scripts/browser-warm-benchmark.mjs [--baseline-ref <git ref>]
 * No accounts, outside services, VM image or persistent profile are used.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HostChromiumBackend } from "../apps/server/dist/browser/backend.js";
import { HostBrowserFiles } from "../apps/server/dist/browser/files.js";
import { BrowserService } from "../apps/server/dist/browser/service.js";
import { encodeLiveFrame } from "../packages/api/dist/browser-live.js";

const requireUI = createRequire(resolve("apps/ui/package.json"));
const requireServer = createRequire(resolve("apps/server/package.json"));
const { createServer } = await import(requireUI.resolve("vite"));
const { chromium } = requireUI("playwright");
const { WebSocketServer } = requireServer("ws");
const baselineAt = process.argv.indexOf("--baseline-ref");
const baseline = baselineAt >= 0 ? process.argv[baselineAt + 1] : null;
const original = baseline
  ? execFileSync("git", ["show", `${baseline}:apps/ui/src/browser/useBrowserLive.ts`], { encoding: "utf8" })
  : null;
const dir = mkdtempSync(join(tmpdir(), "browser-warm-"));
const chrome = process.env.CHROMIUM_PATH || "/usr/bin/chromium";
let browser;
let vite;
let service;
let wss;
let bytes = 0;
let frames = 0;
const app = `import React, {useState, useLayoutEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {StreamClient} from '/src/api/stream.ts';
import {StreamProvider} from '/src/api/hooks.tsx';
import {useBrowserLive} from '/src/browser/${baseline ? "benchmark-baseline" : "useBrowserLive"}.ts';
const stream = new StreamClient();
function View() {
 const live = useBrowserLive({spaceId:'spc_benchmark', meId:'usr_sam', codecs:null});
 useLayoutEffect(()=>{window.live=live;});
 return React.createElement('canvas', {ref:live.canvasRef, id:'picture', style:{width:'100%',maxWidth:390,opacity:live.connection==='reconnecting'?.6:1}});
}
function App() {
 const [shown,setShown]=useState(true);
 window.switchView=()=>setShown(s=>!s);
 return React.createElement(StreamProvider,{client:stream}, shown?React.createElement(View):React.createElement('p',null,'Another job'));
}
createRoot(document.getElementById('root')).render(React.createElement(App));`;
try {
  vite = await createServer({
    root: resolve("apps/ui"),
    configFile: false,
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "browser-warm-benchmark",
        resolveId(id) {
          if (id === "/warm-benchmark.js") return id;
          if (original && id === "/src/browser/benchmark-baseline.ts")
            return resolve("apps/ui/src/browser/benchmark-baseline.ts");
        },
        load(id) {
          if (id === "/warm-benchmark.js") return app;
          if (original && id.endsWith("/src/browser/benchmark-baseline.ts")) return original;
        },
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url === "/__benchmark") {
              res.setHeader("content-type", "text/html");
              res.end('<div id="root"></div><script type="module" src="/warm-benchmark.js"></script>');
            } else if (req.url === "/__remote") {
              res.setHeader("content-type", "text/html");
              res.end(
                '<title>Garden Shop</title><h1>Garden Shop</h1><canvas id="c" width="300" height="300"></canvas><script>let n=0;setInterval(()=>{const x=c.getContext("2d");x.fillStyle="hsl("+(n++%360)+" 70% 50%)";x.fillRect(0,0,300,300)},33)</script>',
              );
            } else next();
          });
        },
      },
    ],
  });
  await vite.listen();
  const address = vite.httpServer.address();
  const base = `http://127.0.0.1:${address.port}`;
  service = new BrowserService({
    spaceId: "spc_benchmark",
    backend: new HostChromiumBackend({
      executable: chrome,
      userDataDir: join(dir, "profile"),
      downloadRoot: join(dir, "downloads"),
      noSandbox: process.platform === "linux",
    }),
    files: new HostBrowserFiles([dir]),
    audit() {},
    timing: { settleMs: 100 },
  });
  await service.open(
    { owner: "job_benchmark", personId: "usr_sam" },
    { url: `${base}/__remote`, device: "mobile" },
  );
  wss = new WebSocketServer({ noServer: true });
  vite.httpServer.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/api/v1/stream")) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const subs = new Map();
      ws.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.op === "sub") {
          const viewer = {
            personId: "usr_sam",
            buffered: () => ws.bufferedAmount,
            sendEvent: (event) => ws.send(JSON.stringify({ op: "event", sub: message.id, event })),
            sendFrame: (frame) => {
              const data = encodeLiveFrame(message.id, frame);
              bytes += data.length;
              frames++;
              ws.send(data);
            },
          };
          subs.set(message.id, { viewer, close: service.addViewer(viewer, { canControl: true }) });
        } else if (message.op === "unsub") {
          subs.get(message.id)?.close();
          subs.delete(message.id);
        } else if (message.op === "input") {
          const sub = subs.get(message.sub);
          if (sub) void service.handleInput(sub.viewer, message.input);
        }
      });
      ws.on("close", () => {
        for (const sub of subs.values()) sub.close();
      });
    });
  });
  browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox"] });
  const results = [];
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/__benchmark`);
    await page.waitForFunction(() => window.live?.seen);
    const switchTimes = [];
    for (let i = 0; i < 12; i++) {
      await page.evaluate(() => window.switchView());
      await page.waitForTimeout(100);
      const timing = await page.evaluate(async () => {
        const start = performance.now();
        const old = window.live;
        window.switchView();
        let first;
        return await new Promise((resolve) => {
          const check = () => {
            const canvas = document.getElementById("picture");
            if (
              canvas &&
              window.live?.seen &&
              canvas.getContext("2d").getImageData(0, 0, 1, 1).data[3] > 0 &&
              first === undefined
            )
              first = performance.now() - start;
            if (first !== undefined && window.live !== old && window.live.connection === "open")
              resolve({ first, live: performance.now() - start });
            else requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        });
      });
      switchTimes.push(timing);
    }
    const session = await page.context().newCDPSession(page);
    await session.send("Performance.enable");
    await page.evaluate(() => window.switchView());
    await page.waitForFunction(() => !document.getElementById("picture"));
    // Exclude the frame already in flight when navigation started.
    await page.waitForTimeout(100);
    const clientBefore = await session.send("Performance.getMetrics");
    const cpu = process.cpuUsage();
    const beforeBytes = bytes;
    const beforeFrames = frames;
    const start = performance.now();
    await page.waitForTimeout(5000);
    const used = process.cpuUsage(cpu);
    const duration = performance.now() - start;
    const clientAfter = await session.send("Performance.getMetrics");
    const task = (metrics) => metrics.metrics.find((m) => m.name === "TaskDuration").value;
    const clientTaskPercent = (((task(clientAfter) - task(clientBefore)) * 1000) / duration) * 100;
    const sorted = (key) => switchTimes.map((t) => t[key]).sort((a, b) => a - b);
    const percentile = (key, p) => sorted(key)[Math.ceil(switchTimes.length * p) - 1];
    results.push({
      viewport,
      samples: 12,
      firstMs: { median: percentile("first", 0.5), p95: percentile("first", 0.95) },
      liveMs: { median: percentile("live", 0.5), p95: percentile("live", 0.95) },
      hidden: {
        durationMs: duration,
        videoBytes: bytes - beforeBytes,
        frames: frames - beforeFrames,
        nodeCpuPercent: ((used.user + used.system) / 1000 / duration) * 100,
        clientTaskPercent,
      },
    });
    assert.deepEqual(errors, []);
    if (!baseline) {
      assert.ok(percentile("live", 0.95) < 300);
      assert.equal(frames - beforeFrames, 0);
    }
    await page.close();
  }
  console.log(
    JSON.stringify(
      {
        mode: baseline ? `baseline ${baseline}` : "warm",
        topology:
          "loopback, real CDP JPEG, WebSocket and Chromium client; CPU is Node relay and client renderer task time",
        results,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  for (const client of wss?.clients ?? []) client.terminate();
  wss?.close();
  await service?.stop();
  await vite?.close();
  rmSync(dir, { recursive: true, force: true });
}
