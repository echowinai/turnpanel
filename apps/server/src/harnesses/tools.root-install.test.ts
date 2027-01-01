import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessTools } from "@turnpanel/api";
import { HARNESS_CATALOGUE, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import type { HarnessInstallRecipe } from "../runtime/types.js";
import { Database } from "../storage/database.js";
import { testAccounts } from "../testing/accounts.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { FakeLauncher, FakeProcess } from "./fake-process.js";
import { LatestReleases } from "./latest-releases.js";
import { callbackPortOf, registerHarnessTools } from "./tools.js";
import type { ProcessLauncher } from "./types.js";

const SPACE = "spc_alpha";
const facts = new FakeFacts().person("usr_sam", "member").space(SPACE).member("usr_sam", SPACE, "admin");

let dir: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-harness-root-"));
  db = Database.openMemory("space");
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function registryFor(extra: Partial<Parameters<typeof registerHarnessTools>[1]>): ToolRegistry {
  const registry = new ToolRegistry(
    new Broker(facts),
    new MemoryAudit(),
    Object.values(harnessTools).filter(
      (t): t is typeof harnessTools.harnessesList => typeof t === "object" && t !== null && "exposure" in t,
    ),
  );
  const { accounts, broker } = testAccounts(["usr_sam"]);
  registerHarnessTools(registry, {
    db: () => db,
    accounts,
    broker,
    launcher: () => new FakeLauncher(),
    linuxUser: (p) => `m-${p.slice(4)}`,
    home: (_s, u) => `/home/${u}`,
    envFilePath: () => join(dir, "space.env.toml"),
    members: () => ["usr_sam"],
    isSpaceAdmin: () => true,
    loginStartTimeoutMs: 1000,
    ...extra,
  });
  return registry;
}

const call = (registry: ToolRegistry, tool: string, input: unknown, origin: "local" | "outside" = "local") =>
  registry.call({ principal: { ...session("usr_sam"), origin }, tool, space: SPACE, input });

/** A launcher that can run install recipes as root, like a VM's. */
class RootLauncher extends FakeLauncher {
  readonly recipes: HarnessInstallRecipe[] = [];
  async installHarness(recipe: HarnessInstallRecipe) {
    this.recipes.push(recipe);
    const process = new FakeProcess();
    queueMicrotask(() => {
      process.print("added 1 package\n");
      process.exit(0);
    });
    return process;
  }
}

describe("harness installs as root in a VM", () => {
  it("asks the launcher for TurnPanel's own recipe, never a command line", async () => {
    const root = new RootLauncher();
    // The version check is an ordinary command, run as a service user, never root.
    root.prepare = (process, start) => {
      queueMicrotask(() => {
        process.print(start.argv[1] === "--version" ? "2.1.333\n" : "");
        process.exit(0);
      });
    };
    const registry = registryFor({ launcher: () => root, versionUser: "space-runner" });
    const info = (await call(registry, "harnesses.install", {
      harness: "claude-code",
    })) as harnessTools.HarnessInfo;
    expect(info).toMatchObject({ installed: true, version: "2.1.333" });
    expect(root.recipes).toEqual([
      { id: "claude-code", kind: "npm", package: "@anthropic-ai/claude-code", version: "2.1.333" },
      {
        id: "claude-code-acp",
        kind: "npm",
        package: "@agentclientprotocol/claude-agent-acp",
        version: "0.113.0",
      },
    ]);
    // Nothing was started as root through the general path.
    expect(root.starts.every((s) => s.user !== "root")).toBe(true);
    expect(root.starts[0]).toMatchObject({ user: "space-runner", label: "claude-code version" });
    expect(root.starts[0]?.argv[0]).toBe("/opt/harnesses/claude-code/node_modules/.bin/claude");
  });

  it("points at the base image when the VM has no npm", async () => {
    const root = new RootLauncher();
    root.installHarness = async () => {
      const process = new FakeProcess();
      queueMicrotask(() => {
        process.print("sh: npm: not found\n");
        process.exit(127);
      });
      return process;
    };
    const registry = registryFor({ launcher: () => root });
    await expect(call(registry, "harnesses.install", { harness: "codex" })).rejects.toThrow(
      /Installing Codex needs npm, and this space's base image doesn't have it\. Update the base image/,
    );
  });

  it("removes through a recipe as well", async () => {
    const root = new RootLauncher();
    root.prepare = (process) => {
      queueMicrotask(() => {
        process.print("2.1.333\n");
        process.exit(0);
      });
    };
    const registry = registryFor({ launcher: () => root, versionUser: "space-runner" });
    await call(registry, "harnesses.install", { harness: "codex" });
    await call(registry, "harnesses.remove", { harness: "codex" });
    expect(root.recipes.at(-1)).toEqual({ id: "codex", kind: "remove" });
  });

  it("installs a harness's ACP package next to it, and removes both", async () => {
    const root = new RootLauncher();
    root.prepare = (process) => {
      queueMicrotask(() => {
        process.print("0.172.0\n");
        process.exit(0);
      });
    };
    const registry = registryFor({
      latestReleases: new LatestReleases(async (pkg) =>
        pkg === "@openai/codex" ? "0.172.0" : pkg === "@agentclientprotocol/codex-acp" ? "2.12.1" : undefined,
      ),
      launcher: () => root,
      versionUser: "space-runner",
    });
    await call(registry, "harnesses.install", { harness: "codex" });
    expect(root.recipes).toEqual([
      { id: "codex", kind: "npm", package: "@openai/codex", version: "0.172.0" },
      { id: "codex-acp", kind: "npm", package: "@agentclientprotocol/codex-acp", version: "2.12.1" },
    ]);
    // One that speaks ACP itself gets none.
    await call(registry, "harnesses.install", { harness: "opencode" });
    expect(root.recipes.at(-1)).toMatchObject({ id: "opencode" });
    const codex = async () =>
      ((await call(registry, "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] }).items.find(
        (h) => h.id === "codex",
      );
    expect(await codex()).toMatchObject({ installed: true, updateAvailable: false });
    // Installed before Codex ran through its ACP package: updating installs the package.
    db.run("update harness_installs set acp_version = null where harness = 'codex'");
    expect(await codex()).toMatchObject({ updateAvailable: true });
    await call(registry, "harnesses.remove", { harness: "codex" });
    expect(root.recipes.slice(-2)).toEqual([
      { id: "codex-acp", kind: "remove" },
      { id: "codex", kind: "remove" },
    ]);
  });
});

describe("harness installs on the host (the Super Space)", () => {
  it("installs under a writable folder of the space's own, and reads the version from there", async () => {
    const launcher = new FakeLauncher();
    launcher.prepare = (process, start) => {
      queueMicrotask(() => {
        process.print(start.argv.includes("--version") ? "0.172.0\n" : "ok\n");
        process.exit(0);
      });
    };
    const base = join(dir, "super", "opt", "harnesses");
    const registry = registryFor({
      launcher: () => launcher as ProcessLauncher,
      installDir: (_s, id) => join(base, id),
    });
    await call(registry, "harnesses.install", { harness: "codex" });
    const install = launcher.starts[0];
    expect(install?.argv).toEqual([
      "npm",
      "install",
      "--prefix",
      join(base, "codex"),
      "--no-save",
      "--package-lock=false",
      "--include=optional",
      "@openai/codex@0.172.0",
    ]);
    // Its ACP package goes in a folder of its own next to it.
    expect(launcher.starts[1]?.argv).toEqual([
      "npm",
      "install",
      "--prefix",
      join(base, "codex-acp"),
      "--no-save",
      "--package-lock=false",
      "--include=optional",
      "@agentclientprotocol/codex-acp@2.12.1",
    ]);
    expect(launcher.starts[2]?.argv[0]).toBe(join(base, "codex", "node_modules", ".bin", "codex"));
  });
});

describe("local callback sign-in", () => {
  const callbackHarness: HarnessCatalogueEntry = {
    ...(HARNESS_CATALOGUE.find((h) => h.id === "claude-code") as HarnessCatalogueEntry),
    id: "claude-code",
    login: {
      flow: "local_callback",
      argv: ["login"],
      statusArgv: ["status"],
      urlPattern: "https://\\S+",
      credentialPaths: [],
    },
  };
  const URL_LINE =
    "Open https://auth.example.org/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcallback\n";

  function setup(forward: (spaceId: string, port: number) => Promise<{ close(): Promise<void> }>) {
    const launcher = new FakeLauncher();
    launcher.prepare = (process, start) => {
      if (start.argv[0]?.endsWith("claude") && start.argv[1] === "login")
        queueMicrotask(() => process.print(URL_LINE));
      else queueMicrotask(() => process.exit(0));
    };
    db.run(
      "insert into harness_installs (harness, version, installed_at) values ('claude-code', '2.1.333', '2026-10-25T12:00:00Z')",
    );
    return registryFor({
      launcher: () => launcher,
      catalogue: [callbackHarness],
      loginCallbacks: { forward },
    });
  }

  it("forwards the callback port when the person's browser is on the node", async () => {
    const forwarded: [string, number][] = [];
    const closed: number[] = [];
    const registry = setup(async (spaceId, port) => {
      forwarded.push([spaceId, port]);
      return { close: async () => void closed.push(port) };
    });
    const started = (await call(registry, "harnesses.login", { harness: "claude-code" })) as {
      callbackPort: number;
      url: string;
      loginId: string;
    };
    expect(started.callbackPort).toBe(1455);
    expect(started).toMatchObject({ callbackReachable: true });
    expect(forwarded).toEqual([[SPACE, 1455]]);
    expect(closed).toEqual([]);
  });

  it("explains instead of forwarding when the browser is elsewhere", async () => {
    let forwards = 0;
    const registry = setup(async () => {
      forwards++;
      return { close: async () => undefined };
    });
    const started = (await call(registry, "harnesses.login", { harness: "claude-code" }, "outside")) as {
      callbackPort: number;
      instructions: string;
    };
    expect(forwards).toBe(0);
    expect(started.callbackPort).toBe(1455);
    expect(started.instructions).toContain("machine running this node");
    expect(started).toMatchObject({ callbackReachable: false });
  });
});

describe("callbackPortOf", () => {
  it("finds the port in an encoded redirect address or printed beside the link", () => {
    expect(
      callbackPortOf("https://a.example.org/x?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcb", ""),
    ).toBe(1455);
    expect(callbackPortOf("https://a.example.org/x", "Listening on http://127.0.0.1:38921/")).toBe(38921);
    expect(callbackPortOf("https://a.example.org/x", "nothing here")).toBeNull();
    expect(callbackPortOf("https://a.example.org/?redirect_uri=http://localhost:80/", "")).toBeNull();
  });
});
