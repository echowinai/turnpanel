import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BrowserLiveEvent, BrowserSession, LiveFrame } from "@turnpanel/api/browser-live";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { LibkrunRuntime } from "../runtime/libkrun-runtime.js";
import { GuestBrowserBackend, HostChromiumBackend } from "./backend.js";
import { CdpClient } from "./cdp.js";
import type { LiveViewer } from "./live.js";
import { BrowserService } from "./service.js";
import { findChrome } from "./testing.js";

// Boots a real space VM with the agent browser in the base image and drives a page in it. It needs
// libkrun, turnpanel-vmm, gvproxy and a base image built with the browser (images/base/build.sh);
// without them it skips and says which one is missing.

const repo = resolve(import.meta.dirname, "../../../..");
const vmm = join(repo, "apps/vmm/dist/turnpanel-vmm");
const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
const imageDir = join(repo, "images/base/out");

function findGvproxy(): string | null {
  for (const p of [
    "/opt/homebrew/bin/gvproxy",
    "/usr/local/bin/gvproxy",
    "/usr/bin/gvproxy",
    "/usr/libexec/podman/gvproxy",
  ]) {
    if (existsSync(p)) return p;
  }
  return null;
}

/** The newest image whose manifest says it has the browser. */
function findImage(): { version: string; path: string } | null {
  if (!existsSync(imageDir)) return null;
  const manifests = readdirSync(imageDir)
    .filter((f) => f.endsWith(`-${arch}.json`))
    .sort()
    .reverse();
  for (const m of manifests) {
    try {
      const j = JSON.parse(readFileSync(join(imageDir, m), "utf8")) as {
        version: string;
        file: string;
        components?: Record<string, string>;
      };
      if (j.components?.chromium && j.components.x264enc === "yes" && existsSync(join(imageDir, j.file)))
        return { version: j.version, path: join(imageDir, j.file) };
    } catch {
      // Not a manifest we understand.
    }
  }
  return null;
}

function missing(): string | null {
  if (process.platform === "darwin" && process.arch !== "arm64")
    return "this is an Intel Mac, which cannot run space VMs";
  if (process.platform === "win32") return "Windows cannot run space VMs yet";
  if (process.platform === "linux" && !existsSync("/dev/kvm")) return "/dev/kvm is not available";
  if (!existsSync(vmm)) return "turnpanel-vmm is not built (run apps/vmm/build.sh)";
  if (!findGvproxy()) return "gvproxy is not installed";
  if (!findImage()) return "no base image with the browser is built (run images/base/build.sh)";
  if (process.platform === "darwin") {
    try {
      if (execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_support"], { encoding: "utf8" }).trim() !== "1")
        return "the hypervisor is not available (kern.hv_support is 0)";
    } catch {
      return "the hypervisor could not be checked";
    }
  }
  try {
    execFileSync(vmm, ["--probe"], { stdio: "pipe", timeout: 15_000 });
  } catch {
    return "libkrun could not be loaded by turnpanel-vmm";
  }
  return null;
}

const why = missing();
if (why) console.warn(`Skipping the in-VM browser test: ${why}.`);

const PAGE = `<!doctype html><title>Garden Shop</title><meta name=viewport content="width=device-width">
<body style="font:20px sans-serif;background:#cde"><h1>Garden Shop</h1>
<button id=add onclick="document.getElementById('out').textContent='clicked add';document.body.style.background='#fdc'">Add to cart</button>
<p id=out>nothing yet</p>
<label>Name <input id=name></label>
<script>let n=0;setInterval(()=>{document.getElementById('out').dataset.tick=++n;document.body.style.borderLeft=(n%40)+'px solid #468'},50)</script>`;

/** Feeds the frames to a real WebCodecs decoder in a real Chrome: the stream must be what browsers accept. */
async function decodesInChrome(
  chrome: string,
  captured: { k: boolean; t: number; d: string }[],
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "tpdec-"));
  const secure = http.createServer((_q, r) => {
    r.writeHead(200, { "content-type": "text/html" });
    r.end("<h1>decoder</h1>");
  });
  // WebCodecs only exists in secure contexts, and http://127.0.0.1 is one.
  await new Promise<void>((r) => secure.listen(0, "127.0.0.1", r));
  const be = new HostChromiumBackend({
    executable: chrome,
    userDataDir: join(dir, "chrome"),
    downloadRoot: dir,
  });
  try {
    const { transport } = await be.start();
    const cdp = new CdpClient(transport);
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send(
      "Page.navigate",
      { url: `http://127.0.0.1:${(secure.address() as AddressInfo).port}/` },
      sessionId,
    );
    await new Promise((r) => setTimeout(r, 800));
    const expression = `(async () => {
      const frames = ${JSON.stringify(captured)};
      const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const first = bytes(frames.find((f) => f.k).d);
      let sps = null;
      for (let i = 0; i + 4 < first.length; i++) if (first[i] === 0 && first[i+1] === 0 && first[i+2] === 1 && (first[i+3] & 31) === 7) { sps = first.subarray(i + 3, i + 7); break; }
      const hex = (n) => n.toString(16).padStart(2, '0');
      const codec = 'avc1.' + hex(sps[1]) + hex(sps[2]) + hex(sps[3]);
      if (typeof VideoDecoder === 'undefined') return JSON.stringify({ error: 'no VideoDecoder' });
      let out = 0, err = null, w = 0, h = 0;
      const dec = new VideoDecoder({ output: (f) => { out++; w = f.displayWidth; h = f.displayHeight; f.close(); }, error: (e) => { err = String(e); } });
      dec.configure({ codec, optimizeForLatency: true });
      for (const f of frames) dec.decode(new EncodedVideoChunk({ type: f.k ? 'key' : 'delta', timestamp: Math.round(f.t * 1000), data: bytes(f.d) }));
      await dec.flush().catch((e) => { err = String(e); });
      return JSON.stringify({ codec, frames: frames.length, decoded: out, w, h, err });
    })()`;
    const r = await cdp.send<{ result: { value?: string } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
      60_000,
    );
    const result = JSON.parse(r.result.value ?? "{}") as {
      error?: string;
      codec?: string;
      frames?: number;
      decoded?: number;
      w?: number;
      h?: number;
      err?: string | null;
    };
    console.info(
      `WebCodecs decoded ${result.decoded} of ${result.frames} frames as ${result.codec} at ${result.w}x${result.h}`,
    );
    if (result.error) {
      // A build of Chrome without WebCodecs or without H.264 says so; that is not the stream's fault.
      console.warn(`This Chrome cannot decode H.264 (${result.error}); skipping the decode check.`);
    } else {
      expect(result.err).toBeNull();
      expect(result.decoded).toBe(result.frames);
      expect([result.w, result.h]).toEqual([390, 844]);
    }
    cdp.close();
  } finally {
    await be.stop();
    secure.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

class Viewer implements LiveViewer {
  frames: { at: number; frame: LiveFrame }[] = [];
  events: BrowserLiveEvent[] = [];
  readonly personId = "usr_sam";
  sendEvent(e: BrowserLiveEvent) {
    this.events.push(e);
  }
  sendFrame(frame: LiveFrame) {
    this.frames.push({ at: Date.now(), frame });
  }
  buffered() {
    return 0;
  }
}

describe.skipIf(why !== null)("the agent browser inside a real space VM", () => {
  let dataDir: string;
  let runtime: LibkrunRuntime;
  let proxy: http.Server;
  const proxied: string[] = [];
  const spaceId = "spc_brvm1";
  const image = findImage();

  beforeAll(async () => {
    // Stands in for the egress proxy: whatever the browser asks for, it answers with the shop page.
    proxy = http.createServer((req, res) => {
      proxied.push(`${req.headers.host}${req.url}`);
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    dataDir = mkdtempSync(join(tmpdir(), "tpbv-"));
    mkdirSync(join(dataDir, "images"));
    runtime = new LibkrunRuntime({
      dataDir,
      vmmBinary: vmm,
      gvproxyBinary: findGvproxy() ?? "gvproxy",
      imagePath: () => image?.path ?? "",
      connectTimeoutMs: 90_000,
      egressProxyPort: () => (proxy.address() as AddressInfo).port,
      log: (id, line) => console.info(`runtime ${id}: ${line}`),
    });
  });

  afterAll(async () => {
    try {
      await runtime.destroy(spaceId, { keepData: false });
    } catch {
      // Never started.
    }
    rmSync(dataDir, { recursive: true, force: true });
    proxy?.close();
  });

  it("starts Chromium as tp-browser, drives a page and streams H.264 only while watched", {
    timeout: 240_000,
  }, async () => {
    onTestFailed(() => {
      try {
        console.error(
          readFileSync(runtime.consoleLogPath(spaceId), "utf8").split("\n").slice(-40).join("\n"),
        );
      } catch {
        // No console log yet.
      }
    });
    await runtime.ensure({
      spaceId,
      vcpus: 2,
      memoryMiB: 2048,
      diskGiB: 4,
      imageVersion: image?.version ?? "none",
      folders: [],
      network: { mode: "open", extraPorts: [] },
    });
    await runtime.start(spaceId);
    const agent = runtime.agent(spaceId);
    const hello = await agent.hello();
    expect(hello.capabilities).toContain("browser");

    const proxyAddress = `192.168.127.254:${(proxy.address() as AddressInfo).port}`;
    const service = new BrowserService({
      spaceId,
      backend: new GuestBrowserBackend(() => runtime.agent(spaceId), { proxy: () => proxyAddress }),
      files: { canRead: async () => true, canWrite: async () => true, copy: async () => undefined },
      audit: () => undefined,
      timing: { settleMs: 300, videoLingerMs: 500 },
    });
    const actor = { owner: "job_vm", jobId: "job_vm", personId: "usr_sam" };

    const t0 = Date.now();
    let page = await service.open(actor, {
      url: "http://garden.example.org/",
      device: "mobile",
      newTab: false,
    });
    console.info(`browser started and page opened in ${Date.now() - t0} ms`);
    expect(page.title).toBe("Garden Shop");
    expect(page.snapshot).toContain('heading "Garden Shop"');
    expect(proxied.some((p) => p.includes("http://garden.example.org/"))).toBe(true);

    const ref = Number(/button "Add to cart" \[ref=(\d+)\]/.exec(page.snapshot)?.[1]);
    page = await service.act(actor, (tab) => tab.click(ref, false));
    expect(page.snapshot).toContain("clicked add");

    // Who runs what, and where the profile lives.
    const who = await agent
      .startProcess({
        user: "m-ada01",
        argv: [
          "/bin/sh",
          "-c",
          "ps -o user=,args= | grep -E 'chromium|Xvfb' | grep -v grep | cut -c1-60; mount | grep turnpanel/browser",
        ],
        cwd: "/work",
      })
      .catch(async () => {
        await agent.ensureUser({ user: "m-ada01", uid: 2001, displayName: "Ada" });
        return agent.startProcess({
          user: "m-ada01",
          argv: [
            "/bin/sh",
            "-c",
            "ps -o user=,args= | grep -E 'chromium|Xvfb' | grep -v grep | cut -c1-60; mount | grep turnpanel/browser",
          ],
          cwd: "/work",
        });
      });
    let text = "";
    for await (const c of who.output) text += Buffer.from(c).toString();
    console.info(`in the VM:\n${text}`);
    // ps cuts user names to eight characters.
    expect(text).toMatch(/tp-brows\S*\s+.*chromium/);
    expect(text).toMatch(/Xvfb/);
    expect(text).toMatch(/\/data\/browser|\/dev\/vdb/);

    // No encoder while nobody watches.
    const encoders = async () => {
      const p = await agent.startProcess({
        user: "m-ada01",
        argv: ["/bin/sh", "-c", "pgrep -c gst-launch || true"],
        cwd: "/work",
      });
      let out = "";
      for await (const c of p.output) out += Buffer.from(c).toString();
      return Number(out.trim());
    };
    expect(await encoders()).toBe(0);

    // Watching starts it.
    const viewer = new Viewer();
    const watchStart = Date.now();
    const detach = service.addViewer(viewer, { canControl: true });
    await expect.poll(() => viewer.frames.length, { timeout: 30_000, interval: 50 }).toBeGreaterThan(10);
    const first = viewer.frames[0];
    console.info(
      `first frame ${(first?.at ?? 0) - watchStart} ms after subscribing; ${viewer.frames.length} frames in the first moments`,
    );
    expect(first?.frame.keyframe).toBe(true);
    expect(first?.frame.codec).toBe("h264");
    const head = Array.from((first?.frame.payload ?? new Uint8Array()).subarray(0, 5));
    expect(head.slice(0, 4)).toEqual([0, 0, 0, 1]);
    expect((head[4] ?? 0) & 0x1f).toBe(9); // access unit delimiter
    // SPS (7) and PPS (8) ride with the keyframe.
    const nals = new Set<number>();
    const p = first?.frame.payload ?? new Uint8Array();
    for (let i = 0; i + 4 < p.length; i++)
      if (p[i] === 0 && p[i + 1] === 0 && p[i + 2] === 1) nals.add((p[i + 3] ?? 0) & 0x1f);
    expect([...nals]).toEqual(expect.arrayContaining([7, 8, 5]));
    expect(first?.frame.width).toBe(390);
    expect(first?.frame.height).toBe(844);

    // Input: a person takes control and moves the pointer through the live view, like the real thing.
    await service.handleInput(viewer, { type: "take" });
    const count0 = viewer.frames.length;
    await service.handleInput(viewer, { type: "mouse", action: "move", x: 40, y: 40 });
    await expect.poll(() => viewer.frames.length, { timeout: 10_000 }).toBeGreaterThan(count0);
    await service.handleInput(viewer, { type: "give_back" });

    const bytes = viewer.frames.reduce((n, f) => n + f.frame.payload.length, 0);
    const spanMs = (viewer.frames.at(-1)?.at ?? 0) - (first?.at ?? 0);
    console.info(
      `${viewer.frames.length} frames, ${bytes} bytes over ${spanMs} ms (${Math.round((bytes * 8) / Math.max(1, spanMs))} kbit/s)`,
    );

    await new Promise((r) => setTimeout(r, 1500));
    const captured = viewer.frames.map((f) => ({
      k: f.frame.keyframe,
      t: f.frame.captureTime,
      d: Buffer.from(f.frame.payload).toString("base64"),
    }));
    const chrome = findChrome();
    if (chrome) await decodesInChrome(chrome, captured);
    else
      console.warn("No Chrome on this machine: skipping the check that WebCodecs decodes the VM's frames.");

    detach();
    await expect.poll(encoders, { timeout: 15_000, interval: 500 }).toBe(0);

    await service.stop();
    await agent.hello();
  });
  for (const mode of ["clean", "interrupted"] as const)
    it(`restores an owned tab and live input after a ${mode} server restart`, {
      timeout: 120_000,
    }, async () => {
      const saved: { state: BrowserSession | null } = { state: null };
      const actor = { owner: "job_restart", jobId: "job_restart", personId: "usr_sam" };
      const createService = (writes = { enabled: true }) =>
        new BrowserService({
          spaceId,
          backend: new GuestBrowserBackend(() => runtime.agent(spaceId), {
            proxy: () => `192.168.127.254:${(proxy.address() as AddressInfo).port}`,
          }),
          files: { canRead: async () => true, canWrite: async () => true, copy: async () => undefined },
          audit: () => undefined,
          settings: { cdpEnabled: () => true, maxTabs: () => 20 },
          sessionStore: {
            load: () => saved.state,
            save: (state) => {
              if (writes.enabled) saved.state = structuredClone(state);
            },
          },
          timing: { settleMs: 100, videoLingerMs: 50 },
        });
      const oldWrites = { enabled: true };
      const before = createService(oldWrites);
      const page = await before.open(actor, {
        url: "http://garden.example.org/",
        device: "desktop",
        newTab: false,
      });
      await before.cdp(actor, "Runtime.evaluate", {
        expression: "window.restartMarker = 42; document.querySelector('input').value = 'Fern'",
      });
      if (mode === "clean") await before.disconnect();
      else oldWrites.enabled = false; // A crashed server cannot write cleanup over its last durable state.
      expect(saved.state?.tabs.some((t) => t.id === page.tabId && t.owner === actor.owner)).toBe(true);
      await runtime.detach();
      runtime = new LibkrunRuntime({
        dataDir,
        vmmBinary: vmm,
        gvproxyBinary: findGvproxy() ?? "gvproxy",
        imagePath: () => image?.path ?? "",
        connectTimeoutMs: 90_000,
        egressProxyPort: () => (proxy.address() as AddressInfo).port,
      });
      await runtime.ensure({
        spaceId,
        vcpus: 2,
        memoryMiB: 2048,
        diskGiB: 4,
        imageVersion: image?.version ?? "none",
        folders: [],
        network: { mode: "open", extraPorts: [] },
      });
      await runtime.start(spaceId);
      const after = createService();
      const viewer: LiveViewer = {
        personId: "usr_sam",
        sendEvent: () => undefined,
        sendFrame: () => undefined,
        buffered: () => 0,
      };
      const detach = after.addViewer(viewer, { canControl: true });
      try {
        await expect.poll(() => after.running, { timeout: 10_000 }).toBe(true);
        const restored = await after.snapshot(actor);
        expect(restored.tabId).toBe(page.tabId);
        expect(after.tabsOf(actor)).toMatchObject([{ tabId: page.tabId, device: "desktop" }]);
        const marker = await after.cdp(actor, "Runtime.evaluate", {
          expression: "[window.restartMarker, document.querySelector('input').value]",
          returnByValue: true,
        });
        expect(marker).toMatchObject({ result: { value: [42, "Fern"] } });
        const point = (await after.cdp(actor, "Runtime.evaluate", {
          expression:
            "(()=>{const r=document.querySelector('input').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()",
          returnByValue: true,
        })) as { result: { value: [number, number] } };
        const [x, y] = point.result.value;
        await after.handleInput(viewer, { type: "take" });
        await after.handleInput(viewer, { type: "mouse", action: "down", x, y, button: "left" });
        await after.handleInput(viewer, { type: "mouse", action: "up", x, y, button: "left" });
        await after.handleInput(viewer, {
          type: "key",
          action: "down",
          key: "a",
          code: "KeyA",
          modifiers: 2,
        });
        await after.handleInput(viewer, { type: "key", action: "up", key: "a", code: "KeyA", modifiers: 2 });
        await after.handleInput(viewer, { type: "paste", text: "Cedar" });
        await after.handleInput(viewer, { type: "give_back" });
        expect(
          await after.cdp(actor, "Runtime.evaluate", {
            expression: "document.querySelector('input').value",
          }),
        ).toMatchObject({ result: { value: "Cedar" } });
        // A Mac viewer's word shortcut must work in the Linux VM, and a period must preserve the suffix.
        await after.cdp(actor, "Runtime.evaluate", {
          expression:
            "(()=>{const f=document.querySelector('input');f.value='alpha beta gamma';f.focus();f.setSelectionRange(16,16)})()",
        });
        await after.handleInput(viewer, { type: "take" });
        for (const action of ["down", "up"] as const)
          await after.handleInput(viewer, {
            type: "key",
            action,
            key: "ArrowLeft",
            code: "ArrowLeft",
            modifiers: 4,
          });
        await after.handleInput(viewer, { type: "key", action: "down", key: ".", code: "Period", text: "." });
        await after.handleInput(viewer, { type: "key", action: "up", key: ".", code: "Period" });
        await after.handleInput(viewer, { type: "give_back" });
        expect(
          await after.cdp(actor, "Runtime.evaluate", {
            expression: "document.querySelector('input').value",
          }),
        ).toMatchObject({ result: { value: "alpha beta .gamma" } });
        await expect(after.snapshot({ owner: "job_other" })).rejects.toMatchObject({ code: "not_found" });
        // A second server connection must continue using the restored tab rather than duplicating it.
        const reopened = await after.open(actor, {
          url: "http://garden.example.org/about",
          device: "desktop",
          newTab: false,
        });
        expect(reopened.tabId).toBe(page.tabId);
      } finally {
        detach();
        await after.stop();
      }
      expect(saved.state).toBeNull();
    });
});
