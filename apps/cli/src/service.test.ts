import { describe, expect, it } from "vitest";
import { runService, type ServiceAction, type ServiceDeps } from "./service.js";

function fake(over: Partial<ServiceDeps> & { files?: string[]; failOn?: string } = {}) {
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const files = new Set(over.files ?? []);
  const deps: ServiceDeps = {
    platform: "linux",
    isRoot: true,
    home: "/home/ada",
    exists: (p) => files.has(p),
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    run: async (c, a) => {
      const line = [c, ...a].join(" ");
      calls.push(line);
      if (over.failOn && line.includes(over.failOn))
        return { code: 5, stdout: "", stderr: "Access is denied." };
      return { code: 0, stdout: "", stderr: "" };
    },
    ...over,
  };
  return { deps, calls, out: () => out.join(""), err: () => err.join("") };
}

const SYS = "/etc/systemd/system/turnpanel.service";
const WEB = "/etc/systemd/system/turnpanel-web.service";
const USER = "/home/ada/.config/systemd/user/turnpanel.service";

describe("linux system install", () => {
  it("starts and stops both units when the web unit exists", async () => {
    const f = fake({ files: [SYS, WEB] });
    expect(await runService("start", f.deps)).toBe(0);
    expect(await runService("stop", f.deps)).toBe(0);
    expect(f.calls).toEqual([
      "systemctl start turnpanel.service turnpanel-web.service",
      "systemctl stop turnpanel.service turnpanel-web.service",
    ]);
    expect(f.out()).toContain("Started TurnPanel's background service.");
  });

  it("leaves the web unit out when it isn't installed", async () => {
    const f = fake({ files: [SYS] });
    await runService("start", f.deps);
    expect(f.calls).toEqual(["systemctl start turnpanel.service"]);
  });

  it("install enables and starts the units", async () => {
    const f = fake({ files: [SYS, WEB] });
    expect(await runService("install", f.deps)).toBe(0);
    expect(f.calls).toEqual(["systemctl enable --now turnpanel.service turnpanel-web.service"]);
  });

  it("uninstall disables, removes the unit files, reloads, and says what is kept", async () => {
    const f = fake({ files: [SYS, WEB] });
    expect(await runService("uninstall", f.deps)).toBe(0);
    expect(f.calls).toEqual([
      "systemctl disable --now turnpanel.service turnpanel-web.service",
      `rm -f ${SYS} ${WEB}`,
      "systemctl daemon-reload",
    ]);
    expect(f.out()).toContain("/opt/turnpanel");
    expect(f.out()).toContain("/var/lib/turnpanel");
    expect(f.out()).toContain("install.sh --uninstall --system");
  });

  it("refuses without root and runs nothing", async () => {
    const f = fake({ files: [SYS], isRoot: false });
    expect(await runService("stop", f.deps)).toBe(1);
    expect(f.calls).toEqual([]);
    expect(f.err()).toContain("sudo turnpanel service stop");
  });

  it("reports a failing command with its output", async () => {
    const f = fake({ files: [SYS], failOn: "stop" });
    expect(await runService("stop", f.deps)).toBe(1);
    expect(f.err()).toContain("Access is denied.");
  });
});

describe("linux user install", () => {
  it("uses systemctl --user without root", async () => {
    const f = fake({ files: [USER], isRoot: false });
    expect(await runService("start", f.deps)).toBe(0);
    expect(f.calls).toEqual(["systemctl --user start turnpanel.service"]);
  });

  it("uninstall removes only the user unit", async () => {
    const f = fake({ files: [USER], isRoot: false });
    await runService("uninstall", f.deps);
    expect(f.calls).toEqual([
      "systemctl --user disable --now turnpanel.service",
      `rm -f ${USER}`,
      "systemctl --user daemon-reload",
    ]);
  });

  it("prefers the system unit when both exist", async () => {
    const f = fake({ files: [SYS, USER] });
    await runService("start", f.deps);
    expect(f.calls).toEqual(["systemctl start turnpanel.service"]);
  });
});

describe("linux with no unit", () => {
  it("install points at install.sh", async () => {
    const f = fake();
    expect(await runService("install", f.deps)).toBe(1);
    expect(f.err()).toContain("install.sh");
    expect(f.err()).toContain("docs/self-hosting.md");
    expect(f.calls).toEqual([]);
  });

  it.each<ServiceAction>(["uninstall", "start", "stop"])("%s says nothing is installed", async (a) => {
    const f = fake();
    expect(await runService(a, f.deps)).toBe(1);
    expect(f.err()).toContain("No TurnPanel background service is installed");
  });
});

describe("other systems", () => {
  it.each(["darwin", "win32"] as const)("%s has no background service to manage", async (platform) => {
    const f = fake({ platform });
    expect(await runService("install", f.deps)).toBe(1);
    expect(f.err()).toContain("for Linux servers");
    expect(f.calls).toEqual([]);
  });
});
