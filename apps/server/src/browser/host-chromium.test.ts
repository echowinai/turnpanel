import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHROME_FOR_TESTING, chromeForTestingPlatform } from "./chrome-for-testing.js";
import { type ChromiumPin, HostChromium, type HostChromiumDeps } from "./host-chromium.js";
import { makeZip } from "./testing-zip.js";

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "tp-host-chromium-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const linuxZip = makeZip([
  { name: "chrome-linux64/chrome", data: "#!/bin/sh\n".padEnd(64 * 1024, "#"), mode: 0o755 },
  { name: "chrome-linux64/ABOUT", data: "Chrome for Testing" },
]);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const pin = (bytes: Buffer, version = "200.0.0.1"): ChromiumPin => ({
  version,
  archives: { linux64: { size: bytes.length, sha256: sha(bytes) } },
});

function setup(over: Partial<HostChromiumDeps> = {}) {
  const dir = scratch();
  const fetched: string[] = [];
  const deps: HostChromiumDeps = {
    configured: () => undefined,
    download: () => ({ url: "https://downloads.example.org/cft" }),
    dir: join(dir, "browsers"),
    find: () => undefined,
    platform: "linux",
    arch: "x64",
    glibc: true,
    pin: pin(linuxZip),
    fetch: (async (url: string | URL | Request) => {
      fetched.push(String(url));
      return new Response(new Uint8Array(linuxZip));
    }) as typeof fetch,
    ...over,
  };
  return { dir, deps, fetched, chromium: new HostChromium(deps) };
}

describe("HostChromium", () => {
  it("names Chrome for Testing's build for every supported computer", () => {
    expect(chromeForTestingPlatform("darwin", "arm64")).toBe("mac-arm64");
    expect(chromeForTestingPlatform("darwin", "x64")).toBe("mac-x64");
    expect(chromeForTestingPlatform("linux", "x64")).toBe("linux64");
    expect(chromeForTestingPlatform("linux", "arm64")).toBe("linux-arm64");
    expect(chromeForTestingPlatform("win32", "x64")).toBe("win64");
    expect(chromeForTestingPlatform("linux", "ia32")).toBeUndefined();
    for (const p of ["mac-arm64", "mac-x64", "linux64", "linux-arm64", "win64"] as const) {
      expect(CHROME_FOR_TESTING.archives[p].sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(CHROME_FOR_TESTING.archives[p].size).toBeGreaterThan(50_000_000);
    }
  });

  it("downloads the pinned build once, checks it, unpacks it and reports progress", async () => {
    const { chromium, fetched, deps } = setup();
    const notes: string[] = [];
    const [a, b] = await Promise.all([
      chromium.executable((n) => notes.push(n)),
      chromium.executable((n) => notes.push(`second: ${n}`)),
    ]);
    expect(fetched).toEqual(["https://downloads.example.org/cft/200.0.0.1/linux64/chrome-linux64.zip"]);
    expect(a).toBe(join(deps.dir, "chrome-for-testing", "200.0.0.1", "linux64", "chrome-linux64", "chrome"));
    expect(b).toBe(a);
    if (process.platform !== "win32") expect(statSync(a).mode & 0o111).not.toBe(0);
    expect(notes).toContain("Downloading the browser: 100%");
    expect(notes).toContain("second: Unpacking the browser");
    // No leftovers beside the install.
    expect(readdirSync(join(deps.dir, "chrome-for-testing", "200.0.0.1"))).toEqual(["linux64"]);
    // Installed: a new server finds it without downloading.
    const again = new HostChromium({ ...deps, fetch: (() => Promise.reject(new Error("offline"))) as never });
    expect(await again.executable()).toBe(a);
  });

  it("is available for warming only once nothing needs downloading", async () => {
    const { chromium, fetched } = setup();
    expect(chromium.available()).toBeUndefined();
    expect(fetched).toEqual([]);
    const installed = await chromium.executable();
    expect(chromium.available()).toBe(installed);
    expect(setup({ find: () => "/usr/bin/chromium" }).chromium.available()).toBe("/usr/bin/chromium");
  });

  it("removes the builds of earlier pins once a new one is in", async () => {
    const { chromium, deps } = setup();
    const old = join(deps.dir, "chrome-for-testing", "199.0.0.9", "linux64");
    mkdirSync(old, { recursive: true });
    await chromium.executable();
    expect(existsSync(old)).toBe(false);
  });

  it("refuses a download that doesn't match its checksum, and says so", async () => {
    const tampered = Buffer.from(linuxZip);
    const at = tampered.length - 30;
    tampered[at] = (tampered[at] as number) ^ 0xff;
    const { chromium, deps } = setup({
      fetch: (async () => new Response(new Uint8Array(tampered))) as typeof fetch,
    });
    await expect(chromium.executable()).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/didn't match the checksum.*Try again/),
    });
    expect(existsSync(join(deps.dir, "chrome-for-testing", "200.0.0.1", "linux64"))).toBe(false);
  });

  it("falls back to a Chromium on the computer when the download fails", async () => {
    const { chromium } = setup({
      find: () => "/usr/bin/chromium",
      fetch: (async () => new Response("gone", { status: 404 })) as typeof fetch,
    });
    expect(await chromium.executable()).toBe("/usr/bin/chromium");
  });

  it("says why there is no browser when the download is off and none is installed", async () => {
    const off = setup({ download: () => ({ off: "switched_off" }) });
    await expect(off.chromium.executable()).rejects.toThrow(/browser_download.*no Chromium was found/);
    expect(off.fetched).toEqual([]);
    const airGap = setup({
      download: () => ({ off: "air_gap" }),
      platform: "darwin",
      arch: "arm64",
      pin: CHROME_FOR_TESTING,
    });
    await expect(airGap.chromium.executable()).rejects.toThrow(
      /air-gapped.*Install Google Chrome or Chromium/,
    );
    const found = setup({ download: () => ({ off: "switched_off" }), find: () => "/usr/bin/chromium" });
    expect(await found.chromium.executable()).toBe("/usr/bin/chromium");
  });

  it("uses a Chromium found on the computer where Chrome for Testing can't run (musl Linux)", async () => {
    const { chromium, fetched } = setup({ glibc: false, find: () => "/usr/bin/chromium-browser" });
    expect(await chromium.executable()).toBe("/usr/bin/chromium-browser");
    expect(fetched).toEqual([]);
    const none = setup({ glibc: false });
    await expect(none.chromium.executable()).rejects.toThrow(
      /no browser download for this computer.*apk add chromium/,
    );
  });

  it("prefers the configured browser, and says when its path is wrong", async () => {
    const { dir, fetched } = setup();
    const mine = join(dir, "my-chromium");
    writeFileSync(mine, "");
    const configured = setup({ configured: () => mine });
    expect(await configured.chromium.executable()).toBe(mine);
    expect(configured.fetched).toEqual([]);
    const wrong = setup({ configured: () => join(dir, "nowhere") });
    await expect(wrong.chromium.executable()).rejects.toThrow(/super_space_browser names .*nowhere/);
    expect(fetched).toEqual([]);
  });

  it("finds the program inside a macOS app bundle", () => {
    const { chromium, deps } = setup({
      platform: "darwin",
      arch: "arm64",
      pin: { version: "200.0.0.1", archives: { "mac-arm64": { size: 1, sha256: "0".repeat(64) } } },
    });
    expect(chromium.managedPath()).toBe(
      join(
        deps.dir,
        "chrome-for-testing",
        "200.0.0.1",
        "mac-arm64",
        "chrome-mac-arm64",
        "Google Chrome for Testing.app",
        "Contents",
        "MacOS",
        "Google Chrome for Testing",
      ),
    );
  });
});
