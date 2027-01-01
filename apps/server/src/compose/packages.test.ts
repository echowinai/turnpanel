import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { GuestAgentClient, PackageRequest } from "../runtime/types.js";
import { packageRuntime } from "./packages.js";

it("queues changes per space, re-reads the file after a failure and applies an empty list", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "tp-packages-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "space.env.toml");
  writeFileSync(path, '[packages]\napk = ["tree"]');
  const first = Promise.withResolvers<never>();
  const packages = vi
    .fn(async (_: PackageRequest) => ({ installed: {}, applied: [] }))
    .mockImplementationOnce(() => first.promise);
  const agent = () =>
    ({ hello: async () => ({ capabilities: ["env.packages"] }), packages }) as unknown as GuestAgentClient;
  const apply = packageRuntime({
    runtime: { status: () => "running", agent },
    path: () => path,
    offline: () => true,
    host: () => false,
    legacy: vi.fn(),
  });
  const initial = apply("studio", "sync");
  await vi.waitFor(() =>
    expect(packages).toHaveBeenCalledWith({ action: "sync", packages: ["tree"], offline: true }),
  );
  const next = apply("studio", "sync");
  await apply("other", "inspect");
  expect(packages).toHaveBeenCalledTimes(2);
  writeFileSync(path, "[packages]\napk = []");
  first.reject(new Error("cache miss"));
  await expect(initial).rejects.toThrow("cache miss");
  await next;
  expect(packages).toHaveBeenLastCalledWith({ action: "sync", packages: [], offline: true });
});

it("never runs the legacy installer on a host, a stopped space or a restricted network", async () => {
  const legacy = vi.fn();
  const agent = vi.fn(() => ({ hello: async () => ({ capabilities: [] }) }) as unknown as GuestAgentClient);
  const run = packageRuntime({
    runtime: { status: (id) => (id === "cold" ? "stopped" : "running"), agent },
    path: () => "",
    offline: (id) => id !== "open",
    host: (id) => id === "host",
    legacy,
  });
  await expect(run("host", "sync")).rejects.toThrow(/isolated/);
  await run("cold", "sync");
  expect(agent).not.toHaveBeenCalled();
  await run("private", "sync");
  expect(legacy).not.toHaveBeenCalled();
  await run("open", "sync");
  expect(legacy).toHaveBeenCalledWith("open");
});
