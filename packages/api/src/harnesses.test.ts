import { describe, expect, it } from "vitest";
import {
  behindPin,
  connectEntry,
  findHarness,
  HARNESS_CATALOGUE,
  harnessCatalogueEntry,
  harnessInstallDir,
  inheritedPermissionMode,
  isAlwaysAllow,
  offersLatest,
  pinnedVersion,
} from "./harnesses.js";
import * as harnessTools from "./tools/harnesses.js";

describe("the harness catalogue", () => {
  it("has the seven harnesses, pi first, each valid against its own schema", () => {
    expect(HARNESS_CATALOGUE.map((h) => h.id)).toEqual([
      "pi",
      "claude-code",
      "codex",
      "opencode",
      "cursor",
      "grok",
      "antigravity",
    ]);
    for (const entry of HARNESS_CATALOGUE) expect(harnessCatalogueEntry.parse(entry)).toBeTruthy();
    expect(new Set(HARNESS_CATALOGUE.map((h) => h.id)).size).toBe(HARNESS_CATALOGUE.length);
  });

  it("reads OpenCode's device sign-in from what `opencode console login` prints", () => {
    const login = findHarness("opencode")?.login;
    expect(login).toMatchObject({ flow: "device_code", argv: ["console", "login"] });
    expect(login?.credential).toBeUndefined();
    const text =
      "Log in\nGo to: https://opencode.ai/console/device?user_code=AB12-CD34&client_id=opencode-cli\nEnter code: AB12-CD34\n";
    expect(new RegExp(login?.urlPattern ?? "").exec(text)?.[0]).toBe(
      "https://opencode.ai/console/device?user_code=AB12-CD34&client_id=opencode-cli",
    );
    expect(new RegExp(login?.codePattern ?? "").exec(text)?.[1]).toBe("AB12-CD34");
    expect(new RegExp(login?.signedInPattern ?? "", "i").test("No accounts found")).toBe(false);
  });

  it("offers OpenCode's own key first, sent only to its host", () => {
    expect(findHarness("opencode")?.login.apiKeys?.[0]).toEqual({
      label: "OpenCode",
      env: "OPENCODE_API_KEY",
      hosts: ["opencode.ai"],
      keyUrl: "https://opencode.ai/auth",
    });
  });

  it("starts every harness in a mode it has, and says which is the safest", () => {
    for (const entry of HARNESS_CATALOGUE) {
      expect(entry.permissionModes.map((m) => m.id)).toContain(entry.defaultPermissionMode);
    }
    expect(findHarness("claude-code")?.defaultPermissionMode).toBe("default");
    expect(findHarness("codex")?.defaultPermissionMode).toBe("untrusted");
    expect(findHarness("pi")?.defaultPermissionMode).toBe("approve");
    // Never the mode that runs everything without asking.
    expect(findHarness("claude-code")?.defaultPermissionMode).not.toBe("bypassPermissions");
    expect(findHarness("codex")?.defaultPermissionMode).not.toBe("never");
    expect(findHarness("opencode")?.defaultPermissionMode).not.toBe("auto");
  });

  it("offers Ask first and Always allow on every harness, under the same names, never by default", () => {
    for (const entry of HARNESS_CATALOGUE) {
      const levels = entry.permissionModes.map((m) => m.level);
      expect(levels, entry.id).toContain("ask");
      expect(
        levels.filter((l) => l === "always"),
        entry.id,
      ).toHaveLength(1);
      for (const mode of entry.permissionModes) {
        expect(mode.level, `${entry.id} ${mode.id}`).toBeDefined();
        if (mode.level === "ask") expect(mode.label).toBe("Ask first");
        if (mode.level === "edits") expect(mode.label).toBe("Allow edits");
        if (mode.level === "always") {
          expect(mode.label).toBe("Always allow");
          expect(mode.risk).toBe("high");
        } else expect(mode.risk, `${entry.id} ${mode.id}`).toBeUndefined();
      }
      expect(isAlwaysAllow(entry.id, entry.defaultPermissionMode), entry.id).toBe(false);
      expect(entry.permissionModes.find((m) => m.id === entry.defaultPermissionMode)?.level).toBe("ask");
    }
  });

  it("maps Always allow to each harness's native flag, or to TurnPanel allowing requests itself", () => {
    const always = Object.fromEntries(
      HARNESS_CATALOGUE.map((h) => {
        const mode = h.permissionModes.find((m) => m.level === "always");
        return [h.id, [mode?.id, mode?.autoApprove ?? "native"]];
      }),
    );
    expect(always).toEqual({
      pi: ["auto", "native"],
      "claude-code": ["bypassPermissions", "native"],
      codex: ["never", "native"],
      opencode: ["auto", "native"],
      cursor: ["auto", "native"],
      grok: ["always", "all"],
      antigravity: ["always", "all"],
    });
    // Where TurnPanel allows requests itself, the harness runs exactly as in Ask first, so it still asks.
    for (const entry of HARNESS_CATALOGUE)
      for (const mode of entry.permissionModes.filter((m) => m.autoApprove)) {
        const ask = entry.permissionModes.find((m) => m.level === "ask")?.id ?? "";
        const { sessionMode: _a, ...launch } = entry.acp?.modes[mode.id] ?? {};
        const { sessionMode: _b, ...asking } = entry.acp?.modes[ask] ?? {};
        expect(launch, `${entry.id} ${mode.id}`).toEqual(asking);
      }
  });

  it("gives a sub-job the parent's mode, or the same level on another harness", () => {
    expect(inheritedPermissionMode("grok", "always", "grok")).toBe("always");
    expect(inheritedPermissionMode("grok", "always", "claude-code")).toBe("bypassPermissions");
    expect(inheritedPermissionMode("claude-code", "bypassPermissions", "codex")).toBe("never");
    expect(inheritedPermissionMode("codex", "never", "antigravity")).toBe("always");
    expect(inheritedPermissionMode("cursor", "accept-edits", "claude-code")).toBe("acceptEdits");
    expect(inheritedPermissionMode("claude-code", "default", "pi")).toBe("approve");
    // No same level: the child starts in the space's mode.
    expect(inheritedPermissionMode("claude-code", "plan", "codex")).toBeUndefined();
    expect(inheritedPermissionMode("claude-code", "acceptEdits", "pi")).toBeUndefined();
  });

  it("pins every installable harness to an exact version", () => {
    for (const entry of HARNESS_CATALOGUE) {
      const pin = pinnedVersion(entry);
      if (entry.install.kind === "builtin") expect(pin).toBeUndefined();
      else expect(pin).toMatch(/^\d+\.\d+\.\d+/);
    }
    expect(harnessInstallDir("codex")).toBe("/opt/harnesses/codex");
  });

  it("gives each ACP harness a launch config for every permission mode it offers", () => {
    // Claude Code and Codex have a protocol of their own and an ACP profile too, for their ACP packages.
    for (const entry of HARNESS_CATALOGUE.filter((h) => h.adapter === "acp" || h.acp)) {
      expect(entry.acp, entry.id).toBeDefined();
      for (const mode of entry.permissionModes) {
        const profile = entry.acp?.modes[mode.id];
        expect(profile, `${entry.id} ${mode.id}`).toBeDefined();
        // A mode with no session mode must be enforced by launch config alone.
        if (!profile?.sessionMode) expect(profile?.env ?? profile?.files).toBeDefined();
      }
    }
    for (const entry of HARNESS_CATALOGUE.filter((h) => h.adapter !== "acp")) {
      if (!entry.acp) continue;
      // Driven through an ACP package of its own, pinned, that runs the harness the catalogue pins.
      expect(entry.acp.wrapper, entry.id).toMatchObject({
        version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      });
      expect(["claude-code", "codex"]).toContain(entry.id);
    }
    expect(HARNESS_CATALOGUE.find((h) => h.id === "pi")?.acp).toBeUndefined();
  });

  it("describes every sign-in so the server can run and read it", () => {
    for (const entry of HARNESS_CATALOGUE) {
      const { login } = entry;
      if (login.flow === "device_code") expect(login.urlPattern).toBeDefined();
      if (login.flow === "copy_code") expect(login.argv.length).toBeGreaterThan(0);
      if (login.flow === "api_key" || login.flow === "none") expect(login.argv).toEqual([]);
      for (const p of [
        login.urlPattern,
        login.codePattern,
        login.accountPattern,
        login.signedInPattern,
        entry.versionCheck.pattern,
      ]) {
        if (p) expect(() => new RegExp(p)).not.toThrow();
      }
    }
    // The device-code pattern reads the code Codex printed.
    const codex = findHarness("codex");
    expect(new RegExp(codex?.login.codePattern ?? "").exec("Enter this one-time code H8TX-INYJ0")?.[1]).toBe(
      "H8TX-INYJ0",
    );
    expect(
      new RegExp(findHarness("claude-code")?.versionCheck.pattern ?? "").exec("2.1.310 (Claude Code)")?.[1],
    ).toBe("2.1.310");
    // What `agy --version` and `agy acp --login` 1.5.0 print.
    const agy = findHarness("antigravity");
    expect(new RegExp(agy?.versionCheck.pattern ?? "").exec("1.5.0\n")?.[1]).toBe("1.5.0");
    expect(
      new RegExp(agy?.login.urlPattern ?? "").exec(
        "Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\n\nThen paste",
      )?.[0],
    ).toBe("https://accounts.google.com/o/oauth2/auth?client_id=x&state=y");
  });

  it("has no em dashes and no TurnPanel host in its text", () => {
    const text = JSON.stringify(HARNESS_CATALOGUE);
    expect(text).not.toContain(String.fromCharCode(0x2014));
    expect(text).not.toMatch(/turnpanel\.com|trnp\.nl|echo\.win/);
  });
});

describe("connect recipes", () => {
  it("exist for Claude Code, Codex, OpenCode, Cursor, Antigravity and pi, and write one named entry each", () => {
    for (const id of ["claude-code", "codex", "opencode", "cursor", "antigravity", "pi"]) {
      const recipe = findHarness(id)?.connect;
      expect(recipe, id).toBeDefined();
      const out = connectEntry(recipe as NonNullable<typeof recipe>, {
        space: "design",
        url: "https://panel.example.org/mcp/spaces/spc_x",
        token: "tp_key_example",
      });
      expect(out.name).toBe("turnpanel-design");
      expect(JSON.stringify(out.entry)).toContain("https://panel.example.org/mcp/spaces/spc_x");
      expect(JSON.stringify(out.entry)).toContain("Bearer tp_key_example");
      expect(JSON.stringify(out.entry)).not.toMatch(/\{(url|token|space)\}/);
    }
  });

  it("puts each harness's entry where its own docs read MCP servers", () => {
    expect(findHarness("claude-code")?.connect).toMatchObject({
      file: "~/.claude.json",
      format: "json",
      servers: ["mcpServers"],
    });
    expect(findHarness("codex")?.connect).toMatchObject({
      file: "~/.codex/config.toml",
      format: "toml",
      servers: ["mcp_servers"],
    });
    expect(findHarness("opencode")?.connect).toMatchObject({
      file: "~/.config/opencode/opencode.json",
      servers: ["mcp"],
    });
    expect(findHarness("cursor")?.connect?.file).toBe("~/.cursor/mcp.json");
    expect(findHarness("pi")?.connect?.file).toBe("~/.pi/agent/mcp.json");
    // The person's own agy, where `agy mcp add` 1.5.0 writes an http server's serverUrl and headers.
    expect(findHarness("antigravity")?.connect).toMatchObject({
      file: "~/.gemini/config/mcp_config.json",
      servers: ["mcpServers"],
      entry: { serverUrl: "{url}" },
    });
  });

  it("turns off the harness's own memory where it has one", () => {
    expect(findHarness("claude-code")?.connect?.disableMemory).toMatchObject({
      path: ["autoMemoryEnabled"],
      value: false,
    });
    expect(findHarness("codex")?.connect?.disableMemory).toMatchObject({
      path: ["features", "memories"],
      value: false,
    });
    expect(findHarness("opencode")?.connect?.disableMemory).toBeUndefined();
  });
});

describe("the harness tools", () => {
  it("are session tools, admin-only where they change the space", () => {
    expect(harnessTools.harnessesInstall.access).toBe("space_admin");
    expect(harnessTools.harnessesUpdate.access).toBe("space_admin");
    expect(harnessTools.harnessesRemove.access).toBe("space_admin");
    expect(harnessTools.harnessesSetPermissionMode.access).toBe("space_admin");
    expect(harnessTools.harnessesSetChannel.access).toBe("space_admin");
    expect(harnessTools.harnessesLogin.access).toBe("self");
    expect(harnessTools.harnessesLoginStatus.access).toBe("self");
    // Signing out and listing accounts are the person's own; another person's needs a workspace admin.
    expect(harnessTools.harnessesLogout.accessFor?.({ harness: "codex" })).toBe("self");
    expect(harnessTools.harnessesLogout.accessFor?.({ harness: "codex", personId: "usr_lee" })).toBe(
      "workspace_admin",
    );
    expect(harnessTools.harnessesAccounts.accessFor?.({ personId: "usr_lee" })).toBe("workspace_admin");
    for (const tool of [
      harnessTools.harnessesInstall,
      harnessTools.harnessesUpdate,
      harnessTools.harnessesRemove,
      harnessTools.harnessesLogin,
      harnessTools.harnessesLoginStatus,
      harnessTools.harnessesSetPermissionMode,
      harnessTools.harnessesSetChannel,
      harnessTools.harnessesLogout,
      harnessTools.harnessesAccounts,
    ]) {
      expect(tool.exposure).toMatchObject({ session: true, key: false, job: false, run: false, app: false });
    }
    expect(harnessTools.harnessesList.exposure.session).toBe(true);
    expect(harnessTools.harnessesInstall.needsOutside).toBe(true);
  });
});

describe("offersLatest", () => {
  it("offers the latest channel only to harnesses installed with npm", () => {
    const offered = HARNESS_CATALOGUE.filter(offersLatest).map((h) => h.id);
    expect(offered).toEqual(["claude-code", "codex", "opencode"]);
  });
});

describe("behindPin", () => {
  const entry = (id: string) => {
    const found = HARNESS_CATALOGUE.find((h) => h.id === id);
    if (!found) throw new Error(`no ${id}`);
    return found;
  };

  it("wants exactly the pin from an install that takes it", () => {
    const codex = entry("codex");
    const pin = pinnedVersion(codex) ?? "";
    expect(behindPin(codex, pin)).toBe(false);
    expect(behindPin(codex, "0.1.0")).toBe(true);
    expect(behindPin(codex, "99.0.0")).toBe(true);
  });

  it("treats the pin of a script that installs its latest as the oldest version it was tested with", () => {
    const agy = entry("antigravity");
    expect(behindPin(agy, "1.5.0")).toBe(true);
    expect(behindPin(agy, "1.5.20")).toBe(false);
    expect(behindPin(agy, "1.6.0")).toBe(false);
    const cursor = entry("cursor");
    expect(behindPin(cursor, "2026.10.22-27dcf5f")).toBe(true);
    expect(behindPin(cursor, "2026.12.04-0a1b2c3")).toBe(false);
  });

  it("offers nothing when the installed version can't be read as numbers", () => {
    expect(behindPin(entry("antigravity"), "unknown")).toBe(false);
    expect(behindPin(entry("pi"), "1.0.0")).toBe(false);
  });
});
