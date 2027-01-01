import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findHarness, harnessTools, newId } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { accountPorts } from "../saved-accounts/ports.js";
import { SavedAccounts } from "../saved-accounts/store.js";
import { PersonSecrets } from "../secrets/person-secrets.js";
import { Database } from "../storage/database.js";
import { directorOf, FakeFacts, jobToken, MemoryAudit, seedPeople, session } from "../testing/fakes.js";
import { CredentialBroker } from "./accounts/broker.js";
import { HarnessAccounts } from "./accounts/store.js";
import type { AntigravityUsageReading } from "./antigravity-usage.js";
import { ClaudeUsageApi } from "./claude-usage-api.js";
import { readHarnessPins, withHarnessPin, withoutHarnessPin } from "./env-harnesses.js";
import { FakeLauncher, type FakeProcess, type FakeStart } from "./fake-process.js";
import { LatestReleases } from "./latest-releases.js";
import { HarnessModelReports } from "./models.js";
import { type HarnessUpdates, plain, registerHarnessTools, tokenOf, VENDOR_INSTALL_SCRIPT } from "./tools.js";
import { HarnessUsageReports } from "./usage.js";
import { UsageSnapshots } from "./usage-snapshots.js";

const SPACE = newId("space");
const OTHER = newId("space");
const facts = new FakeFacts()
  .person("usr_ada", "admin")
  .person("usr_sam", "member")
  .person("usr_priya", "member")
  .person("usr_lee", "member")
  .space(SPACE)
  .space(OTHER)
  .member("usr_sam", SPACE, "admin")
  .member("usr_priya", SPACE, "member")
  .member("usr_lee", SPACE, "viewer")
  .member("usr_priya", OTHER, "member")
  .member("usr_lee", OTHER, "member");

/** A made-up token in the shape `claude setup-token` prints. */
const TOKEN = `sk-ant-oat01-${"Ab3_xY-9".repeat(12)}AA`;
/** What `claude setup-token` prints once the code is accepted, wrapped at 80 columns as it is through a pipe. */
const setupTokenOutput = (token: string) =>
  `\n\u001b[32m\u2713 Long-lived authentication token created successfully!\u001b[39m\n\nYour OAuth token (valid for 1 year):\n\n\u001b[33m${token.slice(0, 78)}\n${token.slice(78)}\u001b[39m\n\nStore this token securely. You won't be able to see it again.\n\nUse this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>\n`;
const CODEX_FILE = "/home/m-priya/.codex/auth.json";
/** Where Codex's login writes: a home of its own, apart from the copies jobs get. */
const CODEX_LOGIN_FILE = "/home/m-priya/.turnpanel-login/codex/.codex/auth.json";
const CODEX_AUTH = JSON.stringify({
  tokens: { access_token: "codex-access-0123456789abcdef", refresh_token: "codex-refresh-0123456789abcdef" },
  last_refresh: "2026-10-25T12:00:00Z",
});

// What the real CLIs printed when run in an empty home (Claude Code 2.1.310, Codex 0.159.2).
const CODEX_DEVICE_OUTPUT =
  "\nWelcome to Codex [v\u001b[90m0.159.2\u001b[0m]\n\u001b[90mOpenAI's command-line coding agent\u001b[0m\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94mH8TX-INYJ0\u001b[0m\n\n";
const CLAUDE_LOGIN_URL =
  "https://claude.com/cai/oauth/authorize?code=true&client_id=00000000-0000-4000-8000-000000000000&response_type=code&state=abc";
const CLAUDE_LOGIN_OUTPUT = `Opening browser to sign in…\nIf the browser didn't open, visit: \u001b]8;;${CLAUDE_LOGIN_URL}\u001b\\${CLAUDE_LOGIN_URL}\u001b]8;;\u001b\\\nPaste code here if prompted > `;

/** What a command prints and how it ends, or undefined to leave it running. */
type Script = (
  start: FakeStart,
  process: FakeProcess,
) => { out?: string; err?: string; code?: number } | undefined;

let dir: string;
let db: Database;
let otherDb: Database;
let cluster: Database;
let accounts: HarnessAccounts;
let saved: SavedAccounts;
let personSecrets: PersonSecrets;
let audit: MemoryAudit;
let registry: ToolRegistry;
let updates: HarnessUpdates;
let launcher: FakeLauncher;
let script: Script;
/** The platform the fake host launcher stands for; one test makes it Windows. */
let hostPlatform: NodeJS.Platform = "linux";
let installed: string[];
let envChanged: number;
let keyEnv: Record<string, string>;
let clockAt: Date;
let members: string[];
let alwaysAllowed: boolean;
/** Claude's usage endpoint as the tests answer it; unreachable unless a test says otherwise. */
let claudeFetch: typeof fetch;
let antigravityReading: (file: string | undefined) => Promise<AntigravityUsageReading>;
let usageReports: HarnessUsageReports;
let warningReadings: { person: string; harness: string; windows: harnessTools.HarnessUsageWindow[] }[];
let logged: string[];
let runningJobs: number;
/** The npm registry's newest release of each package, as the tests answer it; and what was asked. */
let newest: Record<string, string | undefined>;
let lookedUp: string[];
let modelReports: HarnessModelReports;
/** Who was told a newer usage reading is in the cache (`usage.changed`). */
let fetched: string[];
let restart: (installDir?: (spaceId: string, harness: string) => string) => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-harnesses-"));
  db = Database.openMemory("space");
  otherDb = Database.openMemory("space");
  cluster = Database.openMemory("cluster");
  seedPeople(cluster, ["usr_ada", "usr_sam", "usr_priya", "usr_lee"]);
  accounts = new HarnessAccounts(cluster, Buffer.alloc(32, 3), () => clockAt);
  personSecrets = new PersonSecrets(cluster, Buffer.alloc(32, 3));
  audit = new MemoryAudit();
  installed = [];
  envChanged = 0;
  keyEnv = {};
  launcher = new FakeLauncher();
  script = () => ({ code: 0 });
  launcher.prepare = (process, start) => {
    const result = script(start, process);
    if (!result) return;
    queueMicrotask(() => {
      if (result.out) process.print(result.out);
      if (result.err) process.emitStderr(result.err);
      process.exit(result.code ?? 0);
    });
  };
  clockAt = new Date("2026-10-25T12:00:00Z");
  members = ["usr_sam", "usr_priya", "usr_lee"];
  alwaysAllowed = true;
  claudeFetch = async () => {
    throw new Error("offline");
  };
  antigravityReading = async () => ({ kind: "unavailable", reason: "offline" });
  usageReports = new HarnessUsageReports(() => clockAt.getTime());
  logged = [];
  runningJobs = 0;
  newest = {};
  for (const id of ["codex", "claude-code", "opencode"]) {
    const entry = findHarness(id);
    if (entry?.install.kind === "npm") newest[entry.install.package] = entry.install.version;
    if (entry?.acp?.wrapper) newest[entry.acp.wrapper.package] = entry.acp.wrapper.version;
  }
  lookedUp = [];
  modelReports = new HarnessModelReports(() => clockAt.getTime());
  fetched = [];
  warningReadings = [];
  // A server start: the tools again, over the same databases, with nothing in memory.
  restart = (installDir) => {
    registry = new ToolRegistry(
      new Broker(facts),
      audit,
      Object.values(harnessTools).filter(
        (t): t is typeof harnessTools.harnessesList => typeof t === "object" && t !== null && "exposure" in t,
      ),
    );
    const broker = new CredentialBroker({ accounts, captureWaitMs: 200 });
    saved = new SavedAccounts(
      cluster,
      Buffer.alloc(32, 3),
      accountPorts({ harnessAccounts: accounts, broker }),
      () => clockAt,
    );
    updates = registerHarnessTools(registry, {
      get platform() {
        return hostPlatform;
      },
      db: (spaceId) => (spaceId === OTHER ? otherDb : db),
      accounts,
      broker,
      personSecrets,
      savedAccounts: saved,
      signInSpaces: () => [
        { id: SPACE, name: "Alpha" },
        { id: OTHER, name: "Beta" },
      ],
      launcher: () => launcher,
      installDir,
      linuxUser: (p) => `m-${p.slice(4)}`,
      home: (_s, u) => `/home/${u}`,
      envFilePath: () => join(dir, "space.env.toml"),
      members: () => members,
      alwaysAllowed: () => alwaysAllowed,
      isSpaceAdmin: (p) => p === "usr_sam",
      installedChanged: (_s, h) => installed.push(h),
      envChanged: () => envChanged++,
      builtinVersion: () => "1.4.0",
      loginStartTimeoutMs: 1000,
      loginFinishTimeoutMs: 100,
      terminalEnterDelayMs: 10,
      keyEnv: () => keyEnv,
      clock: () => clockAt,
      claudeUsage: new ClaudeUsageApi({
        config: loadServerConfig({ env: {}, platform: "linux", home: "/home/sam-example" }),
        fetch: (url, init) => claudeFetch(url, init),
        clock: () => clockAt,
      }),
      antigravityUsage: (file) => antigravityReading(file),
      usageReports,
      usageChanged: (_space, person, harness, _key, windows) =>
        warningReadings.push({ person, harness, windows }),
      runningSubagents: () => 3,
      runningProcesses: () => runningJobs,
      modelReports,
      latestReleases: new LatestReleases(
        async (pkg) => {
          lookedUp.push(pkg);
          return newest[pkg];
        },
        10 * 60_000,
        () => clockAt.getTime(),
      ),
      usageSnapshots: new UsageSnapshots(cluster, () => clockAt),
      usageFetched: (personId, harness) => fetched.push(`${personId}/${harness}`),
      log: (line) => logged.push(line),
    });
  };
  restart();
});
afterEach(() => {
  db.close();
  otherDb.close();
  cluster.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = (who: string, tool: string, input: unknown) =>
  registry.call({ principal: session(who), tool, space: SPACE, input });
const envFile = () => readFileSync(join(dir, "space.env.toml"), "utf8");

/** A CLI whose `--version` says what it is and whose install succeeds. */
function installScript(version: string): Script {
  return (start) => {
    if (start.argv[1] === "--version") return { out: `${version}\n`, code: 0 };
    return { out: "added 1 package\n", code: 0 };
  };
}

describe("listing", () => {
  it("shows every supported harness, pi installed and the rest not, with the modes each starts in", async () => {
    const list = (await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(list.items.map((i) => i.id)).toEqual([
      "pi",
      "claude-code",
      "codex",
      "opencode",
      "cursor",
      "grok",
      "antigravity",
    ]);
    const pi = list.items[0];
    expect(pi).toMatchObject({
      installed: true,
      builtIn: true,
      version: "1.4.0",
      pinnedVersion: null,
      updateAvailable: false,
    });
    const claude = list.items[1];
    expect(claude).toMatchObject({
      installed: false,
      version: null,
      pinnedVersion: "2.1.333",
      permissionMode: "default",
      loginFlow: "copy_code",
    });
    expect(claude?.permissionModes.map((m) => m.id)).toEqual([
      "default",
      "acceptEdits",
      "plan",
      "bypassPermissions",
    ]);
    expect(claude?.capabilities.approvals).toBe(true);
  });
});

describe("installing", () => {
  it("installs at the pinned version into the data disk, records it, and pins it in the environment file", async () => {
    script = installScript("2.1.333");
    const info = (await call("usr_sam", "harnesses.install", {
      harness: "claude-code",
    })) as harnessTools.HarnessInfo;
    expect(info).toMatchObject({
      installed: true,
      version: "2.1.333",
      pinnedVersion: "2.1.333",
      updateAvailable: false,
      installedBy: "usr_sam",
    });
    const first = launcher.starts[0];
    expect(first?.user).toBe("root");
    expect(first?.argv).toEqual([
      "npm",
      "install",
      "--prefix",
      "/opt/harnesses/claude-code",
      "--no-save",
      "--package-lock=false",
      "--include=optional",
      "@anthropic-ai/claude-code@2.1.333",
    ]);
    // Its ACP package, which runs it, in a folder of its own next to it.
    expect(launcher.starts[1]?.argv).toEqual([
      "npm",
      "install",
      "--prefix",
      "/opt/harnesses/claude-code-acp",
      "--no-save",
      "--package-lock=false",
      "--include=optional",
      "@agentclientprotocol/claude-agent-acp@0.113.0",
    ]);
    expect(launcher.starts[2]?.argv).toEqual([
      "/opt/harnesses/claude-code/node_modules/.bin/claude",
      "--version",
    ]);
    expect(db.get("select harness, version, installed_by from harness_installs")).toEqual({
      harness: "claude-code",
      version: "2.1.333",
      installed_by: "usr_sam",
    });
    expect(readHarnessPins(envFile()).get("claude-code")).toBe("2.1.333");
    expect(installed).toEqual(["claude-code"]);
    expect(envChanged).toBe(1);
  });

  it("refuses a shell-script install on a Windows computer, and says what installs there", async () => {
    hostPlatform = "win32";
    try {
      await expect(call("usr_sam", "harnesses.install", { harness: "cursor" })).rejects.toThrow(
        /Windows computer can't run.*Claude Code, Codex and OpenCode/,
      );
      expect(launcher.starts).toEqual([]);
    } finally {
      hostPlatform = "linux";
    }
  });

  it("installs a vendor script with the install folder as its home", async () => {
    script = (start) => (start.argv[1] === "--version" ? { out: "2026.08.11-e8db854\n" } : { out: "ok" });
    await call("usr_sam", "harnesses.install", { harness: "cursor" });
    const first = launcher.starts[0];
    expect(first?.argv.slice(0, 3)).toEqual(["bash", "-c", VENDOR_INSTALL_SCRIPT]);
    expect(first?.argv.slice(3)).toEqual(["bash", "/opt/harnesses/cursor", "https://cursor.com/install"]);
    expect(first?.env.HOME).toBe("/opt/harnesses/cursor");
    expect(launcher.starts[1]?.argv[0]).toBe("/opt/harnesses/cursor/.local/bin/cursor-agent");
    expect(db.get<{ version: string }>("select version from harness_installs")?.version).toBe(
      "2026.08.11-e8db854",
    );
  });

  it("gives a script that takes a version the pinned one, with no folder on PATH it could link itself into", async () => {
    script = (start) =>
      start.argv[1] === "--version" ? { out: "grok 1.0.97 (f50904eaee6c) [stable]\n" } : { out: "ok" };
    await call("usr_sam", "harnesses.install", { harness: "grok" });
    const first = launcher.starts[0];
    expect(first?.argv.slice(3)).toEqual([
      "bash",
      "/opt/harnesses/grok",
      "https://x.ai/cli/install.sh",
      "1.0.97",
    ]);
    expect(first?.env).toMatchObject({ HOME: "/opt/harnesses/grok", PATH: "/usr/bin:/bin" });
    expect(launcher.starts[1]?.argv[0]).toBe("/opt/harnesses/grok/.grok/bin/grok");
    expect(db.get<{ version: string }>("select version from harness_installs")?.version).toBe("1.0.97");
  });

  it("is for space admins and only through a session", async () => {
    await expect(call("usr_priya", "harnesses.install", { harness: "codex" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call("usr_lee", "harnesses.install", { harness: "codex" })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(launcher.starts).toEqual([]);
  });

  it("says what failed, with the installer's own words, and records nothing", async () => {
    script = () => ({ err: "npm ERR! network request failed\n", code: 1 });
    await expect(call("usr_sam", "harnesses.install", { harness: "codex" })).rejects.toMatchObject({
      message:
        "Installing Codex failed (exit code 1). Check the space's network and try again.\nnpm ERR! network request failed",
      details: { installLog: "npm ERR! network request failed" },
    });
    expect(db.all("select * from harness_installs")).toEqual([]);
    expect(installed).toEqual([]);
  });

  it("keeps the first npm error line and the debug log path for an OpenCode binary failure", async () => {
    const first = "npm error path /opt/harnesses/opencode/node_modules/opencode-ai";
    const last = "npm error A complete log can be found in: /example/npm/debug.log";
    script = (start) =>
      start.argv[0] === "npm"
        ? {
            out: "Installing packages...\n",
            err:
              `${first}\n${"npm error extra diagnostic\n".repeat(10_000)}` +
              "npm error It seems your package manager failed to install the right opencode CLI package.\n" +
              `npm error Try manually installing "opencode-linux-arm64-musl" or "opencode-linux-arm64".\n${last}\n`,
            code: 1,
          }
        : { code: 0 };
    await expect(call("usr_sam", "harnesses.install", { harness: "opencode" })).rejects.toMatchObject({
      message: `OpenCode couldn't install or run its Linux arm64 binary package.\n${first}`,
      details: { installLog: expect.stringMatching(new RegExp(`^${first}\\n[\\s\\S]*${last}`)) },
    });
  });

  it("says when npm itself is missing, instead of blaming the network", async () => {
    // The host launcher reports a command it couldn't start as exit code 127, with no output.
    script = () => ({ code: 127 });
    await expect(call("usr_sam", "harnesses.install", { harness: "codex" })).rejects.toThrow(
      /Installing Codex needs npm, and TurnPanel couldn't find it on this computer\. Update TurnPanel/,
    );
    expect(db.all("select * from harness_installs")).toEqual([]);
  });

  it("says when what it installed doesn't run", async () => {
    script = (start) =>
      start.argv[1] === "--version" ? { err: "exec format error", code: 126 } : { code: 0 };
    await expect(call("usr_sam", "harnesses.install", { harness: "codex" })).rejects.toMatchObject({
      message: "Codex was installed but doesn't run. Try installing again.\nexec format error",
      details: { installLog: "exec format error" },
    });
    expect(db.all("select * from harness_installs")).toEqual([]);
  });

  it("refuses to install the same harness twice at once, and the built-in one at all", async () => {
    script = (start, process) => {
      if (start.argv[0] === "npm") return undefined; // still running
      void process;
      return { out: "0.172.0\n" };
    };
    const first = call("usr_sam", "harnesses.install", { harness: "codex" });
    await new Promise((r) => setTimeout(r, 20));
    await expect(call("usr_sam", "harnesses.install", { harness: "codex" })).rejects.toMatchObject({
      code: "conflict",
    });
    launcher.processes[0]?.exit(1);
    await expect(first).rejects.toThrow("failed");
    await expect(call("usr_sam", "harnesses.install", { harness: "pi" })).rejects.toThrow("base image");
    await expect(call("usr_sam", "harnesses.install", { harness: "nope" })).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("updating and removing", () => {
  it("offers the newest release and upgrades manually with automatic updates off", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.150.0', 'x', 'usr_sam')",
    );
    const list = (await call("usr_sam", "harnesses.list", { checkUpdates: true })) as {
      items: harnessTools.HarnessInfo[];
    };
    expect(list.items.find((i) => i.id === "codex")).toMatchObject({
      installed: true,
      version: "0.150.0",
      pinnedVersion: "0.172.0",
      updateAvailable: true,
    });
    script = installScript("0.172.0");
    const info = (await call("usr_sam", "harnesses.update", {
      harness: "codex",
    })) as harnessTools.HarnessInfo;
    expect(info).toMatchObject({ version: "0.172.0", updateAvailable: false });
    expect(launcher.starts[0]?.argv.at(-1)).toBe("@openai/codex@0.172.0");
    expect(readHarnessPins(envFile()).get("codex")).toBe("0.172.0");
  });

  it("offers no update for a vendor script that installs its own latest when it is the pin or newer", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('cursor', '2026.12.04-0a1b2c3', 'x', 'usr_sam')",
    );
    const list = (await call("usr_sam", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(list.items.find((i) => i.id === "cursor")).toMatchObject({
      installed: true,
      version: "2026.12.04-0a1b2c3",
      pinnedVersion: "2026.12.01-2cce722",
      updateAvailable: false,
    });
  });

  it("offers an update for a vendor script that installs its own latest when it is older than the pin", async () => {
    // agy 1.5.0 ended its turns while background commands still ran; with its updater off it never moved on.
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('antigravity', '1.5.0', 'x', 'usr_sam')",
    );
    const list = (await call("usr_sam", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(list.items.find((i) => i.id === "antigravity")).toMatchObject({
      version: "1.5.0",
      pinnedVersion: "1.5.20",
      updateAvailable: true,
    });
  });

  it("says an update failed when the installer exits 0 but leaves the old version", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('antigravity', '1.5.9', 'x', 'usr_sam')",
    );
    script = (start) => (start.argv[1] === "--version" ? { out: "1.5.9\n" } : { out: "already installed\n" });
    await expect(call("usr_sam", "harnesses.update", { harness: "antigravity" })).rejects.toThrow(
      /left version 1\.5\.9 in place, older than 1\.5\.20/,
    );
    expect(db.get<{ installed_at: string }>("select installed_at from harness_installs")?.installed_at).toBe(
      "x",
    );
  });

  it("offers an update for a vendor script that is given the pinned version", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('grok', '1.0.52', 'x', 'usr_sam')",
    );
    const list = (await call("usr_sam", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(list.items.find((i) => i.id === "grok")).toMatchObject({
      pinnedVersion: "1.0.97",
      updateAvailable: true,
    });
  });

  it("brings an install that never had its ACP package up to date by itself, once for a space start and a job start", async () => {
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "claude-code", enabled: true });
    const entry = findHarness("claude-code");
    const pin = entry?.install.kind === "npm" ? entry.install.version : "";
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('claude-code', ?, 'x', 'usr_sam')",
      [pin],
    );
    script = installScript(pin);
    // The space's start and a job's start at once: one update, and both wait for it.
    await Promise.all([updates.bringCurrent(SPACE), updates.bringCurrent(SPACE, "claude-code")]);
    // One update installs the harness and its ACP package, each once.
    const npm = launcher.starts.filter((s) => s.argv[0] === "npm").map((s) => s.argv.at(-1));
    expect(npm).toEqual([`@anthropic-ai/claude-code@${pin}`, expect.stringContaining("claude-agent-acp@")]);
    expect(
      db.get<{ acp_version: string | null; installed_by: string | null }>(
        "select acp_version, installed_by from harness_installs where harness = 'claude-code'",
      ),
    ).toEqual({ acp_version: entry?.acp?.wrapper?.version, installed_by: "usr_sam" });
    expect(logged).toContain(`Updated Claude Code in space ${SPACE} to ${pin}.`);
    // Current now: nothing more to do.
    await updates.bringCurrent(SPACE);
    expect(launcher.starts.filter((s) => s.argv[0] === "npm")).toHaveLength(2);
  });

  it("waits to update a harness until no job runs it, so a running process keeps the version it started with", async () => {
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "claude-code", enabled: true });
    const entry = findHarness("claude-code");
    const pin = entry?.install.kind === "npm" ? entry.install.version : "";
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by, acp_version) values ('claude-code', '2.1.0', 'x', 'usr_sam', '0.1.0')",
    );
    script = installScript(pin);
    runningJobs = 2;
    await updates.bringCurrent(SPACE, "claude-code");
    expect(launcher.starts.filter((s) => s.argv[0] === "npm")).toEqual([]);
    expect(logged).toContain(
      `Postponed updating Claude Code in space ${SPACE} to ${pin}: 2 jobs are running it.`,
    );
    expect(
      db.get<{ version: string }>("select version from harness_installs where harness = 'claude-code'")
        ?.version,
    ).toBe("2.1.0");
    // The next start with none running updates it.
    runningJobs = 0;
    await updates.bringCurrent(SPACE, "claude-code");
    expect(launcher.starts.filter((s) => s.argv[0] === "npm")).toHaveLength(2);
    expect(logged).toContain(`Updated Claude Code in space ${SPACE} to ${pin}.`);
  });

  it("leaves current installs and a vendor's own latest alone, and says when an update fails", async () => {
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('cursor', '2026.12.04-0a1b2c3', 'x', 'usr_sam')",
    );
    await updates.bringCurrent(SPACE);
    expect(launcher.starts).toEqual([]);
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.150.0', 'x', 'usr_sam')",
    );
    script = () => ({ code: 1, err: "network unreachable\n" });
    await expect(updates.bringCurrent(SPACE, "codex")).resolves.toBeUndefined();
    expect(logged.some((l) => l.startsWith(`Couldn't update Codex in space ${SPACE}`))).toBe(true);
  });

  it("won't update what isn't installed", async () => {
    await expect(call("usr_sam", "harnesses.update", { harness: "codex" })).rejects.toThrow(
      "isn't installed",
    );
  });

  it("removes the folder, the record and the pin, and leaves the rest of the file alone", async () => {
    const installRoot = join(dir, "harnesses");
    const codexDir = join(installRoot, "codex");
    const adapterDir = join(installRoot, "codex-acp");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(adapterDir);
    restart((_spaceId, harness) => join(installRoot, harness));
    writeFileSync(
      join(dir, "space.env.toml"),
      'version = 1\n\n[packages]\napk = ["ffmpeg"]\n\n[harnesses]\ncodex = "0.172.0"\nclaude-code = "2.1.333"\n\n[setup]\nscript = ".env/setup.sh"\n',
    );
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
    );
    const result = await call("usr_sam", "harnesses.remove", { harness: "codex" });
    expect(result).toEqual({ removed: true });
    expect(existsSync(codexDir)).toBe(false);
    expect(existsSync(adapterDir)).toBe(false);
    // On the host the server deletes the folder itself; no program runs for it.
    expect(launcher.starts).toEqual([]);
    expect(db.all("select * from harness_installs")).toEqual([]);
    expect(envFile()).toBe(
      'version = 1\n\n[packages]\napk = ["ffmpeg"]\n\n[harnesses]\nclaude-code = "2.1.333"\n\n[setup]\nscript = ".env/setup.sh"\n',
    );
    expect(installed).toEqual(["codex"]);
    await expect(call("usr_sam", "harnesses.remove", { harness: "codex" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(call("usr_priya", "harnesses.remove", { harness: "codex" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("models after an install changes", () => {
  type ModelsOut = { source: string; items: { id: string }[] };
  /** Codex's app server answers model/list with `listed`, after `answer` resolves; everything else installs `version`. */
  let listed: string[];
  let answer: Promise<void>;
  const prepareCodex = (version: string) => {
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "app-server") {
        process.onWrite = (record, proc) => {
          if (record.method === "initialize") proc.emit({ id: record.id, result: {} });
          if (record.method === "model/list") {
            const ids = [...listed];
            void answer.then(() =>
              proc.emit({
                id: record.id,
                result: { data: ids.map((id) => ({ id, displayName: id })), nextCursor: null },
              }),
            );
          }
        };
        return;
      }
      const result = installScript(version)(start, process);
      queueMicrotask(() => {
        if (result?.out) process.print(result.out);
        process.exit(result?.code ?? 0);
      });
    };
  };
  const codexModels = async () =>
    (await call("usr_priya", "harnesses.models", { harness: "codex" })) as ModelsOut;
  beforeEach(() => {
    listed = ["gpt-6.2-astra"];
    answer = Promise.resolve();
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by, acp_version) values ('codex', '0.150.0', 'x', 'usr_sam', '2.12.1')",
    );
  });

  it("asks the updated harness for its models instead of reusing the list from the version before", async () => {
    prepareCodex("0.172.0");
    expect((await codexModels()).items.map((m) => m.id)).toEqual(["gpt-6.2-astra"]);
    expect((await codexModels()).source).toBe("reported");

    listed = ["gpt-6.3-astra", "gpt-6.2-astra"];
    await call("usr_sam", "harnesses.update", { harness: "codex" });
    const after = await codexModels();
    expect(after).toMatchObject({ source: "harness" });
    expect(after.items.map((m) => m.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-astra"]);
  });

  it("forgets the list when the harness is updated by itself, reinstalled or removed", async () => {
    restart((_spaceId, harness) => join(dir, "harnesses", harness));
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    prepareCodex("0.172.0");
    modelReports.report(SPACE, "codex", {
      items: [{ id: "old", label: "Old", options: [] }],
      defaultModel: null,
    });
    await updates.bringCurrent(SPACE, "codex");
    expect(modelReports.get(SPACE, "codex")).toBeUndefined();
    modelReports.report(SPACE, "codex", {
      items: [{ id: "old", label: "Old", options: [] }],
      defaultModel: null,
    });
    await call("usr_sam", "harnesses.reinstall", { harness: "codex" });
    expect(modelReports.get(SPACE, "codex")).toBeUndefined();
    modelReports.report(SPACE, "codex", {
      items: [{ id: "old", label: "Old", options: [] }],
      defaultModel: null,
    });
    await call("usr_sam", "harnesses.remove", { harness: "codex" });
    expect(modelReports.get(SPACE, "codex")).toBeUndefined();
  });

  it("doesn't keep a list a probe of the version before finished after the update", async () => {
    prepareCodex("0.172.0");
    let release = () => {};
    answer = new Promise((r) => {
      release = r;
    });
    const before = codexModels();
    await vi.waitFor(() => expect(launcher.starts.some((s) => s.argv[1] === "app-server")).toBe(true));
    await call("usr_sam", "harnesses.update", { harness: "codex" });
    release();
    // The caller who asked still gets the answer; the space doesn't keep it.
    expect((await before).items.map((m) => m.id)).toEqual(["gpt-6.2-astra"]);
    expect(modelReports.get(SPACE, "codex")).toBeUndefined();
  });
});

describe("automatic harness upgrades", () => {
  const CODEX = "@openai/codex";
  const CODEX_ACP = "@agentclientprotocol/codex-acp";
  const codexInfo = async () =>
    (
      (await call("usr_sam", "harnesses.list", { checkUpdates: true })) as {
        items: harnessTools.HarnessInfo[];
      }
    ).items.find((i) => i.id === "codex");
  const installCodexAtPin = () =>
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by, acp_version) values ('codex', '0.172.0', 'x', 'usr_sam', '2.12.1')",
    );
  const npmTargets = () => launcher.starts.filter((s) => s.argv[0] === "npm").map((s) => s.argv.at(-1));

  it("defaults off, preserves previous latest opt-ins and restricts edits to admins", async () => {
    expect((await codexInfo())?.autoUpdate).toBe(false);
    db.run(`insert into space_settings (key, value) values ('harness_channels', '{"codex":"latest"}')`);
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "cursor", enabled: true });
    restart();
    expect((await codexInfo())?.autoUpdate).toBe(true);
    await expect(
      call("usr_sam", "harnesses.setAutoUpdate", { harness: "pi", enabled: true }),
    ).rejects.toThrow(/comes with TurnPanel/);
    await expect(
      call("usr_priya", "harnesses.setAutoUpdate", { harness: "codex", enabled: false }),
    ).rejects.toThrow();
  });

  it("moves the harness and its ACP package to their newest releases together", async () => {
    installCodexAtPin();
    newest = { [CODEX]: "0.180.0", [CODEX_ACP]: "2.13.0" };
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    const chosen = await codexInfo();
    expect(chosen).toMatchObject({
      autoUpdate: true,
      version: "0.172.0",
      pinnedVersion: "0.172.0",
      latestVersion: "0.180.0",
      latestAcpVersion: "2.13.0",
      updateAvailable: true,
    });
    script = installScript("0.180.0");
    await updates.bringCurrent(SPACE, "codex");
    expect(npmTargets()).toEqual([`${CODEX}@0.180.0`, `${CODEX_ACP}@2.13.0`]);
    expect(
      db.get<{ version: string; acp_version: string }>(
        "select version, acp_version from harness_installs where harness = 'codex'",
      ),
    ).toEqual({ version: "0.180.0", acp_version: "2.13.0" });
    expect(readHarnessPins(envFile()).get("codex")).toBe("0.180.0");
    expect(logged).toContain(`Updated Codex in space ${SPACE} to 0.180.0.`);
    expect(await codexInfo()).toMatchObject({ version: "0.180.0", updateAvailable: false });
  });

  it("updates when only the ACP package has a newer release", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by, acp_version) values ('codex', '0.180.0', 'x', 'usr_sam', '2.12.1')",
    );
    newest = { [CODEX]: "0.180.0", [CODEX_ACP]: "2.13.0" };
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    expect(await codexInfo()).toMatchObject({ updateAvailable: true });
  });

  it("keeps what the space has when the newest releases can't be looked up", async () => {
    installCodexAtPin();
    // The harness answers but its ACP package doesn't: never paired with one that wasn't looked up with it.
    newest = { [CODEX]: "0.180.0" };
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    const chosen = await codexInfo();
    expect(chosen).toMatchObject({ autoUpdate: true, latestVersion: null, updateAvailable: false });
    await updates.bringCurrent(SPACE, "codex");
    expect(launcher.starts).toEqual([]);
    await expect(call("usr_sam", "harnesses.update", { harness: "codex" })).rejects.toThrow(
      /couldn't look up Codex's newest release/,
    );
    expect(db.get<{ version: string }>("select version from harness_installs")?.version).toBe("0.172.0");
  });

  it("installs the newest releases, and the pins when they can't be looked up", async () => {
    restart((_spaceId, harness) => join(dir, "harnesses", harness));
    newest = { [CODEX]: "0.180.0", [CODEX_ACP]: "2.13.0" };
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    script = installScript("0.180.0");
    await call("usr_sam", "harnesses.install", { harness: "codex" });
    expect(npmTargets()).toEqual([`${CODEX}@0.180.0`, `${CODEX_ACP}@2.13.0`]);

    await call("usr_sam", "harnesses.remove", { harness: "codex" });
    launcher.starts.length = 0;
    newest = {};
    // The last answers are kept for ten minutes; past them the registry is asked again and doesn't answer.
    clockAt = new Date(clockAt.getTime() + 11 * 60_000);
    script = installScript("0.172.0");
    await call("usr_sam", "harnesses.install", { harness: "codex" });
    expect(npmTargets()).toEqual([`${CODEX}@0.172.0`, `${CODEX_ACP}@2.12.1`]);
  });

  it("keeps ordinary harness lists local until an update check is requested", async () => {
    installCodexAtPin();
    await call("usr_sam", "harnesses.list", {});
    expect(lookedUp).toEqual([]);
    await codexInfo();
    expect(lookedUp.sort()).toEqual([CODEX_ACP, CODEX]);
  });

  it("asks the registry at most once per package every ten minutes", async () => {
    installCodexAtPin();
    newest = { [CODEX]: "0.180.0", [CODEX_ACP]: "2.13.0" };
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    await Promise.all([codexInfo(), codexInfo(), updates.bringCurrent(SPACE)]);
    expect(lookedUp.sort()).toEqual([CODEX_ACP, CODEX]);
    clockAt = new Date(clockAt.getTime() + 11 * 60_000);
    await codexInfo();
    expect(lookedUp).toHaveLength(4);
  });

  it("says an update failed when the installed version isn't the newest release", async () => {
    installCodexAtPin();
    newest = { [CODEX]: "0.180.0", [CODEX_ACP]: "2.13.0" };
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    script = installScript("0.172.0");
    await expect(call("usr_sam", "harnesses.update", { harness: "codex" })).rejects.toThrow(
      /reports version 0\.172\.0, not the newest release, 0\.180\.0/,
    );
    expect(db.get<{ version: string }>("select version from harness_installs")?.version).toBe("0.172.0");
  });

  it("does not downgrade either package when a release tag moves backwards", async () => {
    installCodexAtPin();
    newest = { [CODEX]: "0.180.0", [CODEX_ACP]: "2.11.0" };
    await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled: true });
    await updates.bringCurrent(SPACE);
    expect((await codexInfo())?.updateAvailable).toBe(false);
    await call("usr_sam", "harnesses.update", { harness: "codex" });
    expect(npmTargets()).toEqual([]);
  });

  it("disabling persists across starts and manual upgrade waits for idle jobs", async () => {
    installCodexAtPin();
    newest = { [CODEX]: "0.180.0", [CODEX_ACP]: "2.13.0" };
    for (const enabled of [true, false])
      await call("usr_sam", "harnesses.setAutoUpdate", { harness: "codex", enabled });
    restart();
    await updates.bringCurrent(SPACE);
    await updates.bringCurrent(SPACE, "codex");
    expect(lookedUp).toEqual([]);
    runningJobs = 1;
    await expect(call("usr_sam", "harnesses.update", { harness: "codex" })).rejects.toThrow(/in use/);
    expect(npmTargets()).toEqual([]);
    runningJobs = 0;
    script = installScript("0.180.0");
    await call("usr_sam", "harnesses.update", { harness: "codex" });
    expect(npmTargets()).toEqual([`${CODEX}@0.180.0`, `${CODEX_ACP}@2.13.0`]);
    expect((await codexInfo())?.autoUpdate).toBe(false);
  });
});

describe("repairing", () => {
  const codexBinary = () => join(dir, "harnesses", "codex", "node_modules", ".bin", "codex");

  beforeEach(() => {
    restart((_spaceId, harness) => join(dir, "harnesses", harness));
  });

  const codexInstalled = () =>
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
    );
  const codexInfo = async () =>
    ((await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] }).items.find(
      (i) => i.id === "codex",
    );

  it("starts unchecked, and a check that runs says ok while one that fails says broken, in the harness's words", async () => {
    codexInstalled();
    expect((await codexInfo())?.health).toEqual({ state: "unchecked", problem: null, checkedAt: null });

    script = installScript("0.172.0");
    const ok = (await call("usr_priya", "harnesses.check", { harness: "codex" })) as harnessTools.HarnessInfo;
    expect(ok.health).toEqual({ state: "ok", problem: null, checkedAt: "2026-10-25T12:00:00.000Z" });
    expect(launcher.starts.at(-1)?.argv).toEqual([codexBinary(), "--version"]);

    script = () => ({ err: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'auth/context.js'", code: 1 });
    const broken = (await call("usr_priya", "harnesses.check", {
      harness: "codex",
    })) as harnessTools.HarnessInfo;
    expect(broken.health.state).toBe("broken");
    expect(broken.health.problem).toContain("ERR_MODULE_NOT_FOUND");
    expect((await codexInfo())?.health.state).toBe("broken");
  });

  it("records the version a check finds, so a harness that moved itself on shows what runs", async () => {
    codexInstalled();
    script = installScript("0.165.1");
    await call("usr_priya", "harnesses.check", { harness: "codex" });
    expect((await codexInfo())?.version).toBe("0.165.1");
  });

  it("won't check what isn't installed, and leaves a built-in harness to its jobs", async () => {
    await expect(call("usr_priya", "harnesses.check", { harness: "codex" })).rejects.toThrow(
      "isn't installed",
    );
    const pi = (await call("usr_priya", "harnesses.check", { harness: "pi" })) as harnessTools.HarnessInfo;
    expect(pi.health.state).toBe("unchecked");
    expect(launcher.starts).toEqual([]);
  });

  it("reinstalls from scratch: deletes the folder, then installs and checks it again", async () => {
    codexInstalled();
    script = () => ({ err: "broken", code: 1 });
    await call("usr_priya", "harnesses.check", { harness: "codex" });
    script = installScript("0.172.0");
    const info = (await call("usr_sam", "harnesses.reinstall", {
      harness: "codex",
    })) as harnessTools.HarnessInfo;
    // The folder goes through the file system; both Codex and its ACP package are then installed.
    expect(launcher.starts.map((s) => s.argv[0])).toEqual([codexBinary(), "npm", "npm", codexBinary()]);
    expect(info).toMatchObject({ installed: true, version: "0.172.0", health: { state: "ok" } });
  });

  it("keeps a harness whose reinstall failed listed as broken, so Reinstall is offered again", async () => {
    codexInstalled();
    script = (start) =>
      start.argv[0] === "npm" ? { err: "ETIMEDOUT registry.npmjs.org", code: 1 } : { code: 0 };
    await expect(call("usr_sam", "harnesses.reinstall", { harness: "codex" })).rejects.toThrow("ETIMEDOUT");
    const info = await codexInfo();
    expect(info).toMatchObject({ installed: true, health: { state: "broken" } });
    expect(info?.health.problem).toContain("Reinstalling failed");
  });

  it("is for space admins, for installed harnesses, and never for the built-in one", async () => {
    codexInstalled();
    await expect(call("usr_priya", "harnesses.reinstall", { harness: "codex" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call("usr_sam", "harnesses.reinstall", { harness: "claude-code" })).rejects.toThrow(
      "Install it instead",
    );
    await expect(call("usr_sam", "harnesses.reinstall", { harness: "pi" })).rejects.toThrow(
      "comes with TurnPanel",
    );
  });
});

describe("the [harnesses] table", () => {
  it("adds, replaces and removes pins without touching anything else", () => {
    const base = "# mine\nversion = 1\n\n[packages]\napk = []\n";
    const added = withHarnessPin(base, "claude-code", "2.1.333");
    expect(added).toBe(
      '# mine\nversion = 1\n\n[packages]\napk = []\n\n[harnesses]\nclaude-code = "2.1.333"\n',
    );
    const more = withHarnessPin(withHarnessPin(added, "codex", "0.172.0"), "claude-code", "2.2.0");
    expect([...readHarnessPins(more)]).toEqual([
      ["claude-code", "2.2.0"],
      ["codex", "0.172.0"],
    ]);
    expect(withoutHarnessPin(more, "codex")).toContain('claude-code = "2.2.0"');
    expect(withoutHarnessPin(more, "codex")).not.toContain("codex");
    expect(withHarnessPin("", "pi", "1.0")).toBe('version = 1\n\n[harnesses]\npi = "1.0"\n');
    expect(readHarnessPins('[harnesses]\n"odd name" = "1" # note\n').get("odd name")).toBe("1");
  });
});

describe("terminal text", () => {
  it("drops colours and hyperlink wrappers, keeping the visible link", () => {
    expect(plain(CLAUDE_LOGIN_OUTPUT)).toContain(`visit: ${CLAUDE_LOGIN_URL}\n`);
    expect(plain("\u001b[94mH8TX-INYJ0\u001b[0m")).toBe("H8TX-INYJ0");
  });

  it("reads setup-token's token whole, joining the lines it was wrapped onto, and waits for its end", () => {
    const pattern = "sk-ant-[A-Za-z0-9_-]+";
    const full = setupTokenOutput(TOKEN);
    expect(tokenOf(full, pattern)).toBe(TOKEN);
    // Half printed: the second line may still be coming.
    const cut = full.slice(0, full.indexOf(TOKEN.slice(78)) + 4);
    expect(tokenOf(cut, pattern)).toBeUndefined();
    expect(tokenOf(cut, pattern, true)).toBe(TOKEN.slice(0, 82));
    expect(tokenOf(`Your OAuth token (valid for 1 year):\n${TOKEN}\n\nStore this token`, pattern)).toBe(
      TOKEN,
    );
    expect(tokenOf("Paste code here if prompted > ", pattern)).toBeUndefined();
  });
});

describe("signing in", () => {
  beforeEach(() => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
    );
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('claude-code', '2.1.333', 'x', 'usr_sam')",
    );
  });

  it("starts a device-code login as the member's own user and returns the link and the code", async () => {
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "login") queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
    };
    const out = (await call("usr_priya", "harnesses.login", { harness: "codex" })) as ReturnType<
      typeof harnessTools.harnessLoginStart.parse
    >;
    expect(out).toMatchObject({
      flow: "device_code",
      url: "https://auth.openai.com/codex/device",
      userCode: "H8TX-INYJ0",
    });
    expect(out.instructions).toContain("H8TX-INYJ0");
    const start = launcher.starts[0];
    expect(start?.user).toBe("m-priya");
    expect(start?.argv).toEqual(["/opt/harnesses/codex/node_modules/.bin/codex", "login", "--device-auth"]);
    expect(start?.cwd).toBe("/home/m-priya");
    expect(start?.env.HOME).toBe("/home/m-priya/.turnpanel-login/codex");
    expect(accounts.get("usr_priya", "codex")).toMatchObject({ state: "pending", spaceId: "" });
  });

  it("shows an admin their own sign-in in a space they aren't a member of, as in Computer", async () => {
    members = [];
    accounts.recordState({
      personId: "usr_sam",
      harness: "codex",
      state: "signed_in",
      accountLabel: "ChatGPT",
    });
    const list = (await call("usr_sam", "harnesses.list", {})) as {
      items: { id: string; logins: { personId: string; state: string }[] }[];
    };
    expect(list.items.find((h) => h.id === "codex")?.logins).toEqual([
      expect.objectContaining({ personId: "usr_sam", state: "signed_in" }),
    ]);
  });

  it("keeps what a later check found when an earlier, slower check finishes after it", async () => {
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
    const statuses: FakeProcess[] = [];
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "login" && start.argv[2] === "status") statuses.push(process);
    };
    const slow = call("usr_priya", "harnesses.loginStatus", { harness: "codex" });
    await vi.waitFor(() => expect(statuses).toHaveLength(1));
    clockAt = new Date("2026-10-25T12:00:05Z");
    const fast = call("usr_priya", "harnesses.loginStatus", { harness: "codex" });
    await vi.waitFor(() => expect(statuses).toHaveLength(2));
    statuses[1]?.print("Logged in using ChatGPT\n");
    statuses[1]?.exit(0);
    await fast;
    statuses[0]?.exit(1);
    await slow;
    expect(accounts.get("usr_priya", "codex")).toMatchObject({ state: "signed_in", accountLabel: "ChatGPT" });
  });

  it("keeps the file Codex's login wrote as the person's sign-in for every space, and leaves no copy behind", async () => {
    const running = new Set<FakeProcess>();
    const seen: (string | undefined)[] = [];
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "login" && start.argv[2] === "--device-auth") {
        queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
        running.add(process);
      } else if (start.argv[1] === "login" && start.argv[2] === "status") {
        // The status check runs with the kept copy written into the home.
        seen.push(launcher.files.get(CODEX_FILE)?.text);
        queueMicrotask(() => {
          process.print("Logged in using ChatGPT\n");
          process.exit(0);
        });
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "codex" })) as { loginId: string };
    const pending = (await call("usr_priya", "harnesses.loginStatus", {
      harness: "codex",
      loginId: started.loginId,
    })) as { state: string };
    expect(pending.state).toBe("pending");
    // Nothing asks Codex while its login runs: the home may still hold an older copy.
    expect(seen).toEqual([]);
    // The person finishes on the page: Codex writes its file and ends.
    launcher.files.set(CODEX_LOGIN_FILE, { text: CODEX_AUTH, mode: 0o600, user: "m-priya" });
    for (const p of running) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    const done = (await call("usr_priya", "harnesses.loginStatus", {
      harness: "codex",
      loginId: started.loginId,
    })) as { state: string; accountLabel: string };
    expect(done).toMatchObject({ state: "signed_in", accountLabel: "ChatGPT" });
    expect(seen).toEqual([CODEX_AUTH]);
    expect(Buffer.from(accounts.credential("usr_priya", "codex")?.bytes ?? []).toString()).toBe(CODEX_AUTH);
    await vi.waitFor(() => expect(launcher.files.has(CODEX_FILE)).toBe(false));
    expect(launcher.files.has(CODEX_LOGIN_FILE)).toBe(false);
    expect(audit.actions()).toContain("harness.signed_in");
  });

  it("adds a Codex account only once its login left a new sign-in; one that left none changes nothing", async () => {
    const OLD_AUTH = JSON.stringify({ tokens: { access_token: "old-example-0123456789" } });
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(OLD_AUTH) });
    const running = new Set<FakeProcess>();
    launcher.prepare = (process, start) => {
      if (start.argv[2] === "--device-auth") {
        queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
        running.add(process);
      } else if (start.argv[1] === "login" && start.argv[2] === "status") {
        queueMicrotask(() => {
          process.print("Logged in using ChatGPT\n");
          process.exit(0);
        });
      }
    };
    const login = async (leaveFile: boolean) => {
      const started = (await call("usr_priya", "harnesses.login", {
        harness: "codex",
        newAccount: true,
      })) as {
        loginId: string;
      };
      if (leaveFile) launcher.files.set(CODEX_LOGIN_FILE, { text: CODEX_AUTH, mode: 0o600, user: "m-priya" });
      for (const p of running) p.exit(0);
      running.clear();
      await new Promise((r) => setTimeout(r, 10));
      return (await call("usr_priya", "harnesses.loginStatus", {
        harness: "codex",
        loginId: started.loginId,
      })) as {
        state: string;
      };
    };
    expect((await login(false)).state).toBe("signed_out");
    expect(saved.list("usr_priya", "codex").items.map((a) => a.active)).toEqual([true]);
    expect((await login(true)).state).toBe("signed_in");
    expect(saved.list("usr_priya", "codex").items.map((a) => a.active)).toEqual([false, true]);
    expect(Buffer.from(accounts.credential("usr_priya", "codex")?.bytes ?? []).toString()).toBe(CODEX_AUTH);
  });

  it("keeps a new Codex sign-in when another of the person's Codex processes runs and ends during the login", async () => {
    const OLD_AUTH = JSON.stringify({
      tokens: { access_token: "old-example" },
      last_refresh: "2026-10-20T00:00:00Z",
    });
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(OLD_AUTH) });
    const logins = new Set<FakeProcess>();
    const others: FakeProcess[] = [];
    launcher.prepare = (process, start) => {
      if (start.argv[2] === "--device-auth") {
        queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
        logins.add(process);
      } else if (start.argv[1] === "login" && start.argv[2] === "status") {
        queueMicrotask(() => {
          process.print("Logged in using ChatGPT\n");
          process.exit(0);
        });
      } else others.push(process);
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "codex" })) as { loginId: string };
    // The login writes its file; then a model list starts (the kept old copy goes into the home) and ends.
    launcher.files.set(CODEX_LOGIN_FILE, { text: CODEX_AUTH, mode: 0o600, user: "m-priya" });
    const models = call("usr_priya", "harnesses.models", { harness: "codex" }).catch(() => undefined);
    await vi.waitFor(() => expect(others).toHaveLength(1));
    expect(launcher.files.get(CODEX_FILE)?.text).toBe(OLD_AUTH);
    others[0]?.exit(1);
    await models;
    await vi.waitFor(() => expect(launcher.files.has(CODEX_FILE)).toBe(false));
    for (const p of logins) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    const done = (await call("usr_priya", "harnesses.loginStatus", {
      harness: "codex",
      loginId: started.loginId,
    })) as { state: string };
    expect(done.state).toBe("signed_in");
    expect(Buffer.from(accounts.credential("usr_priya", "codex")?.bytes ?? []).toString()).toBe(CODEX_AUTH);
  });

  it("says so when a file login ended but left no file", async () => {
    const running = new Set<FakeProcess>();
    launcher.prepare = (process, start) => {
      if (start.argv[2] === "--device-auth") {
        queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
        running.add(process);
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "codex" })) as { loginId: string };
    for (const p of running) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    const out = (await call("usr_priya", "harnesses.loginStatus", {
      harness: "codex",
      loginId: started.loginId,
    })) as { state: string; message: string };
    expect(out.state).toBe("signed_out");
    // It says where it looked (the login's own home) and that it waited, not only that something went wrong.
    expect(out.message).toContain("found no sign-in file at ~/.turnpanel-login/codex/.codex/auth.json");
    expect(out.message).toContain("after waiting 1 second.");
  });

  it("keeps a sign-in file that lands a moment after the login is seen ending", async () => {
    const running = new Set<FakeProcess>();
    launcher.prepare = (process, start) => {
      if (start.argv[2] === "--device-auth") {
        queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
        running.add(process);
      } else if (start.argv[1] === "login" && start.argv[2] === "status") {
        queueMicrotask(() => {
          process.print("Logged in using ChatGPT\n");
          process.exit(0);
        });
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "codex" })) as { loginId: string };
    for (const p of running) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    setTimeout(
      () => launcher.files.set(CODEX_LOGIN_FILE, { text: CODEX_AUTH, mode: 0o600, user: "m-priya" }),
      60,
    );
    const out = (await call("usr_priya", "harnesses.loginStatus", {
      harness: "codex",
      loginId: started.loginId,
    })) as { state: string };
    expect(out.state).toBe("signed_in");
    expect(Buffer.from(accounts.credential("usr_priya", "codex")?.bytes ?? []).toString()).toBe(CODEX_AUTH);
  });

  it("signs a second person in to Codex in a space where another is signed in, leaving the first one's alone", async () => {
    const SAM_AUTH = JSON.stringify({
      tokens: { access_token: "sam-access-0123456789abcdef" },
      last_refresh: "2026-10-24T12:00:00Z",
    });
    const SAM_FILE = "/home/m-sam/.codex/auth.json";
    accounts.saveSignIn({ personId: "usr_sam", harness: "codex", credential: Buffer.from(SAM_AUTH) });
    launcher.files.set(SAM_FILE, { text: SAM_AUTH, mode: 0o600, user: "m-sam" });
    const running = new Set<FakeProcess>();
    const logins: FakeStart[] = [];
    launcher.prepare = (process, start) => {
      if (start.argv[2] === "--device-auth") {
        logins.push(start);
        queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
        running.add(process);
      } else if (start.argv[1] === "login" && start.argv[2] === "status") {
        queueMicrotask(() => {
          process.print("Logged in using ChatGPT\n");
          process.exit(0);
        });
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "codex" })) as { loginId: string };
    // The login runs as Priya, in a home of her own, and saves where TurnPanel then looks.
    expect(logins[0]).toMatchObject({
      user: "m-priya",
      env: { HOME: "/home/m-priya/.turnpanel-login/codex" },
    });
    launcher.files.set(CODEX_LOGIN_FILE, { text: CODEX_AUTH, mode: 0o600, user: "m-priya" });
    for (const p of running) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    const out = (await call("usr_priya", "harnesses.loginStatus", {
      harness: "codex",
      loginId: started.loginId,
    })) as { state: string };
    expect(out.state).toBe("signed_in");
    expect(Buffer.from(accounts.credential("usr_priya", "codex")?.bytes ?? []).toString()).toBe(CODEX_AUTH);
    expect(Buffer.from(accounts.credential("usr_sam", "codex")?.bytes ?? []).toString()).toBe(SAM_AUTH);
    expect(launcher.files.get(SAM_FILE)?.text).toBe(SAM_AUTH);
  });

  it("says what went wrong reading a sign-in file back, without showing what is in it", async () => {
    const running = new Set<FakeProcess>();
    launcher.prepare = (process, start) => {
      if (start.argv[2] === "--device-auth") {
        queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
        running.add(process);
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "codex" })) as { loginId: string };
    launcher.files.set(CODEX_LOGIN_FILE, { text: CODEX_AUTH, mode: 0o600, user: "m-priya" });
    launcher.readFile = async () => {
      throw new Error("permission denied");
    };
    for (const p of running) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    const out = (await call("usr_priya", "harnesses.loginStatus", {
      harness: "codex",
      loginId: started.loginId,
    })) as { state: string; message: string };
    expect(out.state).toBe("signed_out");
    expect(out.message).toContain(
      "couldn't read the sign-in file at ~/.turnpanel-login/codex/.codex/auth.json (permission denied)",
    );
    expect(out.message).not.toContain("codex-access");
    expect(out.message).not.toContain("codex-refresh");
  });

  it("takes Claude Code's state from the token TurnPanel keeps, without running anything", async () => {
    const out = (await call("usr_priya", "harnesses.loginStatus", { harness: "claude-code" })) as {
      state: string;
    };
    expect(out.state).toBe("signed_out");
    accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(TOKEN) });
    const now = (await call("usr_priya", "harnesses.loginStatus", { harness: "claude-code" })) as {
      state: string;
    };
    expect(now.state).toBe("signed_in");
    expect(launcher.starts).toEqual([]);
  });

  it("lists Claude Code's models from Anthropic for a signed-in person, and the curated list otherwise", async () => {
    const asked: string[] = [];
    claudeFetch = async (url, init) => {
      asked.push(`${String(url)} ${new Headers(init?.headers).get("authorization")}`);
      return new Response(
        JSON.stringify({
          data: [{ id: "claude-fable-9", display_name: "Claude Fable 9", capabilities: {} }],
        }),
      );
    };
    type Out = { items: { id: string; label: string }[]; source: string };
    const before = (await call("usr_priya", "harnesses.models", { harness: "claude-code" })) as Out;
    expect(before.source).toBe("catalogue");
    expect(asked).toEqual([]);

    accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(TOKEN) });
    const after = (await call("usr_priya", "harnesses.models", { harness: "claude-code" })) as Out;
    expect(after.source).toBe("harness");
    expect(after.items.map((m) => m.label)).toEqual(["Default (recommended)", "Fable 9"]);
    expect(asked).toEqual([`https://api.anthropic.com/v1/models?limit=1000 Bearer ${TOKEN}`]);
    expect(launcher.starts).toEqual([]);
  });

  it("runs setup-token: shows the link, sends the pasted code, and keeps the token it prints", async () => {
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "setup-token") {
        queueMicrotask(() => process.print(CLAUDE_LOGIN_OUTPUT));
        const typed: string[] = [];
        process.write = async (data) => {
          // It runs on a terminal, where Enter is a carriage return, sent on its own so it isn't part of the paste.
          expect(start.pty).toEqual({ cols: 1000, rows: 50 });
          typed.push(String(data));
          if (typed.length < 2) return;
          expect(typed).toEqual(["abc#xyz", "\r"]);
          // Its terminal is 80 columns wide, so the token comes wrapped.
          process.print(setupTokenOutput(TOKEN));
          queueMicrotask(() => process.exit(0));
        };
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "claude-code" })) as {
      loginId: string;
      url: string;
      userCode: string | null;
      flow: string;
    };
    expect(started).toMatchObject({ flow: "copy_code", url: CLAUDE_LOGIN_URL, userCode: null });
    expect(launcher.starts[0]?.argv).toEqual([
      "/opt/harnesses/claude-code/node_modules/.bin/claude",
      "setup-token",
    ]);
    const done = (await call("usr_priya", "harnesses.login", {
      harness: "claude-code",
      loginId: started.loginId,
      code: " abc#xyz ",
    })) as { state: string; instructions: string };
    expect(done).toMatchObject({ state: "signed_in" });
    expect(done.instructions).toContain("every space");
    expect(JSON.stringify(done)).not.toContain(TOKEN);
    expect(Buffer.from(accounts.credential("usr_priya", "claude-code")?.bytes ?? []).toString()).toBe(TOKEN);
    // Nothing about it was written into the home.
    expect(launcher.files.size).toBe(0);
    expect(audit.events.find((e) => e.action === "harness.signed_in")?.details).toMatchObject({
      harness: "claude-code",
      scope: "person",
    });
  });

  it("adds a second Claude Code account with newAccount, keeping the first; signing out forgets both", async () => {
    const FIRST = `sk-ant-oat01-${"Fi7_st-0".repeat(12)}AA`;
    accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(FIRST) });
    launcher.prepare = (process, start) => {
      if (start.argv[1] !== "setup-token") return;
      queueMicrotask(() => process.print(CLAUDE_LOGIN_OUTPUT));
      let typed = 0;
      process.write = async () => {
        typed += 1;
        if (typed < 2) return;
        process.print(setupTokenOutput(TOKEN));
        queueMicrotask(() => process.exit(0));
      };
    };
    const started = (await call("usr_priya", "harnesses.login", {
      harness: "claude-code",
      newAccount: true,
    })) as { loginId: string };
    const done = (await call("usr_priya", "harnesses.login", {
      harness: "claude-code",
      loginId: started.loginId,
      code: "abc#xyz",
    })) as { state: string };
    expect(done.state).toBe("signed_in");
    expect(Buffer.from(accounts.credential("usr_priya", "claude-code")?.bytes ?? []).toString()).toBe(TOKEN);
    const list = saved.list("usr_priya", "claude-code");
    expect(list.items.map((a) => a.active)).toEqual([false, true]);
    await saved.switchTo("usr_priya", "claude-code", list.items[0]?.id ?? "");
    expect(Buffer.from(accounts.credential("usr_priya", "claude-code")?.bytes ?? []).toString()).toBe(FIRST);

    await call("usr_priya", "harnesses.logout", { harness: "claude-code" });
    expect(saved.list("usr_priya", "claude-code").items).toEqual([]);
    expect(accounts.credential("usr_priya", "claude-code")).toBeUndefined();
  });

  it("reads the token off the screen, where a redraw skips letters that were already showing", async () => {
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "setup-token") {
        queueMicrotask(() => process.print(CLAUDE_LOGIN_OUTPUT));
        process.write = async (data) => {
          if (String(data) !== "\r") return;
          // Claude Code redraws only changed cells: the "o" of "oat01" was already in that column, so it moves over it.
          process.print(
            `\r\u001b[2Kabcdefgo\r\u001b[32msk-ant-\u001b[1C${TOKEN.slice(8)}\u001b[39m\r\n\r\nStore\u001b[1Cthis\u001b[1Ctoken.\r\n`,
          );
          queueMicrotask(() => process.exit(0));
        };
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "claude-code" })) as {
      loginId: string;
    };
    const done = (await call("usr_priya", "harnesses.login", {
      harness: "claude-code",
      loginId: started.loginId,
      code: "abc#xyz",
    })) as { state: string };
    expect(done).toMatchObject({ state: "signed_in" });
    expect(Buffer.from(accounts.credential("usr_priya", "claude-code")?.bytes ?? []).toString()).toBe(TOKEN);
  });

  it("asks for the code again when the harness refuses it and keeps waiting, and says so when it gave up", async () => {
    let refusals = 0;
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "setup-token") {
        queueMicrotask(() => process.print(CLAUDE_LOGIN_OUTPUT));
        process.write = async (data) => {
          // The code is answered when its Enter comes.
          if (String(data) !== "\r") return;
          refusals++;
          process.print("Invalid code. Paste code here if prompted > ");
          if (refusals === 2) process.exit(1);
        };
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "claude-code" })) as {
      loginId: string;
    };
    const again = (await call("usr_priya", "harnesses.login", {
      harness: "claude-code",
      loginId: started.loginId,
      code: "wrong#one",
    })) as { state: string; instructions: string };
    expect(again).toMatchObject({ state: "pending" });
    expect(again.instructions).toContain("paste it again");
    const ended = (await call("usr_priya", "harnesses.login", {
      harness: "claude-code",
      loginId: started.loginId,
      code: "wrong#two",
    })) as { state: string; instructions: string };
    expect(ended).toMatchObject({ state: "signed_out" });
    expect(ended.instructions).toContain("Start again");
    await expect(
      call("usr_priya", "harnesses.login", { harness: "claude-code", loginId: started.loginId, code: "x" }),
    ).rejects.toThrow("has ended");
  });

  it("signs Grok in and checks it in Grok's home folder of its own, where its jobs look", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('grok', '1.0.97', 'x', 'usr_sam')",
    );
    const grokFile = "/home/m-priya/.grok-turnpanel/.grok/auth.json";
    const grokLoginFile = "/home/m-priya/.turnpanel-login/grok/.grok-turnpanel/.grok/auth.json";
    const running = new Set<FakeProcess>();
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "login") {
        // What `grok login --device-auth` 1.0.97 prints.
        queueMicrotask(() =>
          process.print(
            "\nTo sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=QWER-TY12\n\nConfirm this code in your browser:\n\n  QWER-TY12\n\nWaiting for authorization...\n",
          ),
        );
        running.add(process);
      } else if (start.argv[1] === "models") {
        const signedIn = launcher.files.has(grokFile);
        queueMicrotask(() => {
          // `grok models` exits 0 either way.
          process.print(signedIn ? "You are logged in with grok.com.\n" : "You are not authenticated.\n");
          process.exit(0);
        });
      }
    };
    const out = (await call("usr_priya", "harnesses.login", { harness: "grok" })) as {
      url: string;
      userCode: string | null;
      loginId: string;
    };
    expect(out).toMatchObject({
      url: "https://accounts.x.ai/oauth2/device?user_code=QWER-TY12",
      userCode: "QWER-TY12",
    });
    const login = launcher.starts.find((s) => s.argv[1] === "login");
    expect(login?.argv.slice(1)).toEqual(["login", "--device-auth"]);
    expect(login?.env).toMatchObject({
      HOME: "/home/m-priya/.turnpanel-login/grok/.grok-turnpanel",
      GROK_DISABLE_AUTOUPDATER: "1",
    });
    const before = (await call("usr_priya", "harnesses.loginStatus", { harness: "grok" })) as {
      state: string;
    };
    expect(before.state).toBe("signed_out");
    launcher.files.set(grokLoginFile, {
      text: '{"token":"grok-example-token-0123456789"}',
      mode: 0o600,
      user: "m-priya",
    });
    for (const p of running) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
    const after = (await call("usr_priya", "harnesses.loginStatus", {
      harness: "grok",
      loginId: out.loginId,
    })) as {
      state: string;
    };
    expect(after.state).toBe("signed_in");
    expect(launcher.starts.filter((s) => s.argv[1] === "models").map((s) => s.env.HOME)).toEqual([
      "/home/m-priya/.grok-turnpanel",
    ]);
    await vi.waitFor(() => expect(launcher.files.has(grokFile)).toBe(false));
  });

  it("returns a device link without waiting for a code when the harness prints none (Cursor)", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('cursor', '2026.08.11', 'x', 'usr_sam')",
    );
    const link =
      "https://cursor.com/loginDeepControl?challenge=abc&uuid=00000000-0000-4000-8000-000000000000&mode=login";
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "login")
        queueMicrotask(() => process.print(`Open this link to sign in:\n${link}\n`));
    };
    const before = Date.now();
    const out = (await call("usr_priya", "harnesses.login", { harness: "cursor" })) as {
      flow: string;
      url: string;
      userCode: string | null;
      instructions: string;
    };
    expect(Date.now() - before).toBeLessThan(900);
    expect(out).toMatchObject({ flow: "device_code", url: link, userCode: null });
    expect(out.instructions).toBe("Open the link and sign in. This page updates when you're signed in.");
    // Cursor's sign-in is the person's, for every space, and its login keeps it in a file, not a keychain.
    expect(accounts.get("usr_priya", "cursor")).toMatchObject({ state: "pending" });
    expect(accounts.get("usr_priya", "cursor", SPACE)).toBeUndefined();
    expect(launcher.starts.find((x) => x.argv[1] === "login")?.env.AGENT_CLI_CREDENTIAL_STORE).toBe("file");
  });

  describe("Antigravity, a copy-code sign-in kept as a file", () => {
    const AGY_LINK =
      "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=example.apps.googleusercontent.com&code_challenge=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=xyz";
    // What `agy acp --login` 1.5.0 prints before it reads the code from stdin.
    const AGY_LOGIN_OUTPUT = `Open this link in a browser to log in with Google:\n\n  ${AGY_LINK}\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n`;
    const AGY_TOKEN = JSON.stringify({
      token: { access_token: "ya29.example-0123456789", refresh_token: "1//example-0123456789" },
      auth_method: "consumer",
      id_token_email: "priya@example.org",
    });
    const agyFile = "/home/m-priya/.antigravity-turnpanel/antigravity-cli/antigravity-oauth-token";
    const agyLoginFile =
      "/home/m-priya/.turnpanel-login/antigravity/.antigravity-turnpanel/antigravity-cli/antigravity-oauth-token";

    beforeEach(() => {
      db.run(
        "insert into harness_installs (harness, version, installed_at, installed_by) values ('antigravity', '1.5.0', 'x', 'usr_sam')",
      );
    });

    it("shows Google's link, sends the pasted code, and keeps the file it writes for every space", async () => {
      const typed: string[] = [];
      launcher.prepare = (process, start) => {
        if (start.argv[1] !== "acp") return;
        queueMicrotask(() => process.print(AGY_LOGIN_OUTPUT));
        process.write = async (data) => {
          typed.push(String(data));
          launcher.files.set(agyLoginFile, { text: AGY_TOKEN, mode: 0o600, user: "m-priya" });
          process.print("Logged in as priya@example.org\n");
          queueMicrotask(() => process.exit(0));
        };
      };
      const started = (await call("usr_priya", "harnesses.login", { harness: "antigravity" })) as {
        loginId: string;
        url: string;
        flow: string;
        instructions: string;
      };
      expect(started).toMatchObject({ flow: "copy_code", url: AGY_LINK });
      expect(started.instructions).toContain("paste it here");
      const login = launcher.starts[0];
      expect(login?.argv).toEqual([
        "/opt/harnesses/antigravity/.local/bin/agy",
        "acp",
        "--login",
        "--disable-telemetry",
        "--gemini-dir",
        ".antigravity-turnpanel",
      ]);
      // A home of the login's own; an SSH session so agy writes a file, not the keyring.
      expect(login?.env).toMatchObject({
        HOME: "/home/m-priya/.turnpanel-login/antigravity",
        SSH_CONNECTION: expect.any(String),
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
      });
      expect(login?.pty).toBeUndefined();

      const done = (await call("usr_priya", "harnesses.login", {
        harness: "antigravity",
        loginId: started.loginId,
        code: " 4/0Aexample-code ",
      })) as { state: string; instructions: string };
      expect(typed).toEqual(["4/0Aexample-code\n"]);
      expect(done).toMatchObject({ state: "signed_in" });
      expect(done.instructions).toContain("every space");
      expect(JSON.stringify(done)).not.toContain("ya29");
      expect(Buffer.from(accounts.credential("usr_priya", "antigravity")?.bytes ?? []).toString()).toBe(
        AGY_TOKEN,
      );
      expect(accounts.get("usr_priya", "antigravity")).toMatchObject({
        state: "signed_in",
        accountLabel: "priya@example.org",
      });
      expect(launcher.files.has(agyLoginFile)).toBe(false);
      expect(launcher.files.has(agyFile)).toBe(false);
      expect(audit.actions()).toContain("harness.signed_in");
    });

    it("ends the attempt when Google refuses the code, keeping nothing", async () => {
      launcher.prepare = (process, start) => {
        if (start.argv[1] !== "acp") return;
        queueMicrotask(() => process.print(AGY_LOGIN_OUTPUT));
        process.write = async () => {
          process.print(
            `couldn't log in: token exchange failed: oauth2: "invalid_grant" "Invalid code verifier."\n`,
          );
          queueMicrotask(() => process.exit(1));
        };
      };
      const started = (await call("usr_priya", "harnesses.login", { harness: "antigravity" })) as {
        loginId: string;
      };
      const done = (await call("usr_priya", "harnesses.login", {
        harness: "antigravity",
        loginId: started.loginId,
        code: "4/0Aold-code",
      })) as { state: string; instructions: string };
      expect(done.state).toBe("signed_out");
      expect(done.instructions).toContain("invalid_grant");
      expect(done.instructions).toContain("new link");
      expect(accounts.credential("usr_priya", "antigravity")).toBeUndefined();
    });
  });

  it("counts a saved key as signed in when the status command only knows the sign-in", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('opencode', '1.19.4', 'x', 'usr_sam')",
    );
    script = () => ({ out: "No accounts found\n", code: 0 });
    const out = (await call("usr_priya", "harnesses.loginStatus", { harness: "opencode" })) as {
      state: string;
    };
    expect(out.state).toBe("signed_out");
    keyEnv = { ANTHROPIC_API_KEY: "tp_ph_placeholder" };
    const now = (await call("usr_priya", "harnesses.loginStatus", { harness: "opencode" })) as {
      state: string;
    };
    expect(now.state).toBe("signed_in");
    // The status command doesn't get the key's variable: it asks about the sign-in.
    expect(launcher.starts.at(-1)?.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("names the OpenCode account its status command lists", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('opencode', '1.19.4', 'x', 'usr_sam')",
    );
    script = () => ({ out: "* Garden Club  priya@example.com  org_1\n", code: 0 });
    const out = (await call("usr_priya", "harnesses.loginStatus", { harness: "opencode" })) as {
      state: string;
      accountLabel: string | null;
    };
    expect(out).toMatchObject({ state: "signed_in", accountLabel: "priya@example.com" });
  });

  it("counts Codex's API key as signed in, without a sign-in", async () => {
    const before = (await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(before.items.find((i) => i.id === "codex")?.logins[0]?.state).toBe("unknown");
    keyEnv = { CODEX_API_KEY: "tp_ph_placeholder" };
    const after = (await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(after.items.find((i) => i.id === "codex")?.logins[0]?.state).toBe("signed_in");
  });

  it("labels a Codex sign-in with the email its own file names, wherever the account shows", async () => {
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const idToken = `${part({ alg: "RS256" })}.${part({ email: "priya@example.org" })}.c2ln`;
    const auth = JSON.stringify({
      tokens: { id_token: idToken, access_token: "codex-access-0123456789abcdef" },
      last_refresh: "2026-10-25T12:00:00Z",
    });
    // A sign-in kept before labels were read, which Codex's status called "ChatGPT".
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
    accounts.replaceCredential("usr_priya", "codex", Buffer.from(auth), 1);
    accounts.recordState({
      personId: "usr_priya",
      harness: "codex",
      state: "signed_in",
      accountLabel: "ChatGPT",
    });
    const list = (await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(list.items.find((h) => h.id === "codex")?.logins).toEqual([
      expect.objectContaining({ personId: "usr_priya", accountLabel: "priya@example.org" }),
    ]);
    expect(accounts.get("usr_priya", "codex")?.accountLabel).toBe("priya@example.org");
    // The status command says less than the file; the file's email stays.
    script = (start) =>
      start.argv[1] === "login" && start.argv[2] === "status"
        ? { out: "Logged in using ChatGPT\n", code: 0 }
        : { code: start.argv.includes("app-server") ? 1 : 0 };
    expect(await call("usr_priya", "harnesses.loginStatus", { harness: "codex" })).toMatchObject({
      state: "signed_in",
      accountLabel: "priya@example.org",
    });
    expect(accounts.get("usr_priya", "codex")?.accountLabel).toBe("priya@example.org");
    // The Usage widget names the same account, and nothing of the credential.
    const usage = (await call("usr_priya", "harnesses.usage", {})) as { items: harnessTools.HarnessUsage[] };
    const row = usage.items.find((item) => item.harness === "codex");
    expect(row?.account).toBe("priya@example.org");
    expect(JSON.stringify(usage)).not.toContain("codex-access");
    expect(JSON.stringify(list)).not.toContain(idToken);
    // Another person sees that Priya is signed in, never as whom.
    const theirs = (await call("usr_sam", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(JSON.stringify(theirs)).not.toContain("priya@example.org");
  });

  it("checks the state on demand, as the person's own user with the kept copy, and records only the status", async () => {
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
    script = (start) => (start.argv[2] === "status" ? { out: "Not logged in\n", code: 1 } : { code: 0 });
    const out = (await call("usr_priya", "harnesses.loginStatus", { harness: "codex" })) as {
      state: string;
      checkedAt: string;
    };
    expect(out).toMatchObject({ state: "signed_out", checkedAt: "2026-10-25T12:00:00.000Z" });
    expect(launcher.starts[0]).toMatchObject({
      user: "m-priya",
      argv: ["/opt/harnesses/codex/node_modules/.bin/codex", "login", "status"],
    });
    expect(accounts.get("usr_priya", "codex")).toMatchObject({ state: "signed_out", accountLabel: null });
    await vi.waitFor(() => expect(launcher.files.has(CODEX_FILE)).toBe(false));
  });

  it("says so when the harness gives no link, and for harnesses that sign in another way", async () => {
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "login") queueMicrotask(() => process.exit(1));
    };
    await expect(call("usr_priya", "harnesses.login", { harness: "codex" })).rejects.toThrow(
      "didn't give a sign-in link",
    );
    await expect(call("usr_priya", "harnesses.login", { harness: "pi" })).rejects.toThrow("needs no sign-in");
    await expect(call("usr_priya", "harnesses.login", { harness: "cursor" })).rejects.toThrow(
      "isn't installed",
    );
  });

  it("keeps one person's sign-in attempt from another", async () => {
    launcher.prepare = (process, start) => {
      if (start.argv[1] === "login") {
        queueMicrotask(() => process.print(CODEX_DEVICE_OUTPUT));
      }
    };
    const started = (await call("usr_priya", "harnesses.login", { harness: "codex" })) as { loginId: string };
    await expect(
      call("usr_lee", "harnesses.loginStatus", { harness: "codex", loginId: started.loginId }),
    ).rejects.toThrow("has ended");
    await expect(
      call("usr_lee", "harnesses.login", { harness: "codex", loginId: started.loginId, code: "x" }),
    ).rejects.toThrow("has ended");
  });
});

describe("one account in every space", () => {
  beforeEach(() => {
    for (const d of [db, otherDb]) {
      d.run(
        "insert into harness_installs (harness, version, installed_at, installed_by) values ('claude-code', '2.1.333', 'x', 'usr_sam')",
      );
    }
  });

  it("shows a sign-in made in one space in every other", async () => {
    accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(TOKEN) });
    for (const space of [SPACE, OTHER]) {
      const list = (await registry.call({
        principal: session("usr_priya"),
        tool: "harnesses.list",
        space,
        input: {},
      })) as { items: harnessTools.HarnessInfo[] };
      const claude = list.items.find((i) => i.id === "claude-code");
      expect(claude?.accountScope).toBe("person");
      expect(claude?.logins).toEqual([
        expect.objectContaining({ personId: "usr_priya", state: "signed_in" }),
      ]);
      // Nothing any tool returns holds the token.
      expect(JSON.stringify(list)).not.toContain(TOKEN);
    }
    const lee = (await registry.call({
      principal: session("usr_lee"),
      tool: "harnesses.list",
      space: OTHER,
      input: {},
    })) as { items: harnessTools.HarnessInfo[] };
    expect(lee.items.find((i) => i.id === "claude-code")?.logins[0]?.state).toBe("unknown");
  });

  it("lists the person's accounts with a space to sign in from, and an admin sees no account names", async () => {
    accounts.recordState({
      personId: "usr_priya",
      harness: "codex",
      state: "signed_in",
      accountLabel: "ChatGPT",
    });
    accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(TOKEN) });
    const mine = (await registry.call({
      principal: session("usr_priya"),
      tool: "harnesses.accounts",
      input: {},
    })) as { items: harnessTools.HarnessAccount[] };
    expect(mine.items.map((i) => i.harness)).toEqual([
      "claude-code",
      "codex",
      "opencode",
      "cursor",
      "grok",
      "antigravity",
    ]);
    expect(mine.items.find((i) => i.harness === "codex")).toMatchObject({
      state: "signed_in",
      accountLabel: "ChatGPT",
      method: "sign_in",
    });
    expect(mine.items.find((i) => i.harness === "claude-code")?.signInSpace).toEqual({
      id: SPACE,
      name: "Alpha",
    });
    expect(mine.items.find((i) => i.harness === "cursor")).toMatchObject({ accountScope: "person" });
    expect(JSON.stringify(mine)).not.toContain(TOKEN);

    const asAdmin = (await registry.call({
      principal: session("usr_ada"),
      tool: "harnesses.accounts",
      input: { personId: "usr_priya" },
    })) as { items: harnessTools.HarnessAccount[] };
    expect(asAdmin.items.find((i) => i.harness === "codex")).toMatchObject({
      state: "signed_in",
      accountLabel: null,
    });
    await expect(
      registry.call({
        principal: session("usr_sam"),
        tool: "harnesses.accounts",
        input: { personId: "usr_priya" },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("signs out in every space, and lets an organization admin remove someone's sign-in but no one else", async () => {
    accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(TOKEN) });
    await expect(
      registry.call({
        principal: session("usr_sam"),
        tool: "harnesses.logout",
        input: { harness: "claude-code", personId: "usr_priya" },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(accounts.credential("usr_priya", "claude-code")).toBeDefined();
    await registry.call({
      principal: session("usr_ada"),
      tool: "harnesses.logout",
      input: { harness: "claude-code", personId: "usr_priya" },
    });
    expect(accounts.get("usr_priya", "claude-code")).toBeUndefined();
    const event = audit.events.find((e) => e.action === "harness.signed_out");
    expect(event?.details).toMatchObject({ harness: "claude-code", personId: "usr_priya" });
    await expect(
      registry.call({
        principal: session("usr_priya"),
        tool: "harnesses.logout",
        input: { harness: "claude-code" },
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("signs out of a provider key saved for every space", async () => {
    personSecrets.put({
      personId: "usr_priya",
      name: "CODEX_API_KEY",
      value: "sk-example-0123456789",
      binding: { mode: "proxy", hosts: ["api.openai.com"], placeholderEnv: "CODEX_API_KEY" },
    });
    await registry.call({
      principal: session("usr_priya"),
      tool: "harnesses.logout",
      input: { harness: "codex" },
    });
    expect(personSecrets.list("usr_priya")).toEqual([]);
    // Cursor's is the person's too now: nothing kept means nothing to sign out of, in any space.
    await expect(
      registry.call({
        principal: session("usr_priya"),
        tool: "harnesses.logout",
        input: { harness: "cursor" },
      }),
    ).rejects.toThrow("no Cursor sign-in");
  });
});

describe("who sees whose sign-in", () => {
  beforeEach(() => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
    );
    accounts.recordState({
      personId: "usr_priya",
      harness: "codex",
      state: "signed_in",
      accountLabel: "priya@example.org",
      at: "t",
    });
    accounts.recordState({ personId: "usr_lee", harness: "codex", state: "signed_out", at: "t" });
  });

  it("shows an admin everyone's state but only a person's own account", async () => {
    const list = (await call("usr_sam", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    const logins = list.items.find((i) => i.id === "codex")?.logins ?? [];
    expect(logins.map((l) => [l.personId, l.state, l.accountLabel])).toEqual([
      ["usr_sam", "unknown", null],
      ["usr_priya", "signed_in", null],
      ["usr_lee", "signed_out", null],
    ]);
  });

  it("shows a member only their own, with the account", async () => {
    const list = (await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(list.items.find((i) => i.id === "codex")?.logins).toEqual([
      { personId: "usr_priya", state: "signed_in", accountLabel: "priya@example.org", checkedAt: "t" },
    ]);
  });
});

describe("permission modes", () => {
  it("lets an admin choose a mode, remembers it for the space, and records the change", async () => {
    const out = await call("usr_sam", "harnesses.setPermissionMode", {
      harness: "claude-code",
      mode: "acceptEdits",
    });
    expect(out).toEqual({ harness: "claude-code", mode: "acceptEdits", previous: "default" });
    expect(
      JSON.parse(
        db.get<{ value: string }>("select value from space_settings where key = 'permission_modes'")?.value ??
          "{}",
      ),
    ).toEqual({
      "claude-code": "acceptEdits",
    });
    expect(audit.actions()).toContain("job.harness_permission_changed");
    const event = audit.events.find((e) => e.action === "job.harness_permission_changed");
    expect(event?.details).toEqual({ harness: "claude-code", from: "default", to: "acceptEdits" });
    const list = (await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
    expect(list.items.find((i) => i.id === "claude-code")?.permissionMode).toBe("acceptEdits");
    const again = await call("usr_sam", "harnesses.setPermissionMode", {
      harness: "claude-code",
      mode: "plan",
    });
    expect(again).toMatchObject({ previous: "acceptEdits" });
  });

  it("refuses a mode the harness doesn't have, and anyone but an admin", async () => {
    await expect(
      call("usr_sam", "harnesses.setPermissionMode", { harness: "claude-code", mode: "yolo" }),
    ).rejects.toThrow("permission modes");
    await expect(
      call("usr_priya", "harnesses.setPermissionMode", { harness: "claude-code", mode: "plan" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(audit.actions()).not.toContain("job.harness_permission_changed");
  });

  it("offers Always allow on every harness, unless an admin turned it off", async () => {
    const list = async () =>
      ((await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] }).items;
    for (const h of await list())
      expect(
        h.permissionModes.filter((m) => m.label === "Always allow").map((m) => m.risk),
        h.id,
      ).toEqual(["high"]);
    await call("usr_sam", "harnesses.setPermissionMode", { harness: "grok", mode: "always" });
    expect((await list()).find((h) => h.id === "grok")?.permissionMode).toBe("always");

    alwaysAllowed = false;
    const grok = (await list()).find((h) => h.id === "grok");
    expect(grok?.permissionModes.map((m) => m.id)).toEqual(["ask", "accept-edits", "auto"]);
    // The space's earlier choice gives way to the safest mode while it is off.
    expect(grok?.permissionMode).toBe("ask");
    await expect(
      call("usr_sam", "harnesses.setPermissionMode", { harness: "claude-code", mode: "bypassPermissions" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("account allowances", () => {
  it("isolates callers, coalesces probes, caches readings and retains stale results on failure", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
    );
    for (const personId of ["usr_priya", "usr_sam"])
      accounts.saveSignIn({ personId, harness: "codex", credential: Buffer.from(CODEX_AUTH) });
    script = (start, process) => {
      if (!start.argv.includes("app-server")) return { code: 0 };
      process.onWrite = (message) => {
        if (message.method === "initialize") process.emit({ id: message.id, result: {} });
        if (message.method === "account/rateLimits/read")
          process.emit({
            id: message.id,
            result: {
              rateLimits: {
                primary: {
                  usedPercent: start.user === "m-priya" ? 15 : 60,
                  windowDurationMins: 300,
                  resetsAt: 1792929600,
                },
              },
            },
          });
      };
      return undefined;
    };
    const read = async (person: string, refresh = false) =>
      (
        (await call(person, "harnesses.usage", { refresh })) as { items: harnessTools.HarnessUsage[] }
      ).items.find((item) => item.harness === "codex");
    const [first, same] = await Promise.all([read("usr_priya"), read("usr_priya")]);
    expect(first?.windows[0]?.usedPercent).toBe(15);
    expect(same).toEqual(first);
    expect(launcher.starts.filter((start) => start.argv.includes("app-server"))).toHaveLength(1);
    expect((await read("usr_sam"))?.windows[0]?.usedPercent).toBe(60);
    await read("usr_priya");
    expect(launcher.starts.filter((start) => start.argv.includes("app-server"))).toHaveLength(2);
    // A refresh right after a reading reuses it: the provider's usage endpoint is rate limited per account.
    await read("usr_priya", true);
    expect(launcher.starts.filter((start) => start.argv.includes("app-server"))).toHaveLength(2);
    clockAt = new Date(clockAt.getTime() + 2 * 60_000 + 1);
    const refreshed = await read("usr_priya", true);
    expect(launcher.starts.filter((start) => start.argv.includes("app-server"))).toHaveLength(3);
    // Without one, a reading stands for 15 minutes, and so does a failed attempt.
    clockAt = new Date(clockAt.getTime() + 14 * 60_000);
    await read("usr_priya");
    expect(launcher.starts.filter((start) => start.argv.includes("app-server"))).toHaveLength(3);
    clockAt = new Date(clockAt.getTime() + 60_000 + 1);
    script = () => ({ code: 1 });
    const failed = await read("usr_priya");
    expect(failed).toMatchObject({
      stale: true,
      windows: first?.windows,
      checkedAt: refreshed?.checkedAt,
    });
    // Why it failed, not only that it did: the same reason a harness with nothing kept shows.
    expect(failed?.note).toMatch(/^\S.*\. Showing the last reported limits\.$/);
    expect(failed?.note).not.toMatch(/^Refresh failed/);
    expect(failed?.untilNextJob).toBeFalsy();
    const starts = launcher.starts.length;
    clockAt = new Date(clockAt.getTime() + 60_000);
    await read("usr_priya");
    expect(launcher.starts).toHaveLength(starts);
    accounts.recordState({ personId: "usr_priya", harness: "codex", state: "signed_out" });
    expect(await read("usr_priya")).toMatchObject({ status: "signed_out", windows: [] });
  });

  it("gets a usable non-Claude burn sample through paced refreshes during fan-out", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
    );
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
    let used = 50;
    script = (start, process) => {
      if (!start.argv.includes("app-server")) return { code: 0 };
      process.onWrite = (message) => {
        if (message.method === "initialize") process.emit({ id: message.id, result: {} });
        if (message.method === "account/rateLimits/read")
          process.emit({
            id: message.id,
            result: {
              rateLimits: {
                primary: { usedPercent: used, resetsAt: Date.parse("2026-10-25T15:00:00Z") / 1000 },
              },
            },
          });
      };
      return undefined;
    };
    const read = async () =>
      (
        (await call("usr_priya", "harnesses.usage", { refresh: true })) as {
          items: harnessTools.HarnessUsage[];
        }
      ).items.find((item) => item.harness === "codex");
    expect((await read())?.windows[0]?.minutesToLimit).toBeNull();
    used = 60;
    clockAt = new Date(clockAt.getTime() + 60_000);
    expect((await read())?.windows[0]?.usedPercent).toBe(50); // The two-minute gate still holds.
    clockAt = new Date(clockAt.getTime() + 60_000);
    expect((await read())?.windows[0]?.minutesToLimit).toBeNull();
    used = 70;
    clockAt = new Date(clockAt.getTime() + 120_000);
    expect((await read())?.windows[0]).toMatchObject({
      remainingPercent: 30,
      burnPercentPerMinute: 5,
      minutesToLimit: 6,
    });
  });

  it("discards an in-flight allowance read when the account switches before its answer", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
    );
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
    let switching = true;
    script = (start, process) => {
      if (!start.argv.includes("app-server")) return { code: 0 };
      process.onWrite = (message) => {
        if (message.method === "initialize") process.emit({ id: message.id, result: {} });
        if (message.method === "account/rateLimits/read") {
          if (switching) {
            switching = false;
            clockAt = new Date(clockAt.getTime() + 60_000);
            accounts.saveSignIn({
              personId: "usr_priya",
              harness: "codex",
              credential: Buffer.from(CODEX_AUTH),
            });
          }
          process.emit({
            id: message.id,
            result: {
              rateLimits: {
                primary: { usedPercent: 90, resetsAt: Date.parse("2026-10-25T15:00:00Z") / 1000 },
              },
            },
          });
        }
      };
      return undefined;
    };
    const read = async () =>
      ((await call("usr_priya", "harnesses.usage", {})) as { items: harnessTools.HarnessUsage[] }).items.find(
        (item) => item.harness === "codex",
      );
    expect(await read()).toMatchObject({ status: "unavailable", windows: [], account: null });
    expect((await read())?.windows[0]).toMatchObject({
      usedPercent: 90,
      remainingPercent: 10,
      minutesToLimit: null,
    });
  });

  describe("snapshots", () => {
    let used: number;
    beforeEach(() => {
      db.run(
        "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
      );
      accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
      used = 15;
      script = (start, process) => {
        if (!start.argv.includes("app-server")) return { code: 0 };
        process.onWrite = (message) => {
          if (message.method === "initialize") process.emit({ id: message.id, result: {} });
          if (message.method === "account/rateLimits/read")
            process.emit({
              id: message.id,
              result: {
                rateLimits: {
                  primary: {
                    usedPercent: used,
                    windowDurationMins: 300,
                    resetsAt: Date.parse("2026-10-25T17:00:00Z") / 1000,
                  },
                  secondary: {
                    usedPercent: 4,
                    windowDurationMins: 10080,
                    resetsAt: Date.parse("2026-10-30T08:00:00Z") / 1000,
                  },
                },
              },
            });
        };
        return undefined;
      };
    });
    const read = async (input: Record<string, unknown> = {}) =>
      (
        (await call("usr_priya", "harnesses.usage", input)) as { items: harnessTools.HarnessUsage[] }
      ).items.find((item) => item.harness === "codex");
    const probes = () => launcher.starts.filter((start) => start.argv.includes("app-server")).length;

    it("keeps each account's last reading across a restart, with when it was fetched", async () => {
      const first = await read();
      expect(first).toMatchObject({ status: "reported", checkedAt: "2026-10-25T12:00:00.000Z" });
      expect(fetched).toEqual(["usr_priya/codex"]);
      restart();
      clockAt = new Date(clockAt.getTime() + 5 * 60_000);
      // Within its fifteen minutes the kept reading stands: nothing is asked of Codex after the restart.
      expect(await read()).toMatchObject({
        windows: [{ usedPercent: 15 }, { usedPercent: 4 }],
        checkedAt: first?.checkedAt,
      });
      expect(probes()).toBe(1);
      // Older, and with Codex unreachable, it is still shown, marked as from before the failed refresh.
      restart();
      clockAt = new Date(clockAt.getTime() + 20 * 60_000);
      script = () => ({ code: 1 });
      expect(await read()).toMatchObject({
        status: "reported",
        stale: true,
        windows: [{ usedPercent: 15 }, { usedPercent: 4 }],
        checkedAt: first?.checkedAt,
      });
    });

    it("answers from the last snapshot at once and refreshes it in the background", async () => {
      await read();
      clockAt = new Date(clockAt.getTime() + 20 * 60_000);
      used = 30;
      fetched = [];
      // Stale-while-revalidate: the old numbers now, marked as being refreshed.
      const early = await read({ stale: true });
      expect(early).toMatchObject({ refreshing: true, checkedAt: "2026-10-25T12:00:00.000Z" });
      expect(early?.windows[0]?.usedPercent).toBe(15);
      await vi.waitFor(() => expect(fetched).toEqual(["usr_priya/codex"]));
      expect(probes()).toBe(2);
      // Every window that asks next shares that one fetch.
      const after = await read({ stale: true });
      expect(after?.refreshing).toBeUndefined();
      expect(after?.windows[0]?.usedPercent).toBe(30);
      expect(after?.checkedAt).toBe(clockAt.toISOString());
      expect(probes()).toBe(2);
    });

    it("reads a harness never read before rather than answer with nothing", async () => {
      expect(await read({ stale: true })).toMatchObject({
        status: "reported",
        windows: [{ usedPercent: 15 }, {}],
      });
      expect(probes()).toBe(1);
    });

    it("lists every account, the others with their last snapshot from while they were in use", async () => {
      await read();
      const [personal] = saved.list("usr_priya", "codex").items;
      saved.update("usr_priya", "codex", personal?.id ?? "", { name: "Personal" });
      // A second account beside it is now the one in use.
      clockAt = new Date(clockAt.getTime() + 60_000);
      saved.stashActive("usr_priya", "codex");
      accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
      used = 70;
      const row = await read({ allAccounts: true });
      expect(row).toMatchObject({ accounts: 2, windows: [{ usedPercent: 70 }, {}] });
      expect(row?.allAccounts).toEqual([
        expect.objectContaining({ active: true, status: "reported", checkedAt: clockAt.toISOString() }),
        expect.objectContaining({
          id: personal?.id,
          name: "Personal",
          active: false,
          status: "reported",
          checkedAt: "2026-10-25T12:00:00.000Z",
          windows: [
            expect.objectContaining({ usedPercent: 15 }),
            expect.objectContaining({ usedPercent: 4 }),
          ],
          note: "As of when this account was last in use.",
        }),
      ]);
      expect(row?.allAccounts?.[0]?.windows[0]?.usedPercent).toBe(70);
      // Without asking, and for a job, only the account in use.
      expect((await read())?.allAccounts).toBeUndefined();
    });
  });

  describe("Claude Code", () => {
    const claudeCode = async (person = "usr_priya", refresh = false, space = SPACE) =>
      (
        (await registry.call({
          principal: session(person),
          tool: "harnesses.usage",
          space,
          input: { refresh },
        })) as { items: harnessTools.HarnessUsage[] }
      ).items.find((item) => item.harness === "claude-code");
    let sent: (string | null)[];
    let answers: (() => Response)[];
    /** What Claude's profile answers, kept apart from the usage answers; a setup-token is refused by default. */
    let profile: () => Response;
    let profileReads: number;
    /** What Claude Code's start-up call answers; it refuses too unless a test says otherwise. */
    let bootstrap: () => Response;
    let bootstrapReads: number;
    beforeEach(() => {
      for (const d of [db, otherDb])
        d.run(
          "insert into harness_installs (harness, version, installed_at, installed_by) values ('claude-code', '2.1.333', 'x', 'usr_sam')",
        );
      accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(TOKEN) });
      sent = [];
      answers = [];
      profile = () => new Response("{}", { status: 403 });
      profileReads = 0;
      bootstrap = () => new Response("{}", { status: 403 });
      bootstrapReads = 0;
      claudeFetch = async (url, init) => {
        if (String(url).endsWith("/api/oauth/profile")) {
          profileReads += 1;
          return profile();
        }
        if (String(url).endsWith("/api/claude_cli/bootstrap")) {
          bootstrapReads += 1;
          return bootstrap();
        }
        sent.push(new Headers(init?.headers).get("authorization"));
        const next = answers.shift();
        if (!next) throw new Error("offline");
        return next();
      };
    });
    const usageAnswer = (used: number) => () =>
      Response.json({
        five_hour: { utilization: used, resets_at: "2026-10-25T15:00:00Z" },
        seven_day: { utilization: 10, resets_at: "2026-10-30T08:00:00Z" },
        seven_day_opus: null,
      });

    it("reads limits and resets from Claude with the kept token, once per account, without starting the CLI", async () => {
      answers.push(usageAnswer(42));
      const row = await claudeCode();
      expect(row).toMatchObject({
        status: "reported",
        stale: false,
        windows: [
          { id: "five_hour", label: "5 hours", usedPercent: 42, resetsAt: "2026-10-25T15:00:00.000Z" },
          { id: "seven_day", label: "Weekly", usedPercent: 10, resetsAt: "2026-10-30T08:00:00.000Z" },
        ],
      });
      expect(sent).toEqual([`Bearer ${TOKEN}`]);
      expect(JSON.stringify(row)).not.toContain(TOKEN);
      // Another space within the minute shares the account's reading instead of asking Claude again.
      expect((await claudeCode("usr_priya", true, OTHER))?.windows[0]?.usedPercent).toBe(42);
      expect(sent).toHaveLength(1);
      expect(launcher.starts).toHaveLength(0);
    });

    it("ties the reading to the account's email from Claude's profile, read once per token", async () => {
      profile = () =>
        Response.json({ account: { email: "priya@example.org" }, organization: { name: "Example" } });
      answers.push(usageAnswer(42));
      const row = await claudeCode();
      expect(row).toMatchObject({ status: "reported", account: "priya@example.org" });
      expect(JSON.stringify(row)).not.toContain(TOKEN);
      // Kept as the sign-in's label, so the Tools page shows it too, and not asked for again.
      expect(accounts.get("usr_priya", "claude-code")?.accountLabel).toBe("priya@example.org");
      const list = (await call("usr_priya", "harnesses.list", {})) as { items: harnessTools.HarnessInfo[] };
      expect(list.items.find((h) => h.id === "claude-code")?.logins).toEqual([
        expect.objectContaining({ personId: "usr_priya", accountLabel: "priya@example.org" }),
      ]);
      await claudeCode("usr_priya", true);
      expect(profileReads).toBe(1);
    });

    it("names a setup-token's account from Claude Code's start-up call when the profile refuses it", async () => {
      // A setup-token only grants inference: the profile refuses it (the default here), the start-up call doesn't.
      bootstrap = () =>
        Response.json({ oauth_account: { account_uuid: "acc_1", account_email: "priya@example.org" } });
      answers.push(usageAnswer(42));
      const row = await claudeCode();
      expect(row).toMatchObject({ status: "reported", account: "priya@example.org" });
      expect(JSON.stringify(row)).not.toContain(TOKEN);
      expect(accounts.get("usr_priya", "claude-code")?.accountLabel).toBe("priya@example.org");
      await claudeCode("usr_priya", true);
      expect([profileReads, bootstrapReads]).toEqual([1, 1]);
    });

    it("names the account in use, and how many there are, and follows a switch at once", async () => {
      const SECOND = `sk-ant-oat01-${"Hn3_vK-5".repeat(12)}AA`;
      bootstrap = () => Response.json({ oauth_account: { account_email: "priya@example.org" } });
      answers.push(usageAnswer(42));
      expect(await claudeCode()).toMatchObject({ account: "priya@example.org", accounts: 1 });
      // A second account, signed in beside the first: it is the one in use now.
      saved.stashActive("usr_priya", "claude-code");
      accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(SECOND) });
      bootstrap = () => Response.json({ oauth_account: { account_email: "priya.work@example.org" } });
      answers.push(usageAnswer(10));
      expect(await claudeCode("usr_priya", true)).toMatchObject({
        account: "priya.work@example.org",
        accounts: 2,
      });
      const [first] = saved.list("usr_priya", "claude-code").items;
      expect(first).toMatchObject({ accountLabel: "priya@example.org", active: false });
      // Not named yet; its numbers are its own, not the first account's.
      expect(await claudeCode("usr_priya")).toMatchObject({
        accountName: null,
        windows: [{ usedPercent: 10 }, {}],
      });
      // Named by the person: the widget calls it that, and the numbers are the account's own.
      saved.update("usr_priya", "claude-code", first?.id ?? "", { name: "Personal" });
      await saved.switchTo("usr_priya", "claude-code", first?.id ?? "");
      answers.push(usageAnswer(42));
      const row = await claudeCode("usr_priya", true);
      expect(row).toMatchObject({ account: "priya@example.org", accounts: 2, accountName: "Personal" });
      expect(row?.windows[0]?.usedPercent).toBe(42);
      expect(JSON.stringify(row)).not.toContain(SECOND);
    });

    it("reads every account with its own kept token, and says which needs signing in again", async () => {
      const SECOND = `sk-ant-oat01-${"Hn3_vK-5".repeat(12)}AA`;
      const byToken: Record<string, number> = { [TOKEN]: 42, [SECOND]: 10 };
      claudeFetch = async (_url, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        sent.push(auth);
        const used = byToken[auth.replace("Bearer ", "")];
        if (used === undefined) return new Response("{}", { status: 401 });
        return usageAnswer(used)();
      };
      const usage = async (refresh = false) =>
        (
          (await registry.call({
            principal: session("usr_priya"),
            tool: "harnesses.usage",
            space: SPACE,
            input: { allAccounts: true, refresh },
          })) as { items: harnessTools.HarnessUsage[] }
        ).items.find((item) => item.harness === "claude-code");
      await usage();
      const [personal] = saved.list("usr_priya", "claude-code").items;
      saved.update("usr_priya", "claude-code", personal?.id ?? "", { name: "Personal" });
      clockAt = new Date(clockAt.getTime() + 60_000);
      saved.stashActive("usr_priya", "claude-code");
      accounts.saveSignIn({ personId: "usr_priya", harness: "claude-code", credential: Buffer.from(SECOND) });
      const [, work] = saved.list("usr_priya", "claude-code").items;
      saved.update("usr_priya", "claude-code", work?.id ?? "", { name: "Work" });
      const row = await usage(true);
      expect(row?.allAccounts?.map((a) => [a.name, a.active, a.status, a.windows[0]?.usedPercent])).toEqual([
        ["Work", true, "reported", 10],
        ["Personal", false, "reported", 42],
      ]);
      expect(row?.allAccounts?.[1]?.checkedAt).toBe(clockAt.toISOString());
      expect(sent).toContain(`Bearer ${TOKEN}`);
      expect(JSON.stringify(row)).not.toContain(TOKEN);
      expect(JSON.stringify(row)).not.toContain(SECOND);
      // Another window within the minute shares those readings.
      const count = sent.length;
      await usage();
      expect(sent).toHaveLength(count);
      // The account Claude refuses now needs a sign-in, and says so instead of failing silently.
      delete byToken[TOKEN];
      clockAt = new Date(clockAt.getTime() + 20 * 60_000);
      const refused = (await usage(true))?.allAccounts?.find((a) => !a.active);
      expect(refused).toMatchObject({ name: "Personal", status: "expired", stale: true });
      expect(refused?.windows[0]?.usedPercent).toBe(42);
      // One whose kept sign-in is gone altogether is signed out.
      cluster.run("update saved_accounts set credential = null, nonce = null where id = ?", [
        personal?.id ?? "",
      ]);
      expect((await usage(true))?.allAccounts?.find((a) => !a.active)).toMatchObject({
        status: "signed_out",
        note: "No sign-in is kept for this account. Sign in again to use it.",
      });
    });

    it("shows no account when Claude won't say whose token it is", async () => {
      answers.push(usageAnswer(42));
      // Still counted, so with several the widget can name it by the person's own name.
      expect(await claudeCode()).toMatchObject({ status: "reported", account: null, accounts: 1 });
      await claudeCode("usr_priya", true);
      // A refusal from both is final for that token.
      expect(profileReads).toBe(1);
      expect(bootstrapReads).toBe(1);
      expect(accounts.get("usr_priya", "claude-code")?.accountLabel).toBeNull();
    });

    it("says to sign in again when Claude refuses the kept token", async () => {
      answers.push(() => new Response(`{"error":"bad token ${TOKEN}"}`, { status: 401 }));
      const row = await claudeCode();
      expect(row).toMatchObject({ status: "expired", windows: [] });
      expect(row?.note).toMatch(/sign-in has expired\. Sign in again/);
      expect(JSON.stringify(row)).not.toContain(TOKEN);
      expect(launcher.starts).toHaveLength(0);
    });

    it("keeps the last limits while rate limited and waits for Retry-After before asking again", async () => {
      answers.push(
        usageAnswer(42),
        () => new Response("", { status: 429, headers: { "retry-after": "600" } }),
      );
      await claudeCode();
      clockAt = new Date(clockAt.getTime() + 61_000);
      const limited = await claudeCode();
      expect(limited).toMatchObject({ status: "reported", stale: true, retryAt: "2026-10-25T12:11:01.000Z" });
      expect(limited?.windows[0]?.usedPercent).toBe(42);
      expect(limited?.note).toMatch(/checked less often/);
      await claudeCode("usr_priya", true);
      expect(sent).toHaveLength(2);
      clockAt = new Date("2026-10-25T12:11:02Z");
      answers.push(usageAnswer(55));
      expect(await claudeCode("usr_priya", true)).toMatchObject({ status: "reported", stale: false });
      expect(sent).toHaveLength(3);
    });

    it("shows a rate-limited state, not an error, when there is nothing to keep", async () => {
      answers.push(() => new Response("", { status: 429 }));
      expect(await claudeCode()).toMatchObject({
        status: "rate_limited",
        windows: [],
        retryAt: "2026-10-25T12:01:00.000Z",
      });
      expect(launcher.starts).toHaveLength(0);
    });

    it("falls back to the CLI when Claude's endpoint can't answer", async () => {
      answers.push(() => new Response("", { status: 503 }));
      script = (_start, process) => {
        process.onWrite = (message) => {
          if (message.type !== "control_request") return;
          const id =
            (message.request as { subtype: string }).subtype === "initialize" ? "usage-init" : "usage-read";
          process.emit({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: id,
              response:
                id === "usage-read"
                  ? { rate_limits: { five_hour: { utilization: 30, resets_at: 1792929600 } } }
                  : {},
            },
          });
        };
        return undefined;
      };
      expect(await claudeCode()).toMatchObject({
        status: "reported",
        windows: [{ id: "five_hour", usedPercent: 30 }],
      });
      expect(launcher.starts).toHaveLength(1);
    });
  });

  it("asks once per account, whichever space the reading is wanted in", async () => {
    for (const d of [db, otherDb])
      d.run(
        "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
      );
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
    script = (start, process) => {
      if (!start.argv.includes("app-server")) return { code: 0 };
      process.onWrite = (message) => {
        if (message.method === "initialize") process.emit({ id: message.id, result: {} });
        if (message.method === "account/rateLimits/read")
          process.emit({
            id: message.id,
            result: { rateLimits: { primary: { usedPercent: 15, windowDurationMins: 300 } } },
          });
      };
      return undefined;
    };
    const read = (space: string) =>
      registry.call({ principal: session("usr_priya"), tool: "harnesses.usage", space, input: {} });
    await read(SPACE);
    await read(OTHER);
    expect(launcher.starts.filter((start) => start.argv.includes("app-server"))).toHaveLength(1);
  });

  it("shows a Claude setup-token's limits from the person's last job, and only theirs", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('claude-code', '2.1.311', 'x', 'usr_sam')",
    );
    for (const personId of ["usr_priya", "usr_sam"])
      accounts.saveSignIn({ personId, harness: "claude-code", credential: Buffer.from("sk-ant-oat01-demo") });
    // A setup-token's get_usage succeeds with every window null.
    script = (start, process) => {
      if (!start.argv.includes("stream-json")) return { code: 0 };
      process.onWrite = (message) =>
        process.emit({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: { rate_limits_available: true, rate_limits: { five_hour: null, seven_day: null } },
          },
        });
      return undefined;
    };
    const read = async (person: string) =>
      ((await call(person, "harnesses.usage", {})) as { items: harnessTools.HarnessUsage[] }).items.find(
        (item) => item.harness === "claude-code",
      );
    expect(await read("usr_priya")).toMatchObject({ status: "unavailable", windows: [] });
    clockAt = new Date(clockAt.getTime() + 60_000);
    const generation = accounts.get("usr_priya", "claude-code")?.signedInAt ?? "unknown";
    usageReports.report(
      "m-priya",
      "claude-code",
      [
        { id: "five_hour", label: "5 hours", usedPercent: 16, resetsAt: "2026-10-25T14:00:00.000Z" },
        { id: "seven_day", label: "Weekly", usedPercent: 30, resetsAt: "2026-10-24T00:00:00.000Z" },
      ],
      generation,
    );
    // The cached empty probe doesn't hide the newer job reading; a window that has since reset reads as unused.
    expect(await read("usr_priya")).toMatchObject({
      status: "reported",
      checkedAt: clockAt.toISOString(),
      note: "As of your last Claude Code job.",
      windows: [
        { id: "five_hour", usedPercent: 16, resetsAt: "2026-10-25T14:00:00.000Z" },
        { id: "seven_day", usedPercent: 0, resetsAt: null },
      ],
    });
    expect(await read("usr_sam")).toMatchObject({ status: "unavailable", windows: [] });
    db.run(
      `insert into jobs (id, harness, owner_id, created_by, status, created_at, updated_at)
       values (?, 'claude-code', 'usr_priya', ?, 'running', ?, ?)`,
      [
        "job_usage",
        JSON.stringify({ type: "person", id: "usr_priya" }),
        clockAt.toISOString(),
        clockAt.toISOString(),
      ],
    );
    const jobRead = () =>
      registry.call({
        principal: jobToken("usr_priya", SPACE, "job_usage"),
        tool: "harnesses.usage",
        space: SPACE,
        input: {},
      }) as Promise<{ items: harnessTools.HarnessUsage[] }>;
    const firstJob = await jobRead();
    expect(firstJob.items).toHaveLength(1);
    expect(firstJob.items[0]).toMatchObject({
      harness: "claude-code",
      runningSubagents: 3,
      windows: [
        expect.objectContaining({
          remainingPercent: 84,
          resetsAt: "2026-10-25T14:00:00.000Z",
          burnPercentPerMinute: null,
        }),
        expect.anything(),
      ],
    });
    clockAt = new Date(clockAt.getTime() + 60_000);
    usageReports.report(
      "m-priya",
      "claude-code",
      [{ id: "five_hour", label: "5 hours", usedPercent: 26, resetsAt: "2026-10-25T14:00:00.000Z" }],
      generation,
    );
    expect((await jobRead()).items[0]?.windows[0]).toMatchObject({
      remainingPercent: 74,
      burnPercentPerMinute: null,
      minutesToLimit: null,
    });
    expect(warningReadings.at(-1)).toEqual({
      person: "usr_priya",
      harness: "claude-code",
      windows: (await jobRead()).items[0]?.windows,
    });
    // An old but still displayed snapshot cannot raise a new warning.
    clockAt = new Date(clockAt.getTime() + 180_000);
    const beforeStale = warningReadings.length;
    expect((await read("usr_priya"))?.windows[0]?.usedPercent).toBe(26);
    expect(warningReadings).toHaveLength(beforeStale);
    // A reading from before the current sign-in belongs to the account that was signed out.
    clockAt = new Date(clockAt.getTime() + 60_000);
    accounts.saveSignIn({
      personId: "usr_priya",
      harness: "claude-code",
      credential: Buffer.from("sk-ant-oat01-new"),
    });
    // The old process keeps reporting after the switch. Its generation must never enter the new account.
    usageReports.report(
      "m-priya",
      "claude-code",
      [{ id: "five_hour", label: "5 hours", usedPercent: 99, resetsAt: "2026-10-25T14:00:00.000Z" }],
      generation,
    );
    const afterSwitch = warningReadings.length;
    expect(await read("usr_priya")).toMatchObject({ status: "unavailable", windows: [] });
    expect(warningReadings).toHaveLength(afterSwitch);
  });

  it("logs a failed read and says why on the card", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('codex', '0.172.0', 'x', 'usr_sam')",
    );
    accounts.saveSignIn({ personId: "usr_priya", harness: "codex", credential: Buffer.from(CODEX_AUTH) });
    script = (start) => (start.argv.includes("app-server") ? { code: 1 } : { code: 0 });
    const result = (await call("usr_priya", "harnesses.usage", {})) as { items: harnessTools.HarnessUsage[] };
    const note = result.items.find((item) => item.harness === "codex")?.note ?? "";
    expect(note).toMatch(/^Could not read account limits: .+/);
    expect(logged).toEqual([
      `codex usage read failed in space ${SPACE}: ${note.replace("Could not read account limits: ", "")}`,
    ]);
  });

  it("reads Antigravity's limits with the kept sign-in, and keeps the last ones once it has run out", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('antigravity', '1.5.20', 'x', 'usr_sam')",
    );
    const file = JSON.stringify({ token: { access_token: "ya29.kept", expiry: "2026-10-25T13:00:00Z" } });
    accounts.saveSignIn({ personId: "usr_priya", harness: "antigravity", credential: Buffer.from(file) });
    accounts.recordState({
      personId: "usr_priya",
      harness: "antigravity",
      state: "signed_in",
      accountLabel: null,
    });
    const seen: (string | undefined)[] = [];
    antigravityReading = async (kept) => {
      seen.push(kept);
      return {
        kind: "windows",
        windows: [
          {
            id: "gemini-5h",
            label: "Gemini · 5 hours",
            usedPercent: 25,
            resetsAt: "2026-10-25T15:00:00.000Z",
          },
        ],
      };
    };
    const read = async (refresh = false) =>
      (
        (await call("usr_priya", "harnesses.usage", { refresh })) as { items: harnessTools.HarnessUsage[] }
      ).items.find((item) => item.harness === "antigravity");
    expect(await read()).toMatchObject({
      status: "reported",
      windows: [{ id: "gemini-5h", label: "Gemini · 5 hours", usedPercent: 25 }],
    });
    expect(seen).toEqual([file]);
    clockAt = new Date(clockAt.getTime() + 2 * 60_000 + 1);
    antigravityReading = async () => ({ kind: "expired" });
    const kept = await read(true);
    expect(kept).toMatchObject({ stale: true, windows: [{ id: "gemini-5h", usedPercent: 25 }] });
    expect(kept?.note).toContain("next Antigravity job");
    // Only the next job brings newer numbers, so the widget doesn't offer a retry that can't help.
    expect(kept?.untilNextJob).toBe(true);
    expect(JSON.stringify(kept)).not.toContain("ya29");
  });

  it("lists every harness without pretending missing allowance queries are zero usage", async () => {
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by) values ('cursor', 'demo', 'x', 'usr_sam')",
    );
    const result = (await call("usr_priya", "harnesses.usage", {})) as { items: harnessTools.HarnessUsage[] };
    expect(result.items).toHaveLength(7);
    expect(result.items.find((item) => item.harness === "cursor")).toMatchObject({
      status: "unsupported",
      windows: [],
    });
    expect(result.items.find((item) => item.harness === "codex")).toMatchObject({
      status: "not_installed",
      windows: [],
    });
    expect(launcher.starts).toHaveLength(0);
  });
});

describe("agent provisioning", () => {
  const ensure = async (spaces: string[], who = "usr_sam", model?: string) =>
    (
      (await registry.call({
        principal: session(who),
        tool: "harnesses.ensure",
        input: { harness: "codex", spaces, model },
      })) as { items: harnessTools.PreparedHarness[] }
    ).items;
  it("deduplicates, leaves denied spaces alone and verifies the caller independently on retry", async () => {
    script = installScript("0.172.0");
    const first = await ensure([SPACE, OTHER, SPACE]);
    expect(first).toMatchObject([
      { space: SPACE, status: "sign_in_required", installed: true, changed: true },
      { space: OTHER, status: "denied", installed: null, changed: false },
    ]);
    expect(installed).toEqual(["codex"]);
    expect(otherDb.get("select * from harness_installs")).toBeUndefined();
    const retry = await ensure([OTHER], "usr_ada");
    expect(retry).toMatchObject([{ status: "sign_in_required", changed: true }]);
    expect(await ensure([SPACE], "usr_priya")).toMatchObject([
      { status: "sign_in_required", changed: false },
    ]);
    keyEnv = { CODEX_API_KEY: "tp_ph_placeholder" };
    const ready = await ensure([SPACE, OTHER], "usr_ada");
    expect(ready.map((i) => i.status)).toEqual(["ready", "ready"]);
    expect(JSON.stringify(ready)).not.toMatch(/placeholder|accountLabel|usr_/);
    expect(installed).toEqual(["codex", "codex"]);
  });
  it("doesn't hold a job back for a newer release, only for an install older than the tested one", async () => {
    keyEnv = { CODEX_API_KEY: "tp_ph_placeholder" };
    newest = { "@openai/codex": "0.180.0", "@agentclientprotocol/codex-acp": "2.13.0" };
    db.run(
      "insert into harness_installs (harness, version, installed_at, installed_by, acp_version) values ('codex', '0.172.0', 'x', 'usr_sam', '2.12.1')",
    );
    script = () => ({ code: 0, out: "codex-cli 0.172.0\n" });
    const listed = (await call("usr_sam", "harnesses.list", { checkUpdates: true })) as {
      items: harnessTools.HarnessInfo[];
    };
    expect(listed.items.find((i) => i.id === "codex")?.updateAvailable).toBe(true);
    expect(await ensure([SPACE])).toMatchObject([{ status: "ready", changed: false }]);
    script = () => ({ code: 0, out: "codex-cli 0.150.0\n" });
    expect(await ensure([SPACE])).toMatchObject([{ status: "update_required", changed: false }]);
    script = () => ({ code: 0, out: "codex-cli 0.172.0\n" });
    db.run("update harness_installs set acp_version = '2.0.0' where harness = 'codex'");
    expect(await ensure([SPACE])).toMatchObject([{ status: "update_required", changed: false }]);
  });
  it("enforces model policy before installing and never lets a job install", async () => {
    db.run("insert into space_settings(key,value) values('subagent_harnesses',?)", [
      JSON.stringify([{ harness: "codex", models: ["gpt-a"] }]),
    ]);
    expect(
      await call("usr_sam", "harnesses.prepare", { harness: "codex", model: "gpt-b", forWorker: true }),
    ).toMatchObject({ status: "denied", changed: false });
    await expect(
      registry.call({
        principal: jobToken("usr_sam", SPACE),
        space: SPACE,
        tool: "harnesses.prepare",
        input: { harness: "codex" },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(launcher.starts).toHaveLength(0);
  });
  it("offers the same explicit agent to an admin and Director while enforcing the worker list", async () => {
    db.run("insert into space_settings(key,value) values('subagent_harnesses',?)", [
      JSON.stringify([{ harness: "codex", models: "all" }]),
    ]);
    for (const principal of [session("usr_ada"), directorOf("usr_ada", "spc_director")]) {
      const prepare = (forWorker: boolean) =>
        registry.call({
          principal,
          space: SPACE,
          tool: "harnesses.prepare",
          input: { harness: "pi", forWorker },
        });
      await expect(prepare(true)).resolves.toMatchObject({ status: "denied", changed: false });
      await expect(prepare(false)).resolves.toMatchObject({ status: "ready", changed: false });
    }
  });
  it("checks requested models and keeps sign-in state per caller", async () => {
    script = installScript("0.172.0");
    await ensure([SPACE]);
    accounts.recordState({
      personId: "usr_sam",
      harness: "codex",
      state: "signed_in",
      accountLabel: "sam@example.org",
    });
    modelReports.report(SPACE, "codex", {
      items: [{ id: "gpt-a", label: "Example A", options: [] }],
      defaultModel: "gpt-a",
    });
    expect(await ensure([SPACE], "usr_sam", "Example A")).toMatchObject([
      { status: "ready", model: "gpt-a" },
    ]);
    expect(await ensure([SPACE], "usr_sam", "gpt-b")).toMatchObject([{ status: "model_unavailable" }]);
    expect(await ensure([SPACE], "usr_priya", "gpt-a")).toMatchObject([{ status: "sign_in_required" }]);
  });
  it("keeps a broken install, redacts process output and leaves repair explicit", async () => {
    script = installScript("0.172.0");
    await ensure([SPACE]);
    script = () => ({ code: 1, err: "private failure detail" });
    const broken = await ensure([SPACE]);
    expect(broken).toMatchObject([{ status: "repair_required", installed: true, changed: false }]);
    expect(JSON.stringify(broken)).not.toContain("private failure detail");
    expect(installed).toEqual(["codex"]);
  });
});
