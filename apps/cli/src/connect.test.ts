import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findHarness, type HarnessConnectRecipe } from "@turnpanel/api";
import { loadCliEnvironment } from "@turnpanel/config";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import {
  applyConnect,
  applyDisableMemory,
  expandHome,
  removeConnect,
  runConnect,
  runDisconnect,
  spaceSlug,
} from "./connect.js";
import type { Ctx, Deps } from "./context.js";
import { UsageError } from "./errors.js";

const jsonRecipe: HarnessConnectRecipe = {
  file: "~/.example/mcp.json",
  format: "json",
  servers: ["mcpServers"],
  entryName: "turnpanel-{space}",
  entry: { url: "{url}" },
};
const tomlRecipe: HarnessConnectRecipe = {
  file: "~/.example/config.toml",
  format: "toml",
  servers: ["mcp_servers"],
  entryName: "turnpanel-{space}",
  entry: { url: "{url}" },
};
const entry = {
  url: "https://node.example.org/mcp/spaces/spc_1",
  headers: { Authorization: "Bearer tp_key_new" },
};

describe("applyConnect", () => {
  it("creates a JSON file with 2-space indent and a trailing newline", () => {
    const text = applyConnect(undefined, jsonRecipe, "turnpanel-garden", entry);
    expect(text).toBe(`${JSON.stringify({ mcpServers: { "turnpanel-garden": entry } }, null, 2)}\n`);
  });

  it("keeps other settings and other servers, and replaces an entry of the same name", () => {
    const before = JSON.stringify({
      theme: "dark",
      mcpServers: { other: { url: "https://other.example.org" }, "turnpanel-garden": { url: "old" } },
    });
    const after = JSON.parse(applyConnect(before, jsonRecipe, "turnpanel-garden", entry));
    expect(after.theme).toBe("dark");
    expect(after.mcpServers.other).toEqual({ url: "https://other.example.org" });
    expect(after.mcpServers["turnpanel-garden"]).toEqual(entry);
  });

  it("does the same in TOML", () => {
    const before =
      'model = "example-model"\n[mcp_servers.other]\nurl = "https://other.example.org"\n[mcp_servers.turnpanel-garden]\nurl = "old"\n';
    const out = applyConnect(before, tomlRecipe, "turnpanel-garden", { url: "https://node.example.org/mcp" });

    expect(parse(out)).toEqual({
      model: "example-model",
      mcp_servers: {
        other: { url: "https://other.example.org" },
        "turnpanel-garden": { url: "https://node.example.org/mcp" },
      },
    });
    expect(out.endsWith("\n")).toBe(true);
  });

  it("refuses a file that doesn't parse and names it", () => {
    expect(() => applyConnect("{ not json", jsonRecipe, "x", entry)).toThrow(/~\/\.example\/mcp\.json/);
    expect(() => applyConnect("a = = 1", tomlRecipe, "x", entry)).toThrow(UsageError);
    expect(() => applyConnect('{"mcpServers": []}', jsonRecipe, "x", entry)).toThrow(/isn't a table/);
  });
});

describe("applyDisableMemory", () => {
  it("sets the value at its path in JSON and TOML, keeping the rest", () => {
    const json = applyDisableMemory('{"theme":"dark"}', {
      file: "~/.example/settings.json",
      format: "json",
      path: ["autoMemoryEnabled"],
      value: false,
    });
    expect(JSON.parse(json)).toEqual({ theme: "dark", autoMemoryEnabled: false });
    const toml = applyDisableMemory("[features]\nother = true\n", {
      file: "~/.example/config.toml",
      format: "toml",
      path: ["features", "memories"],
      value: false,
    });
    expect(toml).toContain("memories = false");
    expect(toml).toContain("other = true");
  });
});

describe("removeConnect", () => {
  it("removes only the named entry", () => {
    const text = JSON.stringify({ a: 1, mcpServers: { x: { url: "u" }, y: { url: "v" } } });
    const out = removeConnect(text, jsonRecipe, "x");
    expect(out.removed).toBe(true);
    expect(JSON.parse(out.text)).toEqual({ a: 1, mcpServers: { y: { url: "v" } } });
  });

  it("says so when there is nothing to remove, leaving the text as it was", () => {
    expect(removeConnect(undefined, jsonRecipe, "x")).toEqual({ text: "", removed: false });
    const text = '{"a":1}';
    expect(removeConnect(text, jsonRecipe, "x")).toEqual({ text, removed: false });
  });

  it("removes a TOML table entry and refuses a broken file", () => {
    const out = removeConnect('[mcp_servers.x]\nurl = "u"\n[mcp_servers.y]\nurl = "v"\n', tomlRecipe, "x");
    expect(out.removed).toBe(true);
    expect(out.text).not.toContain("[mcp_servers.x]");
    expect(out.text).toContain('url = "v"');
    expect(() => removeConnect("= =", tomlRecipe, "x")).toThrow(UsageError);
  });
});

describe("small helpers", () => {
  it("makes short names and expands the home folder", () => {
    expect(spaceSlug("Sam's Garden")).toBe("sam-s-garden");
    expect(spaceSlug("!!!")).toBe("space");
    expect(expandHome("~/.codex/config.toml", join("/home", "sam"))).toBe(
      join("/home", "sam", ".codex", "config.toml"),
    );
    expect(expandHome("/etc/x", "/home/sam")).toBe("/etc/x");
  });
});

const SPACE_ID = "spc_01hzyabcdefghjkmnpqrstvwxy";
const URL_BASE = "https://node.example.org";

interface Call {
  path: string;
  auth: string | null;
  body: unknown;
}

async function setup(opts: { spaces?: { id: string; name: string; role: string }[]; token?: string } = {}) {
  const home = await mkdtemp(join(tmpdir(), "tp-connect-"));
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let keys: { id: string; name: string }[] = [];
  const spaces = opts.spaces ?? [{ id: SPACE_ID, name: "Sam's Garden", role: "admin" }];
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const deps: Deps = {
    env: { HOME: home, TURNPANEL_URL: URL_BASE, ...(opts.token ? { TURNPANEL_TOKEN: opts.token } : {}) },
    fetch: async (u, init) => {
      const path = u.slice(URL_BASE.length);
      const auth = new Headers(init.headers).get("authorization");
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, auth, body });
      if (path === "/api/auth/device/code") {
        return reply(200, {
          device_code: "d1",
          user_code: "ABCD-EFGH",
          verification_uri: `${URL_BASE}/device`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (path === "/api/auth/device/token") return reply(200, { access_token: "session_sam" });
      if (path === "/api/v1/tools/spaces.list") return reply(200, { items: spaces });
      if (path === "/api/v1/tools/keys.create") {
        const b = body as { name: string };
        keys = [{ id: "key_1", name: b.name }];
        return reply(200, { key: { id: "key_1" }, value: "tp_key_new" });
      }
      if (path === "/api/v1/tools/keys.list") return reply(200, { items: keys });
      if (path === "/api/v1/tools/keys.revoke") {
        keys = [];
        return reply(200, { ok: true });
      }
      return reply(404, { code: "not_found", message: "No such route." });
    },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    readStdin: async () => "",
    isTTY: false,
    run: async () => ({ code: 1, stdout: "" }),
    platform: "linux",
    sleep: async () => undefined,
  };
  const ctx: Ctx = { deps, env: loadCliEnvironment(deps.env), version: "0.0.0-test", color: false };
  return { ctx, home, calls, out: () => out.join(""), err: () => err.join("") };
}

describe("runConnect and runDisconnect", () => {
  it("connects Claude Code to the only space with a new key, keeping the person's other settings", async () => {
    const t = await setup();
    const file = join(t.home, ".claude.json");
    await writeFile(
      file,
      JSON.stringify({
        numStartups: 3,
        mcpServers: { other: { type: "http", url: "https://other.example.org" } },
      }),
    );
    await runConnect(t.ctx, "claude-code", []);

    const written = JSON.parse(await readFile(file, "utf8"));
    expect(written.numStartups).toBe(3);
    expect(written.mcpServers.other.url).toBe("https://other.example.org");
    expect(written.mcpServers["turnpanel-sam-s-garden"]).toEqual({
      type: "http",
      url: `${URL_BASE}/mcp/spaces/${SPACE_ID}`,
      headers: { Authorization: "Bearer tp_key_new" },
    });
    expect(JSON.parse(await readFile(join(t.home, ".claude", "settings.json"), "utf8"))).toEqual({
      autoMemoryEnabled: false,
    });

    const create = t.calls.find((c) => c.path === "/api/v1/tools/keys.create");
    expect(create?.auth).toBe("Bearer session_sam");
    expect(create?.body).toMatchObject({ scope: "act", spaceIds: [SPACE_ID] });
    expect(t.err()).toContain("ABCD-EFGH");
    expect(t.out()).toContain("turnpanel disconnect claude-code");
    expect(t.out()).toContain(file);
  });

  it("writes TOML for Codex into a home folder with no config yet", async () => {
    const t = await setup();
    await runConnect(t.ctx, "codex", ["--space", "sam's garden"]);
    const text = await readFile(join(t.home, ".codex", "config.toml"), "utf8");
    expect(text).toContain("[mcp_servers.turnpanel-sam-s-garden]");
    expect(text).toContain("memories = false");
  });

  it("needs --space when there are several, and refuses an unreadable config without making changes", async () => {
    const two = await setup({
      spaces: [
        { id: SPACE_ID, name: "Garden", role: "admin" },
        { id: "spc_01hzyabcdefghjkmnpqrstvwxz", name: "Workshop", role: "member" },
      ],
      token: "tp_key_sam",
    });
    await expect(runConnect(two.ctx, "pi", [])).rejects.toThrow(/Which space\?/);

    const bad = await setup();
    const file = join(bad.home, ".pi", "agent", "mcp.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "{ broken");
    await expect(runConnect(bad.ctx, "pi", [])).rejects.toThrow(/mcp\.json/);
    expect(await readFile(file, "utf8")).toBe("{ broken");
  });

  it("rejects an unknown harness", async () => {
    const t = await setup();
    await expect(runConnect(t.ctx, "nope", [])).rejects.toThrow(/isn't a harness/);
    expect(findHarness("pi")?.connect).toBeDefined();
  });

  it("disconnect removes the entry and revokes the key it made", async () => {
    const t = await setup();
    await runConnect(t.ctx, "pi", []);
    const file = join(t.home, ".pi", "agent", "mcp.json");
    expect(JSON.parse(await readFile(file, "utf8")).mcpServers["turnpanel-sam-s-garden"]).toBeDefined();

    const signedIn = {
      ...t.ctx,
      deps: { ...t.ctx.deps, env: { ...t.ctx.deps.env, TURNPANEL_TOKEN: "session_sam" } },
    };
    signedIn.env = loadCliEnvironment(signedIn.deps.env);
    await runDisconnect(signedIn, "pi", []);
    expect(JSON.parse(await readFile(file, "utf8")).mcpServers).toEqual({});
    expect(t.calls.some((c) => c.path === "/api/v1/tools/keys.revoke")).toBe(true);
    expect(t.out()).toContain("Revoked its key");
  });

  it("disconnect says when nothing was connected", async () => {
    const t = await setup({ token: "tp_key_sam" });
    await runDisconnect(t.ctx, "pi", []);
    expect(t.out()).toContain("wasn't in");
  });
});
