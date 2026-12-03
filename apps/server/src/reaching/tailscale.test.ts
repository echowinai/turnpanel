import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CommandRunner, createTailscaleProvider } from "./tailscale.js";
import { opensslAvailable, selfSigned } from "./test-certificates.js";
import { testConfig } from "./test-config.js";

const name = "box.tail1234.ts.net";
const WEEK = 7 * 86_400_000;

describe.skipIf(!opensslAvailable())("tailscale provider", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tp-ts-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function runner(opts: { state?: string; dns?: string; missing?: boolean; certFails?: () => boolean } = {}) {
    const calls: string[][] = [];
    const run: CommandRunner = async (_cmd, args) => {
      calls.push(args);
      if (opts.missing) throw new Error("ENOENT");
      if (args[0] === "version") return { stdout: "1.80.0", stderr: "" };
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            BackendState: opts.state ?? "Running",
            Self: { DNSName: opts.dns ?? `${name}.` },
          }),
          stderr: "",
        };
      }
      if (opts.certFails?.()) throw new Error("rate limited");
      const pem = selfSigned(name);
      await writeFile(args[args.indexOf("--cert-file") + 1] as string, pem.certPem);
      await writeFile(args[args.indexOf("--key-file") + 1] as string, pem.keyPem);
      return { stdout: "", stderr: "" };
    };
    return { run, calls };
  }

  function make(r: CommandRunner, extra: { onFailure?: (e: Error) => void } = {}) {
    const timers: { ms: number; fn: () => void }[] = [];
    const provider = createTailscaleProvider({
      config: testConfig({ TURNPANEL_HTTPS_MODE: "tailscale" }),
      dataDir: dir,
      run: r,
      schedule: (fn, ms) => {
        timers.push({ fn, ms });
        return () => {};
      },
      retryBaseMs: 1000,
      ...extra,
    });
    return { provider, timers };
  }

  it("reads the .ts.net name, runs tailscale cert into the tls folder and renews weekly", async () => {
    const { run, calls } = runner();
    const { provider, timers } = make(run);
    await provider.start();
    const certCall = calls.find((c) => c[0] === "cert");
    expect(certCall).toEqual([
      "cert",
      "--cert-file",
      join(dir, "node", "tls", `${name}.crt`),
      "--key-file",
      join(dir, "node", "tls", `${name}.key`),
      name,
    ]);
    expect(provider.status()).toMatchObject({ mode: "tailscale", domain: name });
    expect(provider.secureContext()).toBeDefined();
    expect(timers.at(-1)?.ms).toBe(WEEK);
    expect(await readFile(join(dir, "node", "tls", `${name}.crt`), "utf8")).toContain("CERTIFICATE");
  });

  it("explains when tailscale is missing, stopped or has no .ts.net name", async () => {
    await expect(make(runner({ missing: true }).run).provider.start()).rejects.toThrow(/not found/);
    await expect(make(runner({ state: "NeedsLogin" }).run).provider.start()).rejects.toThrow(/NeedsLogin/);
    await expect(make(runner({ dns: "box.local." }).run).provider.start()).rejects.toThrow(/MagicDNS/);
  });

  it("keeps serving and reports a failed weekly renewal, then retries sooner", async () => {
    let fail = false;
    const failures: string[] = [];
    const { run } = runner({ certFails: () => fail });
    const { provider, timers } = make(run, { onFailure: (e) => failures.push(e.message) });
    await provider.start();
    fail = true;
    timers.at(-1)?.fn();
    await new Promise((r) => setTimeout(r, 50));
    expect(provider.secureContext()).toBeDefined();
    expect(provider.status().lastError).toMatch(/tailscale cert failed/);
    expect(failures).toHaveLength(1);
    expect(timers.at(-1)?.ms).toBe(1000);
  });
});
