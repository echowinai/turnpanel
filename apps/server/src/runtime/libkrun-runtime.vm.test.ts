import { execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { LibkrunRuntime } from "./libkrun-runtime.js";
import type { ProcessOutput, SpaceSpec } from "./types.js";

// A test that boots a real VM: libkrun, the hypervisor, gvproxy, turnpanel-vmm and the base image
// have to be there. When they are not, it says which one is missing and skips.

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

function findImage(): { version: string; path: string } | null {
  if (!existsSync(imageDir)) return null;
  // The newest image, so a test of something the image just gained boots it.
  const file = readdirSync(imageDir)
    .filter((f) => f.endsWith(`-${arch}.img`))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .at(-1);
  return file ? { version: file.replace(`-${arch}.img`, ""), path: join(imageDir, file) } : null;
}

function missing(): string | null {
  if (process.platform === "darwin" && process.arch !== "arm64")
    return "this is an Intel Mac, which cannot run space VMs";
  if (process.platform === "win32") return "Windows cannot run space VMs yet";
  if (process.platform === "linux" && !existsSync("/dev/kvm")) return "/dev/kvm is not available";
  if (!existsSync(vmm)) return `turnpanel-vmm is not built (run apps/vmm/build.sh)`;
  if (!findGvproxy())
    return "gvproxy is not installed (macOS: brew tap slp/krun && brew install slp/krun/gvproxy)";
  if (!findImage()) return "the base image is not built (run images/base/build.sh)";
  if (process.platform === "darwin") {
    try {
      const hv = execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_support"], { encoding: "utf8" }).trim();
      if (hv !== "1") return "the hypervisor is not available (kern.hv_support is 0)";
    } catch {
      return "the hypervisor could not be checked";
    }
  }
  try {
    execFileSync(vmm, ["--probe"], { stdio: "pipe", timeout: 15_000 });
  } catch (err) {
    return `libkrun could not be loaded by turnpanel-vmm: ${(err as { stderr?: Buffer }).stderr?.toString().trim() ?? String(err)}`;
  }
  return null;
}

const why = missing();
if (why) console.warn(`Skipping the real VM test: ${why}.`);

const decoder = new TextDecoder();

function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function online(): Promise<boolean> {
  try {
    await lookup("dl-cdn.alpinelinux.org");
    return true;
  } catch {
    return false;
  }
}

async function eventually(cond: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the space to be running again");
    await new Promise((r) => setTimeout(r, 50));
  }
}
async function readAll(output: ProcessOutput): Promise<string> {
  let text = "";
  for await (const chunk of output) text += decoder.decode(chunk);
  return text;
}

describe.skipIf(why !== null)("LibkrunRuntime with a real VM", () => {
  let dataDir: string;
  let runtime: LibkrunRuntime;
  let makeRuntime: () => LibkrunRuntime;
  // Stand-ins on the host for the egress proxy (a separate piece of work) and the internal listener.
  let proxyServer: http.Server;
  let internalServer: http.Server;
  const seen: { proxy: string[]; internal: string[] } = { proxy: [], internal: [] };
  const image = findImage();
  const spaceId = "spc_vmtest1";

  const spec = (extra: Partial<SpaceSpec> = {}): SpaceSpec => ({
    spaceId,
    vcpus: 1,
    memoryMiB: 512,
    diskGiB: 2,
    imageVersion: image?.version ?? "none",
    folders: [],
    network: { mode: "open", extraPorts: [] },
    ...extra,
  });

  beforeAll(async () => {
    proxyServer = http.createServer((req, res) => {
      seen.proxy.push(`${req.headers.host}${req.url}`);
      res.end("via proxy");
    });
    await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", r));
    internalServer = http.createServer((req, res) => {
      seen.internal.push(`${req.headers.host}${req.url}`);
      res.end("internal ok");
    });
    // Short on purpose: Unix socket paths must stay under about 100 bytes.
    dataDir = mkdtempSync(join(tmpdir(), "tpvm-"));
    mkdirSync(join(dataDir, "images"));
    makeRuntime = () =>
      new LibkrunRuntime({
        dataDir,
        vmmBinary: vmm,
        gvproxyBinary: findGvproxy() ?? "gvproxy",
        imagePath: () => image?.path ?? "",
        connectTimeoutMs: 90_000,
        egressProxyPort: () => (proxyServer.address() as AddressInfo).port,
        log: (id, line) => console.info(`runtime ${id}: ${line}`),
      });
    runtime = makeRuntime();
  });

  afterAll(async () => {
    try {
      await runtime.destroy(spaceId, { keepData: false });
    } catch {
      // Never started.
    }
    rmSync(dataDir, { recursive: true, force: true });
    proxyServer?.close();
    internalServer?.close();
  });

  it("boots, runs echo through the guest agent, and keeps the data disk across a restart", async () => {
    onTestFailed(() => {
      // What the VM printed is the first thing anyone needs to see.
      try {
        console.error(
          readFileSync(runtime.consoleLogPath(spaceId), "utf8").split("\n").slice(-60).join("\n"),
        );
      } catch {
        // No console log yet.
      }
    });
    await runtime.ensure(spec());
    await new Promise<void>((r) =>
      internalServer.listen(runtime.internalListener(spaceId).port, "127.0.0.1", r),
    );
    expect(runtime.status(spaceId)).toBe("stopped");
    const started = Date.now();
    await runtime.start(spaceId);
    console.info(`VM booted and the guest agent connected in ${Date.now() - started} ms`);
    expect(runtime.status(spaceId)).toBe("running");

    const agent = runtime.agent(spaceId);
    const hello = await agent.hello();
    expect(hello.mode).toBe("vm");
    expect(hello.imageVersion).toBe(image?.version);

    await agent.ensureUser({ user: "m-ada01", uid: 2001, displayName: "Ada Example" });
    const echo = await agent.startProcess({
      user: "m-ada01",
      argv: ["echo", "hello from the vm"],
      cwd: "/work",
    });
    expect(await readAll(echo.output)).toBe("hello from the vm\n");
    expect(await echo.exited).toMatchObject({ code: 0 });

    // The member is not root and cannot read the agent's boot token.
    const id = await agent.startProcess({ user: "m-ada01", argv: ["id", "-u"], cwd: "/work" });
    expect((await readAll(id.output)).trim()).toBe("2001");
    const token = await agent.startProcess({
      user: "m-ada01",
      argv: ["sh", "-c", "cat /proc/$(pidof tp-guest)/environ >/dev/null 2>&1 && echo LEAK || echo denied"],
      cwd: "/work",
    });
    expect((await readAll(token.output)).trim()).toBe("denied");

    // /work is shared through the `space` group; /space is the host folder.
    console.info("step: write work");
    await agent.fs.write("m-ada01", "/work/note.txt", new TextEncoder().encode("kept"));
    console.info("step: write space");
    await agent.fs.write("m-ada01", "/space/from-vm.txt", new TextEncoder().encode("shared"));
    expect(existsSync(join(dataDir, "spaces", spaceId, "folder", "from-vm.txt"))).toBe(true);
    writeFileSync(join(dataDir, "spaces", spaceId, "folder", "from-host.txt"), "host");
    const seen = await agent.fs.readFile("m-ada01", "/space/from-host.txt");
    expect(decoder.decode(seen)).toBe("host");

    // The network card is up and the egress rules are loaded (members cannot change them).
    const net = await agent.startProcess({
      user: "m-ada01",
      argv: ["sh", "-c", "ip -4 addr show eth0 | grep -c 192.168.127.2; getent hosts turnpanel.internal"],
      cwd: "/work",
    });
    const netOut = await readAll(net.output);
    expect(netOut).toContain("192.168.127.254");
    const rules = await agent.startProcess({
      user: "m-ada01",
      argv: ["nft", "list", "ruleset"],
      cwd: "/work",
    });
    // A member cannot even read the ruleset.
    expect(await rules.exited).not.toMatchObject({ code: 0 });

    // The VM outlives the server: a new runtime over the same folder takes it over and the agent redials.
    const pid = runtime.vmmPid(spaceId);
    await runtime.detach();
    runtime = makeRuntime();
    await runtime.ensure(spec());
    await eventually(() => runtime.status(spaceId) === "running", 60_000);
    expect(runtime.vmmPid(spaceId)).toBe(pid); // the same VM process, adopted from its run state
    expect(isAlive(pid)).toBe(true);
    const again = await runtime
      .agent(spaceId)
      .startProcess({ user: "m-ada01", argv: ["echo", "still here"], cwd: "/work" });
    expect(await readAll(again.output)).toBe("still here\n");

    // Root can install packages through gvproxy (the network works); the new files live in the system layer.
    if (await online()) {
      const install = await runtime.agent(spaceId).applyEnvironment(["tree"]);
      await readAll(install.output);
      expect(await install.exited).toMatchObject({ code: 0 });
      const tree = await runtime
        .agent(spaceId)
        .startProcess({ user: "m-ada01", argv: ["tree", "--version"], cwd: "/work" });
      expect(await readAll(tree.output)).toContain("tree");
    } else {
      console.warn(
        "Skipping the package install check: Alpine's mirror cannot be reached from this machine.",
      );
    }

    // Stopping powers the VM off; the data disk keeps /work for the next boot.
    await runtime.stop(spaceId, { graceSeconds: 5 });
    expect(runtime.status(spaceId)).toBe("stopped");
    await runtime.start(spaceId);
    const after = runtime.agent(spaceId);
    await after.ensureUser({ user: "m-ada01", uid: 2001, displayName: "Ada Example" });
    const kept = await after.fs.readFile("m-ada01", "/work/note.txt");
    expect(decoder.decode(kept)).toBe("kept");
    await runtime.stop(spaceId, { graceSeconds: 5 });
  }, 240_000);

  // space-runtime.md section 4: only on a node whose libkrun has the GPU device (Apple silicon today).
  it("gives a space the GPU: a render node in the guest, and Vulkan on it when the image has the driver", async (ctx) => {
    if (!runtime.capabilities().gpu) ctx.skip();
    const gpuSpace = "spc_vmgpu1";
    try {
      await runtime.ensure({ ...spec(), spaceId: gpuSpace, gpu: true });
      await runtime.start(gpuSpace);
      const agent = runtime.agent(gpuSpace);
      await agent.ensureUser({ user: "m-ada01", uid: 2001, displayName: "Ada Example" });
      const run = async (argv: string[]) => {
        const p = await agent.startProcess({ user: "m-ada01", argv, cwd: "/work" });
        const out = await readAll(p.output);
        return { out, code: (await p.exited)?.code };
      };
      // Every member may open the render node (the guest agent gives it to the space group).
      expect((await run(["ls", "-l", "/dev/dri/renderD128"])).out).toMatch(/^crw-rw---- .* root space /);
      // Vulkan works on a Mac only with the patched Venus driver (base-image.md section 1), which the
      // image's manifest names; Alpine's own driver fails every call there.
      const manifest = JSON.parse(readFileSync(image?.path.replace(/\.img$/, ".json") ?? "", "utf8")) as {
        components?: { venus?: string };
      };
      if (manifest.components?.venus) {
        const vulkan = await run(["sh", "-c", "vulkaninfo --summary 2>&1"]);
        expect(vulkan.out).toMatch(/Virtio-GPU Venus/i);
        expect(vulkan.code).toBe(0);
      } else console.warn("Skipping the Vulkan check: this base image has no patched Venus driver.");
    } finally {
      await runtime.destroy(gpuSpace, { keepData: false });
    }
  }, 240_000);
});
