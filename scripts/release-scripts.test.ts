import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script with no types
import { releaseOverlay } from "../apps/desktop/scripts/prepare-release-config.mjs";
import { loadNodeSecretKey } from "../apps/server/src/secrets/node-key.js";
// @ts-expect-error a plain script with no types
import {
  checkDeployed,
  deployLocalVoice,
  pruneDeployed,
  RUNTIME_FILES,
} from "../packaging/scripts/deploy-app.mjs";
// @ts-expect-error a plain script with no types
import { PINS } from "../packaging/scripts/stage-macos.mjs";
// @ts-expect-error a plain script with no types
import { stampVersion } from "./stamp-version.mjs";
// @ts-expect-error a plain script with no types
import { buildChannelManifest } from "./write-channel-manifest.mjs";

describe("deploy-app", () => {
  it("ships a runnable local launcher without a prepared environment or model downloads", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-voice-deploy-"));
    try {
      deployLocalVoice(dir);
      const worker = join(dir, "server/local-voice");
      expect(statSync(join(worker, "setup.sh")).mode & 0o111).toBeTruthy();
      expect(statSync(join(worker, "run.sh")).mode & 0o111).toBeTruthy();
      const files = readdirSync(worker);
      expect(files).toEqual(
        expect.arrayContaining([
          "catalogue.mjs",
          "bundle.sh",
          "platform.sh",
          "NOTICE",
          "package.json",
          "package-lock.json",
          "worker.mjs",
          "readiness.mjs",
          "protocol.mjs",
          "parakeet.mjs",
          "speech-detector.mjs",
          "soprano.mjs",
          "soprano-text.mjs",
          "speech-guard.mjs",
          "timeline.mjs",
          "installed.test.mjs",
          "protocol.test.mjs",
          "parakeet.test.mjs",
          "setup.test.mjs",
          "soprano.test.mjs",
          "speech-guard.test.mjs",
        ]),
      );
      expect(files.some((name) => name.endsWith(".py"))).toBe(false);
      expect(files.every((name) => statSync(join(worker, name)).isFile() && !name.endsWith(".npz"))).toBe(
        true,
      );
      expect(files.filter((name) => name.startsWith(".") || name === "weights")).toEqual([]);
      expect(() => execFileSync(join(worker, "run.sh"), ["--check"], { stdio: "pipe" })).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails a deploy that is missing what the server loads at runtime, such as pi and its extension", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-deploy-"));
    try {
      expect(() => checkDeployed(dir)).toThrow(
        /pi-coding-agent.*pi-extension.*dependencies, not devDependencies/s,
      );
      for (const f of RUNTIME_FILES) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), "");
      }
      expect(() => checkDeployed(dir)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes types and source maps, leaving pi and TurnPanel's own packages whole", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-prune-"));
    const store = ".pnpm/zod@4/node_modules/zod";
    const pi = ".pnpm/pi@1/node_modules/@earendil-works/pi-coding-agent";
    const ours = ".pnpm/@turnpanel+app-sdk@file/node_modules/@turnpanel/app-sdk";
    const files = [
      `${store}/index.js`,
      `${store}/index.d.ts`,
      `${store}/index.d.cts`,
      `${store}/index.js.map`,
      `${store}/README.md`,
      `${pi}/dist/index.d.ts`,
      `${pi}/README.md`,
      `${ours}/dist/index.d.ts`,
      `${ours}/dist/index.js.map`,
    ];
    try {
      for (const f of files) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), "");
      }
      pruneDeployed(dir, { platform: "linux", arch: "x64" });
      const left = files.filter((f) => existsSync(join(dir, f)));
      expect(left).toEqual([
        `${store}/index.js`,
        `${store}/README.md`,
        `${pi}/dist/index.d.ts`,
        `${pi}/README.md`,
        `${ours}/dist/index.d.ts`,
        `${ours}/dist/index.js.map`,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stamp-version", () => {
  it("sets the version and keeps the rest of package.json", () => {
    const text = `${JSON.stringify({ name: "@turnpanel/server", version: "0.0.0", type: "module" }, null, 2)}\n`;
    const out = JSON.parse(stampVersion(text, "0.0.0-nightly.42"));
    expect(out).toEqual({ name: "@turnpanel/server", version: "0.0.0-nightly.42", type: "module" });
  });

  it("refuses a version that isn't semver", () => {
    expect(() => stampVersion("{}", "nightly")).toThrow(/not a semantic version/);
  });
});

// A stand-in systemctl and a folder in place of cgroupfs: what the script writes, and what it asks systemd, in order.
describe.skipIf(process.platform === "win32")("turnpanel-restart", () => {
  function run(firstStartFails: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "tp-restart-"));
    const cg = join(dir, "fs", "system.slice", "turnpanel.service");
    mkdirSync(join(cg, "spaces", "spc_a"), { recursive: true });
    for (const d of [cg, join(cg, "spaces")])
      writeFileSync(join(d, "cgroup.subtree_control"), "cpu memory pids\n");
    // Nothing left once the old run is ended, so the wait after a kill ends at once.
    writeFileSync(join(cg, "cgroup.events"), "populated 0\n");
    writeFileSync(join(cg, "cgroup.kill"), "");
    const log = join(dir, "log");
    // The start fails until the old run is ended, when asked to: the service's cgroup still busy.
    writeFileSync(
      join(dir, "systemctl"),
      `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1" in\n  show) echo /system.slice/turnpanel.service ;;\n  start) [ "$(cat "${cg}/cgroup.kill")" = 1 ] && exit 0; exit ${firstStartFails ? 1 : 0} ;;\nesac\n`,
    );
    chmodSync(join(dir, "systemctl"), 0o755);
    execFileSync("bash", ["packaging/linux/turnpanel-restart"], {
      env: { PATH: `${dir}:${process.env.PATH}`, TURNPANEL_CGROUP_FS: join(dir, "fs") },
      stdio: "pipe",
    });
    const read = (f: string) => readFileSync(f, "utf8").trim();
    const out = {
      calls: read(log).split("\n"),
      spaces: read(join(cg, "spaces", "cgroup.subtree_control")),
      service: read(join(cg, "cgroup.subtree_control")),
      killed: read(join(cg, "cgroup.kill")) === "1",
    };
    rmSync(dir, { recursive: true, force: true });
    return out;
  }

  it("turns the controllers off, spaces first, and starts the server beside the running spaces", () => {
    expect(run(false)).toEqual({
      calls: [
        "show -P ControlGroup turnpanel.service",
        "stop turnpanel.service",
        "reset-failed turnpanel.service",
        "start turnpanel.service",
      ],
      spaces: "-cpu -memory -pids",
      service: "-cpu -memory -pids",
      killed: false,
    });
  });

  it("ends the old run and starts the server clean when it still can't start", () => {
    const out = run(true);
    expect(out.killed).toBe(true);
    expect(out.calls.slice(-2)).toEqual(["reset-failed turnpanel.service", "start turnpanel.service"]);
  });
});

// TurnPanel's kernel patches (packaging/libkrunfw/README.md): which ones a libkrunfw checkout gets, and that every
// build of libkrunfw TurnPanel ships goes through the script that adds them.
describe.skipIf(process.platform === "win32")("build-libkrunfw", () => {
  const patchDir = "packaging/libkrunfw/patches";
  const cvePatch = "0900-ipv4-free-inet_opt-and-ireq_opt-after-an-RCU-grace-period.patch";
  const marker = "0999-turnpanel-localversion.patch";

  function prepare(kernel: string) {
    const dir = mkdtempSync(join(tmpdir(), "tp-krunfw-"));
    try {
      mkdirSync(join(dir, "patches"));
      writeFileSync(join(dir, "patches", "0001-libkrunfw-own.patch"), "");
      writeFileSync(join(dir, "Makefile"), `KERNEL_VERSION = linux-${kernel}\nFULL_VERSION = 5.6.2\n`);
      try {
        execFileSync("bash", ["packaging/scripts/build-libkrunfw.sh", "prepare", dir], { stdio: "pipe" });
      } catch (err) {
        return { error: String((err as { stderr?: Buffer }).stderr ?? err) };
      }
      return { patches: readdirSync(join(dir, "patches")).sort() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("adds the CVE-2026-98432 fix to libkrunfw 5.6.2's kernel, 6.12.109, and marks the kernel release", () => {
    expect(prepare("6.12.109")).toEqual({ patches: ["0001-libkrunfw-own.patch", cvePatch, marker] });
  });

  it("leaves the fix out once libkrunfw's kernel has it", () => {
    expect(prepare("6.12.113")).toEqual({ patches: ["0001-libkrunfw-own.patch", marker] });
    expect(prepare("6.18.60")).toEqual({ patches: ["0001-libkrunfw-own.patch", marker] });
  });

  it("stops when libkrunfw moves to a kernel series nobody has checked for the fix", () => {
    expect(prepare("6.15.4").error).toMatch(/names no fix for Linux 6\.15/);
  });

  function check(release: string) {
    try {
      const out = execFileSync("bash", ["packaging/scripts/build-libkrunfw.sh", "check", release], {
        stdio: "pipe",
      });
      return { ok: true, out: String(out) };
    } catch (err) {
      const e = err as { stdout?: Buffer; stderr?: Buffer };
      return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  }

  // Ticket #110: a space VM reported a plain 6.12.109, the libkrunfw kernel built without the fix.
  it("flags a running kernel without the CVE-2026-98432 fix, as a space on an unpatched libkrunfw reports", () => {
    const plain = check("6.12.109");
    expect(plain.ok).toBe(false);
    expect(plain.out).toMatch(/^MISSING CVE-2026-98432: 6\.12\.109 .*-tp1/m);
    expect(check("6.12.109-tp0").ok).toBe(false);
  });

  it("accepts a running kernel with TurnPanel's patches or the upstream fix", () => {
    expect(check("6.12.109-tp1")).toMatchObject({
      ok: true,
      out: expect.stringMatching(/^fixed CVE-2026-98432: .*-tp1/m),
    });
    expect(check("6.12.109-tp2").ok).toBe(true);
    expect(check("6.12.113")).toMatchObject({ ok: true, out: expect.stringContaining("fixed in 6.12.113") });
    expect(check("7.3.1").ok).toBe(true);
  });

  it("does not guess about a kernel series the fix does not name", () => {
    expect(check("6.15.4")).toMatchObject({
      ok: false,
      out: expect.stringMatching(/^unknown CVE-2026-98432/m),
    });
    expect(check("not-a-kernel").ok).toBe(false);
  });

  it("carries the upstream fix: both options frees wait for an RCU grace period", () => {
    const patch = readFileSync(join(patchDir, cvePatch), "utf8");
    expect(patch).toMatch(/^CVE: CVE-2026-98432$/m);
    expect(patch).toMatch(/^Fixed-in: .*\b6\.12\.113\b/m);
    expect(patch).toContain("+++ b/net/ipv4/af_inet.c");
    expect(patch).toContain("+\tkfree_rcu(rcu_dereference_protected(inet->inet_opt, 1), rcu);");
    expect(patch).toContain("+++ b/net/ipv4/tcp_ipv4.c");
    expect(patch).toContain("+\tkfree_rcu(rcu_dereference_protected(inet_rsk(req)->ireq_opt, 1), rcu);");
    expect(readFileSync(join(patchDir, marker), "utf8")).toMatch(/^\+-tp\d+$/m);
  });

  it("is how the Docker image, the Mac app and the sources bundle get libkrunfw", () => {
    const docker = readFileSync("packaging/docker/Dockerfile", "utf8");
    expect(docker).toMatch(/build-libkrunfw\.sh install v\$\{LIBKRUNFW_VERSION\} \/opt\/krun/);
    expect(docker).not.toMatch(/github\.com\/containers\/libkrunfw/);
    expect(readFileSync("packaging/scripts/build-macos-tarball.mjs", "utf8")).toContain("dist/libkrunfw/lib");
    const pinned = docker.match(/ARG LIBKRUNFW_VERSION=(\S+)/)?.[1];
    const krun = readFileSync("packaging/scripts/install-krun-macos.sh", "utf8");
    expect(krun.match(/^LIBKRUNFW_VERSION=(\S+)/m)?.[1]).toBe(pinned);
    expect(readFileSync("packaging/scripts/sources-bundle.sh", "utf8")).toContain(
      'build-libkrunfw.sh" prepare',
    );
  });
});

// Ticket #136: homebrew-core gained a libkrunfw, the tap's libkrun names it bare, and Homebrew poured core's one and
// then refused the tap's ("Bottle destination already exists"), failing every Mac release.
describe.skipIf(process.platform === "win32")("install-krun-macos", () => {
  const script = "packaging/scripts/install-krun-macos.sh";
  // The tap's libkrun.rb at the pinned commit, as far as its dependencies go.
  const libkrun = `class Libkrun < Formula
  depends_on "lld" => :build
  depends_on "rust" => :build
  depends_on arch: :arm64
  depends_on "dtc"
  depends_on "libepoxy"
  depends_on "libkrunfw"
  depends_on "virglrenderer-krun"
  depends_on "xz"
end
`;

  function qualify(formulae: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), "tp-krun-tap-"));
    try {
      mkdirSync(join(dir, "Formula"));
      for (const [name, body] of Object.entries(formulae))
        writeFileSync(join(dir, "Formula", `${name}.rb`), body);
      try {
        execFileSync("bash", [script, "qualify", dir], { stdio: "pipe" });
      } catch (err) {
        return { error: String((err as { stderr?: Buffer }).stderr ?? err) };
      }
      return {
        files: Object.fromEntries(
          readdirSync(join(dir, "Formula")).map((f) => [f, readFileSync(join(dir, "Formula", f), "utf8")]),
        ),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("names the tap in libkrun's dependencies on its siblings and leaves homebrew-core's alone", () => {
    const out = qualify({
      libkrun,
      libkrunfw: "class Libkrunfw < Formula\nend\n",
      "virglrenderer-krun": 'class VirglrendererKrun < Formula\n  depends_on "libepoxy"\nend\n',
      gvproxy: 'class Gvproxy < Formula\n  depends_on "go" => :build\nend\n',
    });
    const deps = (f: string) =>
      [...(out.files?.[f] ?? "").matchAll(/depends_on "([^"]+)"/g)].map((m) => m[1]);
    expect(deps("libkrun.rb")).toEqual([
      "lld",
      "rust",
      "dtc",
      "libepoxy",
      "slp/krun/libkrunfw",
      "slp/krun/virglrenderer-krun",
      "xz",
    ]);
    expect(deps("virglrenderer-krun.rb")).toEqual(["libepoxy"]);
    expect(deps("gvproxy.rb")).toEqual(["go"]);
    expect(Object.keys(out.files ?? {}).sort()).toEqual([
      "gvproxy.rb",
      "libkrun.rb",
      "libkrunfw.rb",
      "virglrenderer-krun.rb",
    ]);
  });

  it("leaves an already qualified tap as it is", () => {
    const once = qualify({ libkrun, libkrunfw: "", "virglrenderer-krun": "" }).files?.["libkrun.rb"] ?? "";
    expect(once).toContain('depends_on "slp/krun/libkrunfw"');
    const twice = qualify({ libkrun: once, libkrunfw: "", "virglrenderer-krun": "" }).files?.["libkrun.rb"];
    expect(twice).toBe(once);
  });

  it("stops when the tap's libkrun no longer depends on libkrunfw by that name", () => {
    const out = qualify({ libkrun: libkrun.replace('"libkrunfw"', '"libkrunfw-efi"'), libkrunfw: "" });
    expect(out.error).toMatch(/no longer depends on libkrunfw/);
  });

  it("keeps libkrun, libkrunfw and gvproxy at the Dockerfile's versions", () => {
    const docker = readFileSync("packaging/docker/Dockerfile", "utf8");
    const krun = readFileSync(script, "utf8");
    for (const name of ["LIBKRUN_VERSION", "LIBKRUNFW_VERSION", "GVPROXY_VERSION"]) {
      const want = docker.match(new RegExp(`^ARG ${name}=(\\S+)`, "m"))?.[1];
      expect(want, name).toBeTruthy();
      expect(krun.match(new RegExp(`^${name}=(\\S+)`, "m"))?.[1], name).toBe(want);
    }
  });

  it("installs libkrun in macOS CI through the shared script", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(workflow).toContain("run: packaging/scripts/install-krun-macos.sh");
    expect(workflow).not.toMatch(/brew install/);
  });
});

describe("Node.js pins", () => {
  // 24.22.1 is the security release with the Brotli decoder fix (CVE-2026-111497). The desktop app runs its server
  // on the staged Node, CI and releases build the CLI's single executable from the runner's Node.
  const floor = [24, 22, 1];
  const atLeastFloor = (v: string) => {
    const parts = v.split(".").map(Number);
    expect(parts, v).toHaveLength(3);
    const i = parts.findIndex((p, n) => p !== floor[n]);
    return i === -1 || (parts[i] as number) > (floor[i] as number);
  };
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");

  it("stages a desktop Node with the Brotli fix", () => {
    expect(atLeastFloor(PINS.node.version), PINS.node.version).toBe(true);
  });

  it("sets up a Node with the Brotli fix in every workflow", () => {
    const dir = join(root, ".github/workflows");
    const versions = readdirSync(dir).flatMap((f) =>
      [...readFileSync(join(dir, f), "utf8").matchAll(/node-version:\s*["']?([\d.]+)/g)].map(
        (m) => m[1] as string,
      ),
    );
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) expect(atLeastFloor(v), v).toBe(true);
  });

  it("asks for a Node with the Brotli fix in package.json engines", () => {
    const engines = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).engines.node as string;
    expect(atLeastFloor(engines.replace(/^>=/, "")), engines).toBe(true);
  });
});

describe("Mac installer secret key", () => {
  it("creates a server-readable key outside data and preserves it on updates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-mac-key-"));
    try {
      const installer = readFileSync("packaging/macos/install.sh", "utf8");
      const script = installer.split("<<'JS'\n")[1]?.split("\nJS")[0];
      expect(script).toBeDefined();
      const keyFile = join(dir, "secret.key");
      const create = () =>
        execFileSync(process.execPath, ["--input-type=module", "-", keyFile], { input: script });
      create();
      const before = readFileSync(keyFile, "utf8");
      const loaded = await loadNodeSecretKey({
        keyFile,
        dataDir: join(dir, "data"),
        platform: "darwin",
        run: async () => {
          throw new Error("The installer key must bypass keychain access");
        },
      });
      expect(loaded.key).toHaveLength(32);
      expect(loaded.source).toBe("key-file");
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
      create();
      expect(readFileSync(keyFile, "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("prepare-release-config", () => {
  const ok = {
    releasesBase: "https://releases.example.org/v2/",
    version: "1.2.3-beta.1",
    channel: "beta",
    pubkey: " KEY \n",
  };

  it("derives the updater endpoint from the releases base and the channel", () => {
    const overlay = releaseOverlay(ok);
    expect(overlay.plugins.updater).toEqual({
      pubkey: "KEY",
      endpoints: ["https://releases.example.org/v2/desktop/beta.json"],
    });
    expect(overlay.version).toBe("1.2.3-beta.1");
    expect(overlay.bundle.createUpdaterArtifacts).toBe(true);
  });

  it("writes only the version for a build without the updater", () => {
    expect(releaseOverlay({ ...ok, releasesBase: "", pubkey: "", updater: false })).toEqual({
      version: "1.2.3-beta.1",
    });
  });

  it("sets the Windows installer's compression only when asked", () => {
    expect(releaseOverlay(ok).bundle.windows).toBeUndefined();
    expect(releaseOverlay({ ...ok, nsisCompression: "zlib" }).bundle).toEqual({
      createUpdaterArtifacts: true,
      windows: { nsis: { compression: "zlib" } },
    });
    expect(releaseOverlay({ ...ok, updater: false, nsisCompression: "zlib" })).toEqual({
      version: "1.2.3-beta.1",
      bundle: { windows: { nsis: { compression: "zlib" } } },
    });
    expect(() => releaseOverlay({ ...ok, nsisCompression: "zip" })).toThrow(/nsis-compression/);
  });

  it("refuses a missing base, key, bad channel or a version that isn't semver", () => {
    expect(() => releaseOverlay({ ...ok, releasesBase: "" })).toThrow(/releases-base/);
    expect(() => releaseOverlay({ ...ok, releasesBase: "http://x.example.org" })).toThrow(/https/);
    expect(() => releaseOverlay({ ...ok, pubkey: "" })).toThrow(/public key/);
    expect(() => releaseOverlay({ ...ok, channel: "weekly" })).toThrow(/channel/);
    expect(() => releaseOverlay({ ...ok, version: "v1" })).toThrow(/semantic/);
  });
});

describe("write-channel-manifest", () => {
  const files = new Set<string>();
  const sigs: Record<string, string> = {};
  const v = "1.2.3";
  for (const f of [
    `TurnPanel_${v}_aarch64.app.tar.gz`,
    `TurnPanel_${v}_x64-setup.exe`,
    `TurnPanel_${v}_amd64.AppImage`,
    `TurnPanel_${v}_aarch64.AppImage`,
  ]) {
    files.add(`d/${f}`);
    files.add(`d/${f}.sig`);
    sigs[`d/${f}.sig`] = `sig-of-${f}\n`;
  }
  // The script joins paths with the platform's separator, so the fakes compare in one form.
  const posix = (p: string) => p.replaceAll("\\", "/");
  const deps = { read: (p: string) => sigs[posix(p)], exists: (p: string) => files.has(posix(p)) };

  it("lists every platform with its url under the version folder and its signature", () => {
    const m = buildChannelManifest({
      dir: "d",
      version: v,
      baseUrl: "https://releases.example.org/v2/",
      notes: "Fixes.\n",
      pubDate: "2026-10-28T12:00:00Z",
      ...deps,
    });
    expect(m.version).toBe(v);
    expect(m.notes).toBe("Fixes.");
    expect(m.platforms["darwin-aarch64"]).toEqual({
      url: "https://releases.example.org/v2/desktop/1.2.3/TurnPanel_1.2.3_aarch64.app.tar.gz",
      signature: "sig-of-TurnPanel_1.2.3_aarch64.app.tar.gz",
    });
    expect(m.platforms["linux-x86_64"]).toEqual({
      url: "https://releases.example.org/v2/desktop/1.2.3/TurnPanel_1.2.3_amd64.AppImage",
      signature: "sig-of-TurnPanel_1.2.3_amd64.AppImage",
    });
    expect(m.platforms["linux-aarch64"]).toEqual({
      url: "https://releases.example.org/v2/desktop/1.2.3/TurnPanel_1.2.3_aarch64.AppImage",
      signature: "sig-of-TurnPanel_1.2.3_aarch64.AppImage",
    });
    expect(Object.keys(m.platforms).sort()).toEqual([
      "darwin-aarch64",
      "linux-aarch64",
      "linux-x86_64",
      "windows-x86_64",
    ]);
  });

  it("fails when a file or its signature is missing", () => {
    files.delete(`d/TurnPanel_${v}_aarch64.AppImage.sig`);
    expect(() =>
      buildChannelManifest({ dir: "d", version: v, baseUrl: "https://r.example.org", ...deps }),
    ).toThrow(/aarch64.AppImage.sig is missing/);
    files.delete(`d/TurnPanel_${v}_aarch64.app.tar.gz`);
    expect(() =>
      buildChannelManifest({ dir: "d", version: v, baseUrl: "https://r.example.org", ...deps }),
    ).toThrow(/aarch64.app.tar.gz is missing/);
  });
});
