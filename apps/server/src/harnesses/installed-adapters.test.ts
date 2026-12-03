import { HARNESS_CATALOGUE } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import { AcpAdapter } from "./acp/acp-adapter.js";
import { adapterForInstalled, harnessBinary } from "./installed-adapters.js";

describe("adapters for installed harnesses", () => {
  const entry = (id: string) => HARNESS_CATALOGUE.find((h) => h.id === id) ?? HARNESS_CATALOGUE[0];

  it("makes the right adapter for each catalogue entry, with the catalogue's identity and default mode", () => {
    for (const id of ["claude-code", "codex", "opencode", "cursor", "grok", "antigravity"]) {
      const adapter = adapterForInstalled(entry(id) as never);
      expect(adapter).toBeInstanceOf(AcpAdapter);
      expect(adapter?.id).toBe(id);
      expect(adapter?.defaultPermissionMode).toBe(entry(id)?.defaultPermissionMode);
    }
  });

  it("drives Claude Code and Codex through their ACP packages, which run the harness installed next to them", async () => {
    const claude = adapterForInstalled(entry("claude-code") as never);
    expect(claude).toBeInstanceOf(AcpAdapter);
    expect(claude?.id).toBe("claude-code");
    expect(claude?.capabilities.steering).toBe(true);
    const codex = adapterForInstalled(entry("codex") as never, {
      installDir: "/data/opt/harnesses/codex",
      wrapperInstallDir: "/data/opt/harnesses/codex-acp",
    });
    expect(codex).toBeInstanceOf(AcpAdapter);
    // The package runs from its own folder and runs the pinned harness from the harness's.
    const { FakeAcpLauncher } = await import("./acp/fake-acp-agent.js");
    const launcher = new FakeAcpLauncher({ newSession: () => ({ sessionId: "s" }) });
    const session = await codex?.start({
      spaceId: "spc_test",
      jobId: "job_test",
      user: "m-sam",
      workdir: "/work",
      permissionMode: "never",
      env: {},
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp", token: "tp_job" },
      launcher,
      home: "/home/m-sam",
    });
    expect(launcher.starts[0]?.argv).toEqual(["/data/opt/harnesses/codex-acp/node_modules/.bin/codex-acp"]);
    expect(launcher.starts[0]?.env.CODEX_PATH).toBe("/data/opt/harnesses/codex/node_modules/.bin/codex");
    await session?.close();
  });

  it("leaves pi to its own adapter, which needs the model manager", () => {
    expect(adapterForInstalled(entry("pi") as never)).toBeUndefined();
  });

  it("finds each executable on the space's data disk", () => {
    expect(harnessBinary(entry("claude-code") as never)).toBe(
      "/opt/harnesses/claude-code/node_modules/.bin/claude",
    );
    expect(harnessBinary(entry("cursor") as never)).toBe("/opt/harnesses/cursor/.local/bin/cursor-agent");
  });
});
