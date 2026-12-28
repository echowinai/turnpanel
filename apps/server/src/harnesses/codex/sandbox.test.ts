import { describe, expect, it, vi } from "vitest";
import { FakeLauncher } from "../fake-process.js";
import type { JobLaunch } from "../types.js";
import { errnoOf, NAMESPACE_PROBE, parseDiagnostics, requireCodexSandbox } from "./sandbox.js";

type Attempt = { code: number | null; stderr?: string } | "throw";

const REFUSED = (message: string) =>
  [
    "/proc/sys/user/max_user_namespaces=15000",
    "/proc/sys/kernel/apparmor_restrict_unprivileged_userns=missing",
    "uptime=12.5",
    "user_namespaces_seen=3",
    "Seccomp=0",
    `unshare=unshare: unshare(0x10000000): ${message}`,
  ].join("\n");

function job(runtime: "container" | "vm" | "host", ...attempts: Attempt[]): JobLaunch {
  const launcher = new FakeLauncher();
  let n = 0;
  const next = () => attempts[Math.min(n++, attempts.length - 1)] ?? { code: 0 };
  const start = launcher.start.bind(launcher);
  launcher.start = async (opts) => {
    const attempt = next();
    if (attempt === "throw") throw new Error("The space's agent is reconnecting.");
    launcher.prepare = (p) => {
      if (attempt.stderr) p.emitStderr(attempt.stderr);
      p.exit(attempt.code);
    };
    return start(opts);
  };
  return {
    spaceRuntime: runtime,
    spaceImage: "2026.11.20",
    spaceId: "spc_test",
    jobId: "job_test",
    user: "m-sam",
    workdir: "/work",
    home: "/home/m-sam",
    permissionMode: "untrusted",
    env: {},
    files: [],
    mcp: { url: "http://localhost/mcp", token: "test" },
    launcher,
  };
}

const quick = { wait: async () => {}, log: () => {} };

describe("Codex sandbox startup", () => {
  it.each(["container", "vm"] as const)(
    "retains the inner sandbox when namespaces work in a %s",
    async (runtime) => {
      const launch = job(runtime, { code: 0 });
      await expect(requireCodexSandbox(launch, quick)).resolves.toBeUndefined();
      const starts = (launch.launcher as FakeLauncher).starts;
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ user: "m-sam", argv: ["/bin/sh", "-c", NAMESPACE_PROBE], env: {} });
    },
  );

  it.each(["untrusted", "on-request"])(
    "checks the installed host sandbox anew for %s",
    async (permissionMode) => {
      const launch = job("host", { code: 0 }, { code: 1, stderr: REFUSED("Operation not permitted") });
      launch.permissionMode = permissionMode;
      launch.env = { TURNPANEL_TOKEN: "fictional" };
      const executable = "/test install/node_modules/.bin/codex";
      await requireCodexSandbox(launch, { ...quick, executable });
      await expect(requireCodexSandbox(launch, { ...quick, executable })).rejects.toMatchObject({
        details: { reason: "host_sandbox_unavailable", errno: "EPERM" },
      });
      const starts = (launch.launcher as FakeLauncher).starts;
      expect(starts).toHaveLength(2);
      expect(starts[0]?.argv.slice(-2)).toEqual([
        executable,
        permissionMode === "untrusted" ? "read-only" : "workspace-write",
      ]);
      expect(starts[0]?.env).toEqual({ HOME: launch.home });
      expect(starts[0]?.jobId).toBeUndefined();
    },
  );

  it("doesn't run the probe as one of the job's processes", async () => {
    // The job's last process ending removes its file secrets and egress bindings, before the harness starts.
    const launch = job("vm", { code: 0 });
    await requireCodexSandbox(launch, quick);
    expect((launch.launcher as FakeLauncher).starts[0]?.jobId).toBeUndefined();
  });

  it("refuses a container at once, saying containers never allow the namespace", async () => {
    const launch = job("container", { code: 1, stderr: REFUSED("Operation not permitted") });
    await expect(requireCodexSandbox(launch, quick)).rejects.toMatchObject({
      message: expect.stringContaining("this space is a container"),
      details: { reason: "space_sandbox_unavailable", errno: "EPERM" },
    });
    expect((launch.launcher as FakeLauncher).starts).toHaveLength(1);
  });

  it("refuses a VM whose namespaces are blocked, naming the errno", async () => {
    await expect(
      requireCodexSandbox(job("vm", { code: 1, stderr: REFUSED("Operation not permitted") }), quick),
    ).rejects.toMatchObject({
      message: "Codex could not create the user namespace its sandbox needs in this space (EPERM).",
      details: { reason: "space_sandbox_unavailable", errno: "EPERM" },
    });
  });

  it("logs the real cause: errno, limits, namespaces in use, uptime and image", async () => {
    const log = vi.fn();
    await requireCodexSandbox(job("vm", { code: 1, stderr: REFUSED("Operation not permitted") }), {
      wait: async () => {},
      log,
    }).catch(() => {});
    expect(log).toHaveBeenCalledWith("Codex sandbox unavailable", {
      spaceId: "spc_test",
      jobId: "job_test",
      runtime: "vm",
      image: "2026.11.20",
      outcome: "refused",
      errno: "EPERM",
      attempts: 1,
      diagnostics: expect.objectContaining({
        "/proc/sys/user/max_user_namespaces": "15000",
        uptime: "12.5",
        user_namespaces_seen: "3",
        Seccomp: "0",
        unshare: "unshare: unshare(0x10000000): Operation not permitted",
      }),
    });
  });

  it.each(["No space left on device", "Cannot allocate memory", "Resource temporarily unavailable"])(
    "asks again when the namespace limit or memory runs short for a moment (%s)",
    async (message) => {
      const wait = vi.fn(async () => {});
      const launch = job("vm", { code: 1, stderr: REFUSED(message) }, { code: 0 });
      await expect(requireCodexSandbox(launch, { wait, log: () => {} })).resolves.toBeUndefined();
      expect((launch.launcher as FakeLauncher).starts).toHaveLength(2);
      expect(wait).toHaveBeenCalledTimes(1);
    },
  );

  it("gives up after a few tries when the limit stays reached", async () => {
    const launch = job("vm", { code: 1, stderr: REFUSED("No space left on device") });
    await expect(requireCodexSandbox(launch, quick)).rejects.toMatchObject({
      details: { reason: "space_sandbox_unavailable", errno: "ENOSPC" },
    });
    expect((launch.launcher as FakeLauncher).starts).toHaveLength(3);
  });

  it("does not remove the inner sandbox on Computer", async () => {
    if (process.platform === "win32") return;
    await expect(
      requireCodexSandbox(job("host", { code: 1, stderr: REFUSED("Operation not permitted") }), quick),
    ).rejects.toMatchObject({ details: { reason: "host_sandbox_unavailable" } });
  });

  it("does not fall back for a non-Linux sandbox", async () => {
    await expect(requireCodexSandbox(job("host", { code: 42 }), quick)).resolves.toBeUndefined();
  });

  it("starts once a probe that couldn't start works on the next try (a space just resumed)", async () => {
    const launch = job("vm", "throw", { code: 0 });
    await expect(requireCodexSandbox(launch, quick)).resolves.toBeUndefined();
  });

  it("says the check failed, not that the sandbox is unavailable, when the probe never runs", async () => {
    const launch = job("vm", "throw");
    await expect(requireCodexSandbox(launch, quick)).rejects.toMatchObject({
      message: expect.stringContaining("Couldn't check whether Codex's sandbox can run"),
      details: { reason: "sandbox_check_failed" },
    });
  });
});

describe("the probe's report", () => {
  it("reads its key=value lines", () => {
    expect(parseDiagnostics("a=1\nnot a line\n/proc/x=y=z\n")).toEqual({ a: "1", "/proc/x": "y=z" });
  });

  it("names the errno unshare printed", () => {
    expect(errnoOf("unshare: unshare(0x10000000): Operation not permitted")).toBe("EPERM");
    expect(errnoOf("unshare: unshare(0x10000000): No space left on device")).toBe("ENOSPC");
    expect(errnoOf("something else")).toBeUndefined();
  });
});
