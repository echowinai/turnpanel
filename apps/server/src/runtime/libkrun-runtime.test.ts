import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildGuestBinary, findGo } from "./guest-test-binary.js";
import { growDataDisk, LibkrunRuntime, type LibkrunRuntimeOptions } from "./libkrun-runtime.js";
import { readRunState, systemProbe } from "./run-state.js";
import { NO_BASE_IMAGE, type ProcessOutput, type RuntimeEvent, type SpaceSpec } from "./types.js";

// These tests run the real LibkrunRuntime, the real guest protocol and the real tp-guest (in host
// mode), with stand-ins for the two helper programs: a fake turnpanel-vmm that starts tp-guest instead
// of a VM, and a fake gvproxy that only makes its socket file. No hypervisor is needed. The real VM
// test is libkrun-runtime.vm.test.ts.

const go = findGo();
if (!go) {
  console.warn("Skipping the LibkrunRuntime tests: the Go toolchain was not found. Install Go to run them.");
}

const FAKE_VMM = `#!${process.execPath}
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { env } = process;
const [, , arg, file] = process.argv;
if (arg === "--check") {
  const fail = env.FAKE_CHECK_FAIL;
  if (fail) {
    const [code, ...msg] = fail.split(":");
    console.error("turnpanel-vmm: " + msg.join(":"));
    process.exit(Number(code));
  }
  process.exit(0);
}
const cfg = JSON.parse(fs.readFileSync(arg, "utf8"));
const root = fs.mkdtempSync(require("node:os").tmpdir() + "/fakevm-");
const child = spawn(env.FAKE_GUEST, ["-mode", "host"], {
  stdio: "inherit",
  env: {
    PATH: env.PATH,
    TP_GUEST_TOKEN: env.TP_VMM_GUEST_TOKEN,
    TP_GUEST_SOCKET: cfg.vsock.socket,
    TP_GUEST_ROOT: root,
    TP_GUEST_IMAGE_VERSION: cfg.env.TP_GUEST_IMAGE_VERSION,
  },
});
child.on("exit", (code) => process.exit(code ?? 1));
process.on("SIGTERM", () => child.kill("SIGTERM"));
`;

// The container helper's stand-in: the same as the VM's, plus the folder operations the runtime asks of it and
// starting a VM through it, each recorded in FAKE_SANDBOX_LOG.
const FAKE_SANDBOX = `#!${process.execPath}
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { env } = process;
const [, , arg, file] = process.argv;
if (env.FAKE_SANDBOX_LOG) fs.appendFileSync(env.FAKE_SANDBOX_LOG, process.argv.slice(2).join(" ") + "\\n");
if (arg === "--check") process.exit(0);
if (arg === "usage") { console.log("4096"); process.exit(0); }
if (arg === "relimit" || arg === "release-cgroups" || arg === "cleanup") process.exit(0);
if (arg === "remove") {
  if (env.FAKE_GUEST_OWNED) fs.chmodSync(env.FAKE_GUEST_OWNED, 0o700);
  fs.rmSync(file, { recursive: true, force: true });
  process.exit(0);
}
if (arg === "vmm") {
  // A VM in a user namespace: the namespace is out of reach here, so it only starts the VM helper it was given.
  const vmm = spawn(file, [process.argv[4]], { stdio: "inherit", env });
  vmm.on("exit", (code) => process.exit(code ?? 1));
  process.on("SIGTERM", () => vmm.kill("SIGTERM"));
  return;
}
const cfg = JSON.parse(fs.readFileSync(arg, "utf8"));
const root = fs.mkdtempSync(require("node:os").tmpdir() + "/fakect-");
const child = spawn(env.FAKE_GUEST, ["-mode", "host"], {
  stdio: "inherit",
  env: {
    PATH: env.PATH,
    TP_GUEST_TOKEN: env.TP_VMM_GUEST_TOKEN,
    TP_GUEST_SOCKET: cfg.guestSocket,
    TP_GUEST_ROOT: root,
    TP_GUEST_IMAGE_VERSION: cfg.env.TP_GUEST_IMAGE_VERSION,
  },
});
child.on("exit", (code) => process.exit(code ?? 1));
process.on("SIGTERM", () => child.kill("SIGTERM"));
`;

const FAKE_GVPROXY = `#!${process.execPath}
const fs = require("node:fs");
const i = process.argv.indexOf("-listen-vfkit");
fs.writeFileSync(process.argv[i + 1].replace("unixgram://", ""), "");
fs.writeFileSync(process.argv[i + 1].replace("unixgram://", "") + ".args", process.argv.slice(2).join(" "));
setInterval(() => {}, 1000);
`;

let work: string;
let guestBinary: string;

beforeAll(() => {
  if (!go) return;
  work = mkdtempSync(join(tmpdir(), "tp-krun-"));
  guestBinary = buildGuestBinary(go, work);
  mkdirSync(join(work, "bin"));
  for (const [name, body] of [
    ["turnpanel-vmm", FAKE_VMM],
    ["turnpanel-sandbox", FAKE_SANDBOX],
    ["gvproxy", FAKE_GVPROXY],
  ] as const) {
    writeFileSync(join(work, "bin", name), body);
    chmodSync(join(work, "bin", name), 0o755);
  }
  writeFileSync(join(work, "base.img"), "");
}, 120_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const decoder = new TextDecoder();
async function readAll(output: ProcessOutput): Promise<string> {
  let text = "";
  for await (const chunk of output) text += decoder.decode(chunk);
  return text;
}

async function eventually(what: string, cond: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const spec = (spaceId: string, extra: Partial<SpaceSpec> = {}): SpaceSpec => ({
  spaceId,
  vcpus: 1,
  memoryMiB: 512,
  diskGiB: 1,
  imageVersion: "base-test",
  folders: [],
  network: { mode: "offline" },
  ...extra,
});

const user = { user: "m-ada01", uid: 2001, displayName: "Ada Example" };

// The stand-in helpers are POSIX scripts, and VMs run on macOS and Linux only (docs/specs/README.md, "Platforms").
describe.skipIf(!go || process.platform === "win32")("LibkrunRuntime with stand-in helpers", () => {
  const runtimes: LibkrunRuntime[] = [];
  let seq = 0;

  function make(over: Partial<LibkrunRuntimeOptions> = {}, dataDir = mkdtempSync(join(work, "data-"))) {
    const runtime = new LibkrunRuntime({
      dataDir,
      vmmBinary: join(work, "bin", "turnpanel-vmm"),
      gvproxyBinary: join(work, "bin", "gvproxy"),
      imagePath: () => join(work, "base.img"),
      vmmEnv: { FAKE_GUEST: guestBinary },
      probes: {
        platform: "linux",
        arch: "x64",
        hypervisorSupported: () => true,
        kvm: () => "ok",
        vmmPresent: () => true,
        gpu: () => true,
        cpus: 4,
        totalMemMiB: 8192,
      },
      restartDelayMs: 20,
      connectTimeoutMs: 15_000,
      watchIntervalMs: 50,
      ...over,
    });
    runtimes.push(runtime);
    return { runtime, dataDir };
  }

  afterEach(async () => {
    // Stop what a test left running so no fake VM outlives it.
    for (const r of runtimes.splice(0)) await r.detach();
    try {
      execFileSync("pkill", ["-f", join(work, "bin")], { stdio: "ignore" });
    } catch {
      // Nothing was left.
    }
  });

  const id = () => `spc_krun${++seq}`;

  it("deletes a space that was never prepared, without creating any runtime files", async () => {
    const { runtime, dataDir } = make();
    await runtime.stop(id(), { graceSeconds: 0 });
    const spaceId = id();
    await runtime.destroy(spaceId, { keepData: false });
    await runtime.destroy(spaceId, { keepData: false });
    expect(existsSync(join(dataDir, "spaces", spaceId))).toBe(false);
  });

  it.each(["the full run", "just the VM"])("deletes a detached sandbox with %s left", async (left) => {
    const { runtime, dataDir } = make();
    const spaceId = id();
    await runtime.ensure(spec(spaceId));
    await runtime.start(spaceId);
    const run = join(dataDir, "spaces", spaceId, "run");
    const state = readRunState(run);
    if (!state) throw new Error("The VM did not record its run.");
    await runtime.detach();
    if (left === "just the VM") {
      process.kill(state.gvproxyPid, "SIGKILL");
      await eventually("network to stop", () => !systemProbe.commandLine(state.gvproxyPid));
      // A crash mid-start may also have left the VM with no readable state file.
      rmSync(join(run, "state.json"));
    }
    const { runtime: next } = make({}, dataDir);
    await next.destroy(spaceId, { keepData: false });
    expect(existsSync(run)).toBe(false);
    expect(existsSync(join(dataDir, "spaces", spaceId, "disks"))).toBe(false);
    await eventually("the VM and network to stop", () =>
      [state.vmmPid, state.gvproxyPid].every(
        (pid) => !/turnpanel-vmm|gvproxy/.test(systemProbe.commandLine(pid) ?? ""),
      ),
    );
  });

  it("starts a space, talks to its guest agent, and stops it", async () => {
    const { runtime, dataDir } = make();
    const spaceId = id();
    await runtime.ensure(spec(spaceId));
    expect(runtime.status(spaceId)).toBe("stopped");
    await runtime.start(spaceId);
    expect(runtime.status(spaceId)).toBe("running");

    const agent = runtime.agent(spaceId);
    expect((await agent.hello()).imageVersion).toBe("base-test");
    await agent.ensureUser(user);
    const proc = await agent.startProcess({ user: user.user, argv: ["echo", "hello"], cwd: "/work" });
    expect(await readAll(proc.output)).toBe("hello\n");

    // The run folder records what a restarted server needs to find the VM again.
    const state = readRunState(join(dataDir, "spaces", spaceId, "run"));
    expect(state?.vmmPid).toBe(runtime.vmmPid(spaceId));
    expect(state?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(dataDir, "spaces", spaceId, "run", "state.json")).mode & 0o077).toBe(0);

    await runtime.stop(spaceId, { graceSeconds: 2 });
    expect(runtime.status(spaceId)).toBe("stopped");
    expect(readRunState(join(dataDir, "spaces", spaceId, "run"))).toBeNull();
    expect(runtime.vmmPid(spaceId)).toBeUndefined();
  }, 60_000);

  it("starts a VM through the container helper's user namespace when it has one", async () => {
    const calls = join(work, `sandbox-${seq}.log`);
    const vmm = join(work, "bin", "turnpanel-vmm");
    const { runtime, dataDir } = make({
      vmmUserNamespace: { sandboxBinary: join(work, "bin", "turnpanel-sandbox") },
      vmmEnv: { FAKE_GUEST: guestBinary, FAKE_SANDBOX_LOG: calls },
    });
    const spaceId = id();
    await runtime.ensure(spec(spaceId));
    await runtime.start(spaceId);
    expect((await runtime.agent(spaceId).hello()).imageVersion).toBe("base-test");
    const config = join(dataDir, "spaces", spaceId, "run", "vm.json");
    expect(readFileSync(calls, "utf8")).toContain(`vmm ${vmm} ${config}`);
    // The config is still the VM helper's, checked by the VM helper.
    expect(readFileSync(calls, "utf8")).not.toContain("--check");

    await runtime.stop(spaceId, { graceSeconds: 2 });
    expect(runtime.status(spaceId)).toBe("stopped");
  }, 60_000);

  it("runs a container space with the container helper, a data folder and no GPU", async () => {
    const calls = join(work, `sandbox-${seq}.log`);
    const { runtime, dataDir } = make({
      container: {
        sandboxBinary: join(work, "bin", "turnpanel-sandbox"),
        probe: () => ({ containers: true, limits: true }),
      },
      vmmEnv: { FAKE_GUEST: guestBinary, FAKE_SANDBOX_LOG: calls },
    });
    expect(runtime.capabilities()).toMatchObject({
      vms: false,
      containers: true,
      containerLimits: true,
      gpu: false,
    });
    const spaceId = id();
    await runtime.ensure(spec(spaceId, { gpu: true, sandbox: "container" }));
    const disks = join(dataDir, "spaces", spaceId, "disks");
    expect(existsSync(join(disks, "data"))).toBe(true);
    expect(existsSync(join(disks, "data.img"))).toBe(false);

    await runtime.start(spaceId);
    expect((await runtime.agent(spaceId).hello()).imageVersion).toBe("base-test");
    const config = JSON.parse(readFileSync(join(dataDir, "spaces", spaceId, "run", "sandbox.json"), "utf8"));
    expect(config).toMatchObject({
      spaceId,
      image: join(work, "base.img"),
      rootfs: join(work, "base.rootfs"),
      data: join(disks, "data"),
      exec: { args: ["-mode", "container"] },
      env: { TP_GUEST_MODE: "container" },
    });
    expect(config.network.local).toMatch(/c\.sock$/);
    expect(config.gpu).toBeUndefined();
    expect(existsSync(join(dataDir, "spaces", spaceId, "run", "vm.json"))).toBe(false);

    // The data folder has no size of its own; the helper measures it in the background.
    runtime.metrics(spaceId);
    await eventually("the data folder's size", () => runtime.metrics(spaceId).diskBytes === 4096);

    await runtime.destroy(spaceId, { keepData: false });
    expect(existsSync(disks)).toBe(false);
    expect(readFileSync(calls, "utf8")).toContain(`remove ${disks}`);
  }, 60_000);

  it("gives a container that kept running across a server restart its limits back", async () => {
    const calls = join(work, `sandbox-${seq}.log`);
    const over = {
      container: {
        sandboxBinary: join(work, "bin", "turnpanel-sandbox"),
        probe: () => ({ containers: true, limits: true }),
      },
      vmmEnv: { FAKE_GUEST: guestBinary, FAKE_SANDBOX_LOG: calls },
    };
    const first = make(over);
    const spaceId = id();
    await first.runtime.ensure(spec(spaceId, { sandbox: "container" }));
    await first.runtime.start(spaceId);
    const pid = first.runtime.vmmPid(spaceId);
    await first.runtime.detach();
    expect(readFileSync(calls, "utf8")).not.toContain("relimit");

    const second = make(over, first.dataDir);
    await second.runtime.ensure(spec(spaceId, { sandbox: "container" }));
    await eventually("the agent to redial", () => second.runtime.status(spaceId) === "running", 30_000);
    expect(second.runtime.vmmPid(spaceId)).toBe(pid);
    const config = join(first.dataDir, "spaces", spaceId, "run", "sandbox.json");
    await eventually("the limits restored", () => readFileSync(calls, "utf8").includes(`relimit ${config}`));
    await second.runtime.stop(spaceId, { graceSeconds: 2 });
  }, 90_000);

  it("says why containers can't run, and refuses to start one", async () => {
    const { runtime } = make({
      container: {
        sandboxBinary: join(work, "bin", "turnpanel-sandbox"),
        probe: () => ({ containers: false, reason: "no_subids", limits: false }),
      },
    });
    expect(runtime.capabilities()).toMatchObject({ containers: false, containerReason: "no_subids" });
    const spaceId = id();
    await runtime.ensure(spec(spaceId, { sandbox: "container" }));
    await expect(runtime.start(spaceId)).rejects.toThrow(/subordinate UID and GID ranges/);
    const missing = make({ container: { sandboxBinary: "/nonexistent", probe: () => undefined } }).runtime;
    expect(missing.capabilities().containerReason).toBe("helper_missing");
  });

  it("gives the VM the GPU only when the space asks for it", async () => {
    const lines: string[] = [];
    const { runtime, dataDir } = make({ log: (_id, line) => lines.push(line) });
    const config = (spaceId: string) =>
      JSON.parse(readFileSync(join(dataDir, "spaces", spaceId, "run", "vm.json"), "utf8")) as {
        gpu?: unknown;
      };
    const plain = id();
    await runtime.ensure(spec(plain));
    await runtime.start(plain);
    expect(config(plain).gpu).toBeUndefined();
    const withGpu = id();
    await runtime.ensure(spec(withGpu, { gpu: true }));
    await runtime.start(withGpu);
    // 512 MiB leaves far more than the host's 8 GiB of address space, so the host's memory caps the window.
    expect(config(withGpu).gpu).toEqual({ vramMiB: 8192 });

    const noGpu = make({
      log: (_id, line) => lines.push(line),
      probes: {
        platform: "linux",
        arch: "x64",
        hypervisorSupported: () => true,
        kvm: () => "ok",
        vmmPresent: () => true,
        gpu: () => false,
        cpus: 4,
        totalMemMiB: 8192,
      },
    });
    const without = id();
    await noGpu.runtime.ensure(spec(without, { gpu: true }));
    await noGpu.runtime.start(without);
    expect(
      JSON.parse(readFileSync(join(noGpu.dataDir, "spaces", without, "run", "vm.json"), "utf8")).gpu,
    ).toBeUndefined();
    expect(lines.join("\n")).toMatch(/no GPU device/);
  }, 60_000);

  it("keeps the internal listener port across restarts and gives each space its own", async () => {
    const { runtime } = make();
    const a = id();
    const b = id();
    await runtime.ensure(spec(a));
    await runtime.ensure(spec(b));
    const first = runtime.internalListener(a);
    expect(first.host).toBe("127.0.0.1");
    expect(first.guestUrl).toBe("http://turnpanel.internal");
    expect(runtime.internalListener(b).port).not.toBe(first.port);
    await runtime.start(a);
    await runtime.restart(a, "requested");
    expect(runtime.internalListener(a).port).toBe(first.port);
    expect(runtime.status(a)).toBe("running");
  }, 60_000);

  it("starts gvproxy with its SSH port off, so a second space's gvproxy can start", async () => {
    const { runtime, dataDir } = make();
    const spaceId = id();
    await runtime.ensure(spec(spaceId));
    await runtime.start(spaceId);
    const state = readRunState(join(dataDir, "spaces", spaceId, "run"));
    const args = readFileSync(`${state?.netSocket}.args`, "utf8");
    expect(args).toContain("-ssh-port -1");
    expect(args).toMatch(/-listen-vfkit unixgram:\/\/\S+n\.sock/);
  }, 60_000);

  it("restarts after a crash and gives up after three crashes in ten minutes", async () => {
    const { runtime } = make();
    const spaceId = id();
    const events: RuntimeEvent[] = [];
    runtime.on("crash", (e) => events.push(e));
    await runtime.ensure(spec(spaceId));
    await runtime.start(spaceId);

    for (let crash = 1; crash <= 2; crash++) {
      const pid = runtime.vmmPid(spaceId);
      expect(pid).toBeDefined();
      process.kill(pid as number, "SIGKILL");
      await eventually(`crash ${crash} to be seen`, () => events.length === crash);
      await eventually(
        "the restart",
        () =>
          runtime.status(spaceId) === "running" &&
          runtime.vmmPid(spaceId) !== undefined &&
          runtime.vmmPid(spaceId) !== pid,
      );
    }
    expect(events.map((e) => (e.kind === "crash" ? e.willRestart : null))).toEqual([true, true]);

    process.kill(runtime.vmmPid(spaceId) as number, "SIGKILL");
    await eventually("the third crash", () => runtime.status(spaceId) === "crashed");
    const last = events.at(-1);
    expect(last).toMatchObject({ kind: "crash", crashesInWindow: 3, willRestart: false });
    expect(runtime.vmmPid(spaceId)).toBeUndefined();

    // Starting by hand begins a new count.
    await runtime.start(spaceId);
    expect(runtime.status(spaceId)).toBe("running");
  }, 90_000);

  it("restarts a VM whose guest agent drops off and doesn't come back", async () => {
    const { runtime } = make({ reconnectGraceMs: 300 });
    const spaceId = id();
    const events: RuntimeEvent[] = [];
    runtime.on("crash", (e) => events.push(e));
    await runtime.ensure(spec(spaceId));
    await runtime.start(spaceId);
    const vmm = runtime.vmmPid(spaceId) as number;
    // The fake VM's only child is tp-guest. Frozen, it can't redial: a hung VM, as far as the host can tell.
    const guest = Number(execFileSync("pgrep", ["-P", String(vmm)], { encoding: "utf8" }).trim());
    process.kill(guest, "SIGSTOP");
    try {
      runtime.disconnectAgent(spaceId);
      // The frozen VM ignores SIGTERM, so it is killed only after the helper's full stop time (HELPER_STOP_MS).
      await eventually(
        "the restart",
        () => runtime.status(spaceId) === "running" && runtime.vmmPid(spaceId) !== vmm,
        // Allow helper shutdown (15s), guest connection (15s), and runner scheduling.
        45_000,
      );
      expect(events).toMatchObject([
        { kind: "crash", willRestart: true, detail: expect.stringMatching(/didn't reconnect/) },
      ]);
      expect(await runtime.agent(spaceId).hello()).toMatchObject({ protocol: 1 });
    } finally {
      try {
        process.kill(guest, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }, 90_000);

  it("leaves a VM alone when its agent redials within the grace period, and never restarts a stopped one", async () => {
    const { runtime } = make({ reconnectGraceMs: 2_000 });
    const spaceId = id();
    const events: RuntimeEvent[] = [];
    runtime.on("crash", (e) => events.push(e));
    await runtime.ensure(spec(spaceId));
    await runtime.start(spaceId);
    const vmm = runtime.vmmPid(spaceId);
    runtime.disconnectAgent(spaceId);
    await eventually("the agent to redial", () => runtime.agent(spaceId).connected);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(runtime.vmmPid(spaceId)).toBe(vmm);
    await runtime.stop(spaceId, { graceSeconds: 1 });
    await new Promise((r) => setTimeout(r, 2_500));
    expect(runtime.status(spaceId)).toBe("stopped");
    expect(events).toEqual([]);
  }, 60_000);

  it("takes over a VM that kept running when the server restarted", async () => {
    const first = make();
    const spaceId = id();
    await first.runtime.ensure(spec(spaceId));
    await first.runtime.start(spaceId);
    const pid = first.runtime.vmmPid(spaceId);
    await first.runtime.detach();

    const second = make({}, first.dataDir);
    await second.runtime.ensure(spec(spaceId));
    expect(second.runtime.status(spaceId)).toBe("starting");
    await eventually("the agent to redial", () => second.runtime.status(spaceId) === "running", 30_000);
    expect(second.runtime.vmmPid(spaceId)).toBe(pid);

    await second.runtime.agent(spaceId).ensureUser(user);
    const proc = await second.runtime
      .agent(spaceId)
      .startProcess({ user: user.user, argv: ["echo", "again"], cwd: "/work" });
    expect(await readAll(proc.output)).toBe("again\n");
    await second.runtime.stop(spaceId, { graceSeconds: 2 });
    expect(second.runtime.status(spaceId)).toBe("stopped");
  }, 90_000);

  it("restarts an adopted VM whose base image was rebuilt under the same version", async () => {
    const image = join(work, "rebuilt.img");
    writeFileSync(image, "");
    const first = make({ imagePath: () => image });
    const spaceId = id();
    await first.runtime.ensure(spec(spaceId));
    await first.runtime.start(spaceId);
    const pid = first.runtime.vmmPid(spaceId);
    await first.runtime.detach();
    // A build from source replaces the file but keeps the version name.
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(image, "");

    const second = make({ imagePath: () => image }, first.dataDir);
    await second.runtime.ensure(spec(spaceId));
    await eventually(
      "a restart on the new image",
      () => second.runtime.status(spaceId) === "running" && second.runtime.vmmPid(spaceId) !== pid,
      30_000,
    );
    await second.runtime.stop(spaceId, { graceSeconds: 2 });
  }, 90_000);

  it("ends leftovers it cannot adopt and starts clean", async () => {
    const first = make();
    const spaceId = id();
    await first.runtime.ensure(spec(spaceId));
    await first.runtime.start(spaceId);
    const state = readRunState(join(first.dataDir, "spaces", spaceId, "run"));
    await first.runtime.detach();
    // The network helper died while the server was away: the VM has lost its network for good.
    process.kill(state?.gvproxyPid as number, "SIGKILL");
    await eventually(
      "the network helper to exit",
      () => !systemProbe.commandLine(state?.gvproxyPid as number),
    );

    const second = make({}, first.dataDir);
    await second.runtime.ensure(spec(spaceId));
    expect(second.runtime.status(spaceId)).toBe("stopped");
    await eventually("the orphaned VM helper to be ended", () => {
      try {
        process.kill(state?.vmmPid as number, 0);
        return false;
      } catch {
        return true;
      }
    });
    await second.runtime.start(spaceId);
    expect(second.runtime.status(spaceId)).toBe("running");
  }, 90_000);

  it("refuses a share the helper rejects and stays stopped", async () => {
    const { runtime } = make({
      vmmEnv: {
        FAKE_GUEST: guestBinary,
        FAKE_CHECK_FAIL:
          '3:The folder /Users/sam (share "docs") cannot be shared: it is your home folder itself.',
      },
    });
    const spaceId = id();
    await runtime.ensure(
      spec(spaceId, { folders: [{ hostPath: "/Users/sam", mountName: "docs", readOnly: false }] }),
    );
    const err = await runtime.start(spaceId).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("forbidden");
    expect((err as ApiError).message).toContain("home folder itself");
    expect(runtime.status(spaceId)).toBe("stopped");
  }, 30_000);

  it("says what is missing instead of failing in the dark", async () => {
    const spaceId = id();
    const noImage = make({ imagePath: () => join(work, "nope.img") });
    await noImage.runtime.ensure(spec(spaceId));
    await expect(noImage.runtime.start(spaceId)).rejects.toMatchObject({ code: "not_found" });

    const noGvproxy = make({ gvproxyBinary: join(work, "bin", "missing") });
    const other = id();
    await noGvproxy.runtime.ensure(spec(other));
    await expect(noGvproxy.runtime.start(other)).rejects.toThrow(/gvproxy was not found/);

    const noKvm = make({
      probes: {
        platform: "linux",
        arch: "x64",
        hypervisorSupported: () => true,
        kvm: () => "denied",
        vmmPresent: () => true,
        gpu: () => false,
        cpus: 4,
        totalMemMiB: 8192,
      },
    });
    expect(noKvm.runtime.capabilities()).toMatchObject({ vms: false, reason: "kvm_permission" });
    const third = id();
    await noKvm.runtime.ensure(spec(third));
    await expect(noKvm.runtime.start(third)).rejects.toThrow(/kvm/i);
    // A node with no base image yet says where to get one, instead of naming a file that was never there.
    const fresh = make();
    const fourth = id();
    await fresh.runtime.ensure(spec(fourth, { imageVersion: NO_BASE_IMAGE }));
    await expect(fresh.runtime.start(fourth)).rejects.toThrow(/still getting .*base image/);
  }, 30_000);

  it("rejects folder names the guest would refuse", async () => {
    const { runtime } = make();
    await expect(
      runtime.ensure(spec(id(), { folders: [{ hostPath: "/x", mountName: "../up", readOnly: false }] })),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0).each(["vm", "container"] as const)(
    "removes the entire %s tree when guest directories deny host removal",
    async (sandbox) => {
      const dataDir = mkdtempSync(join(work, "data-"));
      const spaceId = id();
      const dir = join(dataDir, "spaces", spaceId);
      const restricted = join(dir, "folder", "guest-files");
      const calls = join(dataDir, "calls");
      const sandboxBinary = join(work, "bin", "turnpanel-sandbox");
      const { runtime } = make(
        {
          ...(sandbox === "container"
            ? { container: { sandboxBinary } }
            : { vmmUserNamespace: { sandboxBinary } }),
          vmmEnv: { FAKE_GUEST_OWNED: restricted, FAKE_SANDBOX_LOG: calls },
        },
        dataDir,
      );
      mkdirSync(restricted, { recursive: true });
      writeFileSync(join(restricted, "notes.txt"), "guest file");
      chmodSync(restricted, 0o500);
      try {
        await runtime.destroy(spaceId, { keepData: true });
        await runtime.removeData(spaceId, sandbox, "space");
        await runtime.removeData(spaceId, sandbox, "space");
        expect(existsSync(dir)).toBe(false);
        expect(readFileSync(calls, "utf8").trim().split("\n").at(-1)).toBe(`remove ${dir}`);
      } finally {
        if (existsSync(restricted)) chmodSync(restricted, 0o700);
      }
    },
  );

  it.skipIf(process.platform !== "linux")("refuses to remove a space tree on a visible mount", async () => {
    const { runtime, dataDir } = make();
    const spaceId = id();
    const dir = join(dataDir, "spaces", spaceId);
    mkdirSync(join(dataDir, "spaces"));
    symlinkSync("/proc", dir);
    await expect(runtime.removeData(spaceId, "vm", "space")).rejects.toMatchObject({
      code: "EBUSY",
      path: "/proc",
    });
    expect(existsSync(dir)).toBe(true);
  });

  it("destroys a space's runtime files and optionally its data disk", async () => {
    const { runtime, dataDir } = make();
    const spaceId = id();
    await runtime.ensure(spec(spaceId));
    await runtime.start(spaceId);
    const disk = join(dataDir, "spaces", spaceId, "disks", "data.img");
    expect(existsSync(disk)).toBe(true);
    await runtime.destroy(spaceId, { keepData: true });
    expect(existsSync(disk)).toBe(true);
    expect(existsSync(join(dataDir, "spaces", spaceId, "run"))).toBe(false);
    await runtime.ensure(spec(spaceId));
    await runtime.destroy(spaceId, { keepData: false });
    expect(existsSync(disk)).toBe(false);
  }, 60_000);
});

// A VM data disk is a sparse file with a 0600 mode; neither exists on Windows, where VMs do not run.
describe.skipIf(process.platform === "win32")("growDataDisk", () => {
  it("makes a sparse disk of the quota, grows it, and refuses to shrink it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-disk-"));
    try {
      const path = join(dir, "data.img");
      growDataDisk(path, 2);
      const made = statSync(path);
      expect(made.size).toBe(2 * 2 ** 30);
      // Sparse: no blocks are written for the empty disk.
      expect(made.blocks * 512).toBeLessThan(1_000_000);
      growDataDisk(path, 4);
      expect(statSync(path).size).toBe(4 * 2 ** 30);
      expect(() => growDataDisk(path, 1)).toThrow(/cannot be lowered/);
      expect(statSync(path).size).toBe(4 * 2 ** 30);
      expect(statSync(path).mode & 0o077).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
