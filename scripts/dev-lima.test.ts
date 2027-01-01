import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
// @ts-expect-error plain development script
import { devContainerNode } from "./dev-lima.mjs";

it("pins the staged node across offline starts and never substitutes another instance", () => {
  const dev = mkdtempSync(join(tmpdir(), "lima-test-"));
  const id = "node_0123456789abcdefghijklmnop";
  const run = vi
    .fn()
    .mockReturnValue({ status: 1 })
    .mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ id }) });
  try {
    expect(devContainerNode(dev, "studio", run)).toBe(id);
    expect(devContainerNode(dev, "studio", run)).toBe(id);
    expect(() => devContainerNode(dev, "other", run)).toThrow(/Could not identify/);
    expect(() => devContainerNode(dev, "../studio", run)).toThrow(/Invalid Lima/);
    run.mockReturnValueOnce({ status: 0, stdout: '{"id":"invalid"}' });
    expect(() => devContainerNode(dev, "studio", run)).toThrow(/Invalid container node/);
  } finally {
    rmSync(dev, { recursive: true, force: true });
  }
});
