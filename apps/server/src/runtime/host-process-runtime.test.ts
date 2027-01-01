import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildGuestBinary, findGo } from "./guest-test-binary.js";
import { HostProcessRuntime } from "./host-process-runtime.js";
import type { ProcessOutput, RuntimeEvent, SpaceSpec } from "./types.js";

const go = findGo();
if (!go) {
  console.warn(
    "Skipping the guest agent integration tests: the Go toolchain was not found. Install Go (https://go.dev/dl/) to run them.",
  );
}

let work: string;
let binary: string;

beforeAll(() => {
  if (!go) return;
  work = mkdtempSync(join(tmpdir(), "tp-runtime-test-"));
  binary = buildGuestBinary(go, work);
}, 120_000);

afterAll(() => {
  // The agent binary is in this folder; Windows keeps it locked until the process has fully gone.
  if (work) rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const decoder = new TextDecoder();

/** Reads until the text contains `needle`, or the output ends. */
async function readUntil(output: ProcessOutput, needle: string): Promise<string> {
  let text = "";
  for await (const chunk of output) {
    text += decoder.decode(chunk);
    if (text.includes(needle)) break;
  }
  return text;
}

async function readAll(output: ProcessOutput): Promise<string> {
  let text = "";
  for await (const chunk of output) text += decoder.decode(chunk);
  return text;
}

async function eventually(what: string, cond: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function spec(spaceId: string, extra: Partial<SpaceSpec> = {}): SpaceSpec {
  return {
    spaceId,
    vcpus: 1,
    memoryMiB: 512,
    diskGiB: 1,
    imageVersion: "test",
    folders: [],
    network: { mode: "offline" },
    ...extra,
  };
}

/** These run /bin/sh scripts, signals and terminals, which a Windows host has none of (terminals: "not available on Windows yet"). */
const noPosixShell = process.platform === "win32";

const user = { user: "m-ada01", uid: 2001, displayName: "Ada Example" };

// Starting a real agent process takes a few seconds on a loaded Windows runner.
describe.skipIf(!go)("HostProcessRuntime with the real tp-guest", { timeout: 30_000 }, () => {
  const runtimes: HostProcessRuntime[] = [];
  const spaces: string[] = [];

  function make(options: Partial<ConstructorParameters<typeof HostProcessRuntime>[0]> = {}) {
    const base = mkdtempSync(join(work, "base-"));
    const runtime = new HostProcessRuntime({
      baseDir: base,
      guestBinary: binary,
      restartDelayMs: 50,
      ...options,
    });
    runtimes.push(runtime);
    return { runtime, base };
  }

  async function running(
    options: Partial<ConstructorParameters<typeof HostProcessRuntime>[0]> = {},
    id = "spc_test1",
  ) {
    const made = make(options);
    await made.runtime.ensure(spec(id));
    spaces.push(id);
    await made.runtime.start(id);
    const agent = made.runtime.agent(id);
    await agent.ensureUser(user);
    return { ...made, id, agent };
  }

  afterEach(async () => {
    for (const r of runtimes.splice(0)) {
      for (const id of spaces) {
        try {
          await r.destroy(id, { keepData: false });
        } catch {
          // not set up on this runtime
        }
      }
    }
    spaces.length = 0;
  }, 30_000);

  it("starts a space, reports it running, and answers hello", async () => {
    const { runtime, id, agent } = await running();
    expect(runtime.status(id)).toBe("running");
    expect(runtime.capabilities().vms).toBe(true);
    const hello = await agent.hello();
    expect(hello).toMatchObject({ protocol: 1, mode: "host", imageVersion: "test" });
    const metrics = runtime.metrics(id);
    expect(metrics.rssBytes).toBeGreaterThan(0);
  });

  it("reports status transitions through on('status')", async () => {
    const { runtime } = make();
    const seen: string[] = [];
    runtime.on("status", (e) => seen.push(e.status));
    await runtime.ensure(spec("spc_status"));
    spaces.push("spc_status");
    await runtime.start("spc_status");
    await runtime.stop("spc_status", { graceSeconds: 1 });
    expect(seen).toEqual(["starting", "running", "stopping", "stopped"]);
  });

  it.skipIf(noPosixShell)("runs echo and reads its output and exit", async () => {
    const { agent } = await running();
    const proc = await agent.startProcess({
      user: user.user,
      argv: ["/bin/sh", "-c", "echo hello; exit 3"],
      cwd: "/work",
    });
    expect(await readAll(proc.output)).toBe("hello\n");
    expect(await proc.exited).toEqual({ code: 3, signal: null });
    expect(proc.errors).not.toBeNull();
  });

  it.skipIf(noPosixShell)("keeps stderr out of stdout, with its own stream", async () => {
    const { agent } = await running();
    const proc = await agent.startProcess({
      user: user.user,
      argv: ["/bin/sh", "-c", "echo '{\"ok\":true}'; echo warning 1>&2"],
    });
    const [out, err] = await Promise.all([readAll(proc.output), readAll(proc.errors as ProcessOutput)]);
    expect(out).toBe('{"ok":true}\n');
    expect(err).toBe("warning\n");
    expect(proc.errors?.stream).not.toBe(proc.output.stream);
  });

  it.skipIf(noPosixShell)("gives a pty process a single stream", async () => {
    const { agent } = await running();
    const proc = await agent.startProcess({
      user: user.user,
      argv: ["/bin/sh", "-c", "echo out; echo err 1>&2"],
      pty: { cols: 80, rows: 24 },
    });
    expect(proc.errors).toBeNull();
    const text = await readAll(proc.output);
    expect(text).toContain("out");
    expect(text).toContain("err");
  });

  it.skipIf(noPosixShell)("closes the child's stdin on eof", async () => {
    const { agent } = await running();
    const proc = await agent.startProcess({
      user: user.user,
      argv: ["/bin/sh", "-c", "n=0; while read l; do n=$((n+1)); done; echo lines=$n"],
    });
    await agent.input(proc.procId, "a\nb\nc\n");
    await agent.input(proc.procId, "", { eof: true });
    expect(await readAll(proc.output)).toBe("lines=3\n");
    expect((await proc.exited)?.code).toBe(0);
  });

  it.skipIf(noPosixShell)(
    "carries a process's output across a dropped connection, with nothing missed or repeated",
    async () => {
      const { runtime, id, agent } = await running();
      const proc = await agent.startProcess({
        user: user.user,
        argv: ["/bin/sh", "-c", "echo one; sleep 0.4; echo two; sleep 0.4; echo three; sleep 30"],
      });
      const it = proc.output[Symbol.asyncIterator]();
      expect(decoder.decode((await it.next()).value)).toBe("one\n");
      // The connection drops while we wait for "two"; the same iteration goes on once the agent has redialled.
      const waiting = it.next();
      const changes: boolean[] = [];
      agent.onConnection((up) => changes.push(up));
      runtime.disconnectAgent(id);
      await expect.poll(() => changes[0]).toBe(false);
      // A request made while the agent redials waits for it instead of failing.
      await expect(agent.hello()).resolves.toMatchObject({ protocol: 1 });
      expect(agent.connected).toBe(true);

      let seen = decoder.decode((await waiting).value);
      while (!seen.includes("three")) {
        const next = await it.next();
        if (next.done) break;
        seen += decoder.decode(next.value);
      }
      expect(seen).toBe("two\nthree\n");
      await agent.signal(proc.procId, "SIGKILL");
      expect(await proc.exited).toEqual({ code: null, signal: "SIGKILL" });
    },
  );

  it.skipIf(noPosixShell)("removes a file-mode secret when the job's processes end", async () => {
    const { base, id, agent } = await running();
    const file = join(base, id, "home", user.user, ".api-key");
    await agent.fs.writeSecret({
      user: user.user,
      path: `/home/${user.user}/.api-key`,
      bytes: new TextEncoder().encode("example-secret"),
      removeWith: { jobId: "job_1" },
    });
    expect(readFileSync(file, "utf8")).toBe("example-secret");
    const proc = await agent.startProcess({
      user: user.user,
      jobId: "job_1",
      cwd: `/home/${user.user}`,
      argv: ["/bin/sh", "-c", "cat .api-key; sleep 0.3"],
    });
    expect(await readUntil(proc.output, "example-secret")).toContain("example-secret");
    expect(existsSync(file)).toBe(true);
    await proc.exited;
    await eventually("the secret to be removed", () => !existsSync(file));
  });

  it.skipIf(noPosixShell)("stop with a grace period kills a process that ignores SIGTERM", async () => {
    const { runtime, id, agent } = await running();
    const proc = await agent.startProcess({
      user: user.user,
      argv: ["/bin/sh", "-c", "trap '' TERM; echo ready; while true; do sleep 1; done"],
    });
    await readUntil(proc.output, "ready");
    const started = Date.now();
    await runtime.stop(id, { graceSeconds: 1 });
    expect(runtime.status(id)).toBe("stopped");
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    await eventually("the process to be gone", () => !isAlive(proc.pid));
  });

  it("detects a crashed agent, restarts it, and gives up after three crashes", {
    timeout: 30_000,
  }, async () => {
    const { runtime, id, agent } = await running();
    const events: RuntimeEvent[] = [];
    runtime.on("status", (e) => events.push(e));
    runtime.on("crash", (e) => events.push(e));

    const kill = () => {
      const pid = runtime.agentPid(id);
      if (!pid) throw new Error("no agent");
      process.kill(pid, "SIGKILL");
    };
    // A hello sent after the socket closes waits for the next connection. Check the disconnect itself.
    const connections: boolean[] = [];
    const detach = agent.onConnection((connected) => connections.push(connected));
    kill();
    await eventually("the crash to be noticed", () => events.some((e) => e.kind === "crash"));
    await eventually("a restart", () => runtime.status(id) === "running" && agent.connected);
    detach();
    expect(connections.slice(-2)).toEqual([false, true]);
    expect(events.map((e) => (e.kind === "status" ? e.status : e.kind))).toEqual([
      "crash",
      "restarting",
      "starting",
      "running",
    ]);
    expect(events.find((e) => e.kind === "status" && e.status === "restarting")).toMatchObject({
      reason: "crash",
    });
    await expect(agent.hello()).resolves.toMatchObject({ protocol: 1 });

    kill();
    await eventually(
      "the second crash to be noticed",
      () => events.filter((e) => e.kind === "crash").length === 2,
    );
    await eventually(
      "the second restart",
      () =>
        events.filter((e) => e.kind === "status" && e.status === "running").length === 2 && agent.connected,
    );
    kill();
    await eventually("giving up", () => runtime.status(id) === "crashed");
    const lastCrash = events.filter((e) => e.kind === "crash").at(-1);
    expect(lastCrash).toMatchObject({ crashesInWindow: 3, willRestart: false });
    await expect(agent.hello()).rejects.toMatchObject({ code: "space_offline" });
  });

  it("maps /space to the given folder and refuses paths that escape", async () => {
    const folder = mkdtempSync(join(work, "folder-"));
    const { runtime } = make();
    await runtime.ensure(spec("spc_folder", { folder }));
    spaces.push("spc_folder");
    await runtime.start("spc_folder");
    const agent = runtime.agent("spc_folder");
    await agent.ensureUser(user);
    await agent.fs.write(user.user, "/space/notes/a.md", new TextEncoder().encode("hi"), { makeDirs: true });
    expect(readFileSync(join(folder, "notes/a.md"), "utf8")).toBe("hi");
    for (const path of ["/etc/passwd", "/space/../../etc/passwd", "/work/../../x"]) {
      await expect(agent.fs.readFile(user.user, path)).rejects.toMatchObject({ code: "forbidden" });
    }
    await runtime.destroy("spc_folder", { keepData: false });
    // A person's own folder is never deleted with the space.
    expect(existsSync(join(folder, "notes/a.md"))).toBe(true);
  });

  it("moves files larger than one frame in several calls", async () => {
    const { agent } = await running();
    const big = new Uint8Array(1_300_000).map((_, i) => i % 251);
    await agent.fs.write(user.user, "/work/big.bin", big);
    const back = await agent.fs.readFile(user.user, "/work/big.bin");
    expect(Buffer.compare(Buffer.from(back), Buffer.from(big))).toBe(0);
    const [entry] = await agent.fs.list(user.user, "/work");
    expect(entry).toMatchObject({ name: "big.bin", size: 1_300_000 });
  });

  it("answers not_implemented methods with a clear error", async () => {
    const { agent } = await running();
    await expect(agent.applyEnvironment(["git"])).rejects.toMatchObject({ code: "unavailable" });
  });

  it("only installs harnesses inside a VM, and refuses a recipe it would not run anyway", async () => {
    const { agent } = await running();
    await expect(agent.installHarness({ id: "codex", kind: "remove" })).rejects.toMatchObject({
      code: "unavailable",
    });
    // A made-up recipe is refused as invalid input before the mode matters.
    await expect(
      agent.installHarness({ id: "x", kind: "sh" as unknown as "npm", package: "; rm -rf /" }),
    ).rejects.toBeDefined();
  });

  it("restarts on request and keeps the same client object", async () => {
    const { runtime, id, agent } = await running();
    await runtime.restart(id, "resources");
    expect(runtime.status(id)).toBe("running");
    expect(runtime.agent(id)).toBe(agent);
    await expect(agent.hello()).resolves.toBeDefined();
  });

  it("destroy removes the space's data unless asked to keep it", async () => {
    const { runtime, base, id } = await running();
    await runtime.destroy(id, { keepData: false });
    expect(existsSync(join(base, id))).toBe(false);
    // A destroyed space is simply unknown to the runtime again, which reads as stopped.
    expect(runtime.status(id)).toBe("stopped");
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
