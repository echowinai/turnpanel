import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPnpmInstaller } from "./installer.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-install-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const REGISTRY = { url: "https://registry.example.org" };

describe("the dependency installer", () => {
  it("writes package.json from the manifest and installs with scripts off", async () => {
    const run = vi.fn(async () => {
      mkdirSync(join(dir, "node_modules"));
      return { code: 0, output: "" };
    });
    const installer = createPnpmInstaller({ registry: () => REGISTRY, run });
    await installer.install(dir, { "tiny-greeter": "2.1.0" });
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).dependencies).toEqual({
      "tiny-greeter": "2.1.0",
    });
    expect(readFileSync(join(dir, ".npmrc"), "utf8")).toContain("ignore-scripts=true");
    const [args] = run.mock.calls[0] as unknown as [string[]];
    expect(args).toEqual(expect.arrayContaining(["install", "--ignore-scripts", "--registry", REGISTRY.url]));
  });

  it("skips the network when the dependency list hasn't changed", async () => {
    const run = vi.fn(async () => {
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      return { code: 0, output: "" };
    });
    const installer = createPnpmInstaller({ registry: () => REGISTRY, run });
    await installer.install(dir, { a: "1.0.0", b: "2.0.0" });
    await installer.install(dir, { b: "2.0.0", a: "1.0.0" });
    expect(run).toHaveBeenCalledTimes(1);
    await installer.install(dir, { a: "1.0.1", b: "2.0.0" });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does nothing for an app with no dependencies", async () => {
    const run = vi.fn();
    await createPnpmInstaller({ registry: () => REGISTRY, run }).install(dir, {});
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "package.json"))).toBe(false);
  });

  it("says so in air-gapped mode instead of reaching out", async () => {
    const run = vi.fn();
    const installer = createPnpmInstaller({ registry: () => ({ off: "air_gap" }), run });
    await expect(installer.install(dir, { a: "1.0.0" })).rejects.toMatchObject({
      code: "unavailable_in_air_gap",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("reports a failed install with pnpm's own words", async () => {
    const installer = createPnpmInstaller({
      registry: () => REGISTRY,
      run: async () => ({ code: 1, output: "No matching version found for nope@9.9.9" }),
    });
    await expect(installer.install(dir, { nope: "9.9.9" })).rejects.toThrow(
      /No matching version found for nope@9.9.9/,
    );
    expect(existsSync(join(dir, ".turnpanel-deps"))).toBe(false);
  });
});
