import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceRuntime } from "../runtime/types.js";
import { createLayout, type Layout } from "./layout.js";
import { applyEnvironment } from "./runtime.js";

let dir: string;
let layout: Layout;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-apply-env-"));
  layout = createLayout({ dataDir: dir, nodeId: "node_studio", isSuper: () => false, onHost: () => false });
  mkdirSync(join(dir, "spaces", "spc_box", "folder"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function runtimeThatInstalls() {
  const install = vi.fn(async (_packages: string[]) => ({ output: (async function* () {})() }));
  const runtime = {
    status: () => "running",
    agent: () => ({ applyEnvironment: install }),
  } as unknown as SpaceRuntime;
  return { runtime, install };
}

const envFile = (text: string) => writeFileSync(layout.envFilePath("spc_box"), text);

describe("applying a space's environment", () => {
  it("installs the packages the file lists", async () => {
    envFile('[packages]\napk = ["ripgrep", "jq"]\n');
    const { runtime, install } = runtimeThatInstalls();
    const onError = vi.fn();
    applyEnvironment(runtime, layout, "spc_box", onError);
    await vi.waitFor(() => expect(install).toHaveBeenCalledWith(["ripgrep", "jq"]));
    expect(onError).not.toHaveBeenCalled();
  });

  it("asks the agent for nothing when the file lists no packages, so there is no error", () => {
    for (const text of ["[packages]\napk = []\n", "", '[setup]\nscript = "setup.sh"\n']) {
      envFile(text);
      const { runtime, install } = runtimeThatInstalls();
      const onError = vi.fn();
      applyEnvironment(runtime, layout, "spc_box", onError);
      expect(install).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    }
  });
});
