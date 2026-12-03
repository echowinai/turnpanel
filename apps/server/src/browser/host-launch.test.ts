import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { explainChromiumFailure, HostChromiumBackend, linuxSandboxProblem } from "./backend.js";
import { CdpClient } from "./cdp.js";

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "tp-host-launch-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A stand-in for Chromium: a Node program that answers DevTools requests on fd 3 and 4 as Chromium does, after
 * whatever `prelude` says (print and exit, wait forever).
 */
function fakeChromium(dir: string, prelude: string): string {
  const path = join(dir, "fake-chromium");
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
${prelude}
const out = fs.createWriteStream(null, { fd: 4 });
let buf = "";
fs.createReadStream(null, { fd: 3 }).on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\\0")) >= 0) {
    const { id } = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    out.write(JSON.stringify({ id, result: { product: "HeadlessChrome/200.0.0.1", args } }) + "\\0");
  }
});
`,
  );
  chmodSync(path, 0o755);
  return path;
}

const unix = process.platform !== "win32";

describe("starting Chromium on the host", () => {
  it.skipIf(!unix)("is ready once Chromium answers on its pipe, and keeps the launch's output", async () => {
    const dir = scratch();
    const backend = new HostChromiumBackend({
      executable: async (progress) => {
        progress("Downloading the browser: 50%");
        return fakeChromium(dir, 'process.stderr.write("DevTools listening on pipe\\n");');
      },
      userDataDir: join(dir, "browser"),
      downloadRoot: join(dir, "work", "downloads"),
      logFile: join(dir, "browser.log"),
      sandboxCheck: () => null,
    });
    const notes: string[] = [];
    backend.onProgress((n) => notes.push(n));
    const { transport } = await backend.start();
    expect(notes).toEqual(["Downloading the browser: 50%"]);
    const cdp = new CdpClient(transport);
    const version = await cdp.send<{ product: string; args: string[] }>("Browser.getVersion");
    expect(version.product).toBe("HeadlessChrome/200.0.0.1");
    // Its own profile in the space's folder, headless, and no sandbox flag where the sandbox works.
    expect(version.args).toContain(`--user-data-dir=${join(dir, "browser")}`);
    expect(version.args).toContain("--headless=new");
    expect(version.args).toContain("--remote-debugging-pipe");
    expect(version.args).not.toContain("--no-sandbox");
    await backend.stop();
    const log = readFileSync(join(dir, "browser.log"), "utf8");
    expect(log).toContain("--remote-debugging-pipe");
    expect(log).toContain("DevTools listening on pipe");
  });

  it.skipIf(process.platform !== "linux")(
    "starts again without the sandbox when Chromium finds none, and remembers it",
    async () => {
      const dir = scratch();
      const logged: string[] = [];
      const executable = fakeChromium(
        dir,
        `if (!args.includes("--no-sandbox")) { process.stderr.write("[FATAL:zygote_host_impl_linux.cc(128)] No usable sandbox!\\n"); process.exit(1); }`,
      );
      const backend = new HostChromiumBackend({
        executable,
        userDataDir: join(dir, "browser"),
        downloadRoot: join(dir, "downloads"),
        sandboxCheck: () => null,
        log: (m) => logged.push(m),
      });
      const cdp = new CdpClient((await backend.start()).transport);
      expect((await cdp.send<{ args: string[] }>("Browser.getVersion")).args).toContain("--no-sandbox");
      expect(logged.join("\n")).toMatch(/No usable sandbox.*without one/);
      await backend.stop();
      const again = new CdpClient((await backend.start()).transport);
      expect((await again.send<{ args: string[] }>("Browser.getVersion")).args).toContain("--no-sandbox");
      await backend.stop();
    },
  );

  it.skipIf(!unix)("turns the sandbox off up front where this computer can't give it", async () => {
    const dir = scratch();
    const backend = new HostChromiumBackend({
      executable: fakeChromium(dir, ""),
      userDataDir: join(dir, "browser"),
      downloadRoot: join(dir, "downloads"),
      sandboxCheck: () => "AppArmor keeps programs from making the user namespaces Chromium's sandbox needs",
    });
    const cdp = new CdpClient((await backend.start()).transport);
    expect((await cdp.send<{ args: string[] }>("Browser.getVersion")).args).toContain("--no-sandbox");
    await backend.stop();
  });

  it.skipIf(!unix)("says what is missing when Chromium exits before it is ready", async () => {
    const dir = scratch();
    const backend = new HostChromiumBackend({
      executable: fakeChromium(
        dir,
        `process.stderr.write("chrome: error while loading shared libraries: libnss3.so: cannot open shared object file\\n"); process.exit(127);`,
      ),
      userDataDir: join(dir, "browser"),
      downloadRoot: join(dir, "downloads"),
      sandboxCheck: () => null,
    });
    await expect(backend.start()).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/system library libnss3\.so/),
    });
  });

  it.skipIf(!unix)("gives up on a Chromium that never answers, instead of waiting forever", async () => {
    const dir = scratch();
    const backend = new HostChromiumBackend({
      // A CommonJS program may return at the top: this one never reads its pipe.
      executable: fakeChromium(dir, "setInterval(() => {}, 1000); return;"),
      userDataDir: join(dir, "browser"),
      downloadRoot: join(dir, "downloads"),
      sandboxCheck: () => null,
      readyTimeoutMs: 300,
    });
    await expect(backend.start()).rejects.toThrow(/didn't answer on its DevTools pipe.*snap/);
  });

  it("says the configured program is gone", async () => {
    const dir = scratch();
    const backend = new HostChromiumBackend({
      executable: join(dir, "no-chromium-here"),
      userDataDir: join(dir, "browser"),
      downloadRoot: join(dir, "downloads"),
    });
    await expect(backend.start()).rejects.toThrow(/not found at .*no-chromium-here/);
  });
});

describe("why Chromium couldn't start", () => {
  const base = { executable: "/opt/chromium/chrome", stderr: "" };
  it("names the fix for each kind of failure", () => {
    expect(
      explainChromiumFailure({
        ...base,
        platform: "win32",
        spawnError: Object.assign(new Error("x"), { code: "EPERM" }),
      }),
    ).toMatch(/Defender or SmartScreen/);
    expect(
      explainChromiumFailure({
        ...base,
        platform: "darwin",
        spawnError: Object.assign(new Error("x"), { code: "EACCES" }),
      }),
    ).toMatch(/Privacy & Security/);
    expect(explainChromiumFailure({ ...base, platform: "darwin", signal: "SIGKILL" })).toMatch(/Gatekeeper/);
    expect(
      explainChromiumFailure({
        ...base,
        platform: "linux",
        stderr: "Running as root without --no-sandbox is not supported.",
      }),
    ).toMatch(/sandbox can't run/);
    expect(
      explainChromiumFailure({
        ...base,
        platform: "linux",
        stderr: "The profile appears to be in use by another Chromium process",
      }),
    ).toMatch(/Another Chromium is still using this space's browser profile/);
    expect(explainChromiumFailure({ ...base, platform: "linux", code: 3, stderr: "first\nsecond\n" })).toBe(
      "Chromium exited with code 3 before it was ready: first / second. Try again, or restart the browser.",
    );
  });
});

describe("whether Chromium's sandbox can run on Linux", () => {
  const files =
    (values: Record<string, string>) =>
    (path: string): string | undefined =>
      values[path];
  it("knows the cases where it can't", () => {
    expect(linuxSandboxProblem({ uid: 0, read: files({}), canUnshare: () => true })).toMatch(/root/);
    expect(
      linuxSandboxProblem({
        uid: 1000,
        read: files({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1" }),
        canUnshare: () => true,
      }),
    ).toMatch(/AppArmor/);
    expect(
      linuxSandboxProblem({
        uid: 1000,
        read: files({ "/proc/sys/kernel/unprivileged_userns_clone": "0" }),
        canUnshare: () => true,
      }),
    ).toMatch(/unprivileged_userns_clone/);
    expect(linuxSandboxProblem({ uid: 1000, read: files({}), canUnshare: () => false })).toMatch(/container/);
  });
  it("keeps the sandbox where user namespaces work, or where it can't tell", () => {
    expect(linuxSandboxProblem({ uid: 1000, read: files({}), canUnshare: () => true })).toBeNull();
    expect(linuxSandboxProblem({ uid: 1000, read: files({}), canUnshare: () => undefined })).toBeNull();
  });
});
