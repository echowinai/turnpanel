import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig, setReleasesBase } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyUpdate,
  assetKey,
  channelOfVersion,
  compareVersions,
  readStatus,
  requestFile,
  takeRequest,
} from "./apply.js";
import { ServerUpdates } from "./server-updates.js";

const BASE = "https://releases.example.org/v2";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-updates-"));
  setReleasesBase(BASE);
});
afterEach(() => {
  setReleasesBase(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A tarball laid out like a release's: turnpanel-<v>-linux-x64/ with install.sh and a SHA256SUMS over it. */
function tarball(version: string, opts: { breakSums?: boolean } = {}): Buffer {
  const stage = mkdtempSync(join(tmpdir(), "tp-tarball-"));
  const name = `turnpanel-${version}-linux-x64`;
  const root = join(stage, name);
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "install.sh"), "#!/bin/sh\necho installed\n");
  writeFileSync(join(root, "bin", "turnpanel"), "launcher\n");
  const sums = ["install.sh", "bin/turnpanel"]
    .map((f) => `${opts.breakSums ? "0".repeat(64) : sha(readFileSync(join(root, f)))}  ./${f}`)
    .join("\n");
  writeFileSync(join(root, "SHA256SUMS"), `${sums}\n`);
  const out = join(stage, `${name}.tar.gz`);
  execFileSync("tar", ["-czf", out, "-C", stage, name]);
  const bytes = readFileSync(out);
  rmSync(stage, { recursive: true, force: true });
  return bytes;
}

function channel(version: string, tar: Buffer, over: { url?: string; sha256?: string } = {}) {
  const file = `turnpanel-${version}-linux-x64.tar.gz`;
  return {
    version,
    channel: "stable",
    pub_date: "2026-11-01T09:00:00Z",
    notes: "TurnPanel 1.3.0\n\n- Repair coding agents",
    assets: {
      "linux-x64": {
        file,
        url: over.url ?? `${BASE}/server/${version}/${file}`,
        sha256: over.sha256 ?? sha(tar),
        bytes: tar.length,
      },
    },
  };
}

function fakeFetch(routes: Record<string, () => Response>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const route = routes[url];
    if (!route) return new Response("not found", { status: 404 });
    return route();
  }) as typeof fetch;
}

describe("versions", () => {
  it("selects the correct server asset for the operating system and CPU", () => {
    expect(assetKey("arm64", "darwin")).toBe("darwin-arm64");
    expect(assetKey("arm64", "linux")).toBe("linux-arm64");
    expect(assetKey("x64", "linux")).toBe("linux-x64");
    expect(() => assetKey("x64", "darwin")).toThrow(/no Server Edition server build/);
    expect(() => assetKey("x64", "win32")).toThrow(/no Server Edition server build/);
  });
  it("names the channel a build came from", () => {
    expect(channelOfVersion("0.0.0-nightly.84")).toBe("nightly");
    expect(channelOfVersion("2.0.0-beta.3")).toBe("beta");
    expect(channelOfVersion("2.0.0")).toBe("stable");
  });

  it("checks a nightly server's own channel when the organization names none, and the named one when it does", async () => {
    const tar = tarball("0.0.0-nightly.90");
    const asked: string[] = [];
    const make = (env: Record<string, string>) =>
      new ServerUpdates({
        config: loadServerConfig({ env: { TURNPANEL_DATA_DIR: dir, ...env }, readFile: () => "" }),
        dataDir: dir,
        version: "0.0.0-nightly.84",
        arch: "x64",
        platform: "linux",

        fetchImpl: (async (url: string) => {
          asked.push(String(url));
          return String(url).endsWith("/nightly.json")
            ? Response.json(channel("0.0.0-nightly.90", tar))
            : new Response("not found", { status: 404 });
        }) as typeof fetch,
      });
    expect(await make({}).check()).toMatchObject({ available: { version: "0.0.0-nightly.90" } });
    expect(asked.at(-1)).toBe(`${BASE}/server/nightly.json`);
    await make({ TURNPANEL_RELEASE_CHANNEL: "stable" })
      .check()
      .catch(() => undefined);
    expect(asked.at(-1)).toBe(`${BASE}/server/stable.json`);
  });

  it("orders releases, betas and nightlies by semver precedence", () => {
    expect(compareVersions("1.3.0", "1.2.9")).toBe(1);
    expect(compareVersions("1.3.0-beta.2", "1.3.0")).toBe(-1);
    expect(compareVersions("1.3.0-beta.10", "1.3.0-beta.9")).toBe(1);
    expect(compareVersions("0.0.0-nightly.33", "0.0.0-nightly.32")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });
});

describe("the request the root helper takes", () => {
  it("takes a channel and a version from a plain file and removes it", async () => {
    mkdirSync(join(dir, "update"));
    writeFileSync(
      requestFile(dir),
      JSON.stringify({ channel: "beta", version: "1.3.0-beta.1", url: "https://evil.example" }),
    );
    await expect(takeRequest(dir)).resolves.toEqual({ channel: "beta", version: "1.3.0-beta.1" });
    expect(() => readFileSync(requestFile(dir))).toThrow();
  });

  it("refuses a link in place of the file, and a channel or version it doesn't know", async () => {
    mkdirSync(join(dir, "update"));
    writeFileSync(join(dir, "secret"), JSON.stringify({ channel: "stable", version: "9.9.9" }));
    symlinkSync(join(dir, "secret"), requestFile(dir));
    await expect(takeRequest(dir)).rejects.toThrow("isn't a plain file");
    writeFileSync(requestFile(dir), JSON.stringify({ channel: "weekly", version: "1.0.0; rm -rf /" }));
    await expect(takeRequest(dir)).rejects.toThrow("no channel or version");
  });
});

describe("installing", () => {
  it("downloads, checks the size, the SHA-256 and the tarball's sums, then runs its install.sh", async () => {
    const tar = tarball("1.3.0");
    const ran: string[][] = [];
    await applyUpdate({
      mode: "system",
      dataDir: dir,
      base: `${BASE}/server`,
      channel: "stable",
      version: "1.3.0",
      current: "1.2.0",

      fetchImpl: fakeFetch({
        [`${BASE}/server/stable.json`]: () => Response.json(channel("1.3.0", tar)),
        [`${BASE}/server/1.3.0/turnpanel-1.3.0-linux-x64.tar.gz`]: () => new Response(tar),
      }),

      runInstaller: async (script, args) => {
        // The script's path is the host's (backslashes on Windows); only its last two parts matter here.
        ran.push([script.split(/[\\/]/).slice(-2).join("/"), ...args]);
      },

      arch: "x64",
      platform: "linux",
    });
    expect(ran).toEqual([["turnpanel-1.3.0-linux-x64/install.sh", "--system"]]);
    expect(await readStatus(dir)).toMatchObject({ state: "done", version: "1.3.0" });
  });

  it("refuses a download whose hash doesn't match, one served from elsewhere, and an older version", async () => {
    const tar = tarball("1.3.0");
    const attempt = (manifest: object, current = "1.2.0") =>
      applyUpdate({
        mode: "user",
        dataDir: dir,
        base: `${BASE}/server`,
        channel: "stable",
        version: "1.3.0",
        current,

        fetchImpl: fakeFetch({
          [`${BASE}/server/stable.json`]: () => Response.json(manifest),
          [`${BASE}/server/1.3.0/turnpanel-1.3.0-linux-x64.tar.gz`]: () => new Response(tar),
          "https://elsewhere.example/t.tar.gz": () => new Response(tar),
        }),

        runInstaller: async () => {
          throw new Error("must not run");
        },

        arch: "x64",
        platform: "linux",
      });
    await expect(attempt(channel("1.3.0", tar, { sha256: "a".repeat(64) }))).rejects.toThrow("didn't match");
    expect(await readStatus(dir)).toMatchObject({ state: "failed" });
    await expect(
      attempt(channel("1.3.0", tar, { url: "https://elsewhere.example/t.tar.gz" })),
    ).rejects.toThrow("somewhere other than the release bucket");
    await expect(attempt(channel("1.3.0", tar), "1.4.0")).rejects.toThrow("Older versions aren't installed");
  });

  it("refuses a tarball whose own SHA256SUMS don't match its files", async () => {
    const tar = tarball("1.3.0", { breakSums: true });
    await expect(
      applyUpdate({
        mode: "user",
        dataDir: dir,
        base: `${BASE}/server`,
        channel: "stable",
        version: "1.3.0",
        current: "1.2.0",

        fetchImpl: fakeFetch({
          [`${BASE}/server/stable.json`]: () => Response.json(channel("1.3.0", tar)),
          [`${BASE}/server/1.3.0/turnpanel-1.3.0-linux-x64.tar.gz`]: () => new Response(tar),
        }),

        runInstaller: async () => {
          throw new Error("must not run");
        },

        arch: "x64",
        platform: "linux",
      }),
    ).rejects.toThrow("doesn't match its SHA256SUMS");
  });
});

describe("the server's own updates", () => {
  const make = (
    env: Record<string, string>,
    extra: Partial<ConstructorParameters<typeof ServerUpdates>[0]> = {},
  ) => {
    const tar = tarball("1.3.0");
    const config = loadServerConfig({ env: { TURNPANEL_DATA_DIR: dir, ...env }, readFile: () => "" });
    return new ServerUpdates({
      config,
      dataDir: dir,
      version: "1.2.0",
      arch: "x64",
      platform: "linux",
      fetchImpl: fakeFetch({ [`${BASE}/server/stable.json`]: () => Response.json(channel("1.3.0", tar)) }),
      ...extra,
    });
  };

  it("leaves Personal updates to the shell and never fetches Server Edition releases", async () => {
    let calls = 0;
    const updates = make(
      { TURNPANEL_VARIANT: "personal" },
      {
        fetchImpl: (async () => {
          calls++;
          throw new Error("Server Edition must not be queried");
        }) as typeof fetch,
      },
    );
    expect(await updates.status()).toMatchObject({ how: "desktop", checks: "switched_off", available: null });
    await expect(updates.check()).rejects.toThrow("Personal updates");
    await expect(updates.update("1.3.0")).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it("finds the newer version with its notes, and on a system install asks the root helper for it", async () => {
    const updates = make({ TURNPANEL_INSTALL: "system" });
    const view = await updates.check();
    expect(view).toMatchObject({
      current: "1.2.0",
      how: "server",
      checks: "on",
      available: { version: "1.3.0", notes: expect.stringContaining("Repair coding agents") },
    });
    const after = await updates.update("1.3.0");
    expect(JSON.parse(readFileSync(requestFile(dir), "utf8"))).toEqual({
      channel: "stable",
      version: "1.3.0",
    });
    expect(after.progress).toMatchObject({ state: "requested", version: "1.3.0" });
    await expect(updates.update("1.3.0")).rejects.toThrow("already being installed");
  });

  it("on a per-user install starts the installer itself, with where to download from", async () => {
    const started: string[][] = [];
    const updates = make({ TURNPANEL_INSTALL: "user" }, { startUserInstaller: (args) => started.push(args) });
    await updates.check();
    await updates.update("1.3.0");
    expect(started[0]).toEqual(
      expect.arrayContaining(["--user", "--version", "1.3.0", "--base", `${BASE}/server`]),
    );
  });

  it("offers nothing to install from here in Docker, and says how instead", async () => {
    const updates = make({ TURNPANEL_IN_DOCKER: "1" });
    const view = await updates.check();
    expect(view).toMatchObject({ how: "docker", available: { version: "1.3.0" } });
    expect(view.howTo).toContain("docker compose pull");
    await expect(updates.update("1.3.0")).rejects.toThrow("Docker");
  });

  it("offers nothing to install from here as a system extension, and says who updates it", async () => {
    const updates = make({ TURNPANEL_INSTALL: "sysext" });
    const view = await updates.check();
    expect(view).toMatchObject({ how: "manual", available: { version: "1.3.0" } });
    expect(view.howTo).toContain("system extension");
    await expect(updates.update("1.3.0")).rejects.toThrow("system extension");
  });

  it("won't install a version that isn't the one on offer, and checks nothing when checks are off", async () => {
    const updates = make({ TURNPANEL_INSTALL: "system" });
    await updates.check();
    await expect(updates.update("2.0.0")).rejects.toThrow("isn't the version on offer");
    const off = make({ TURNPANEL_INSTALL: "system", TURNPANEL_UPDATE_CHECKS: "off" });
    expect((await off.status()).checks).toBe("switched_off");
    await expect(off.check()).rejects.toThrow("switched off");
  });
});
