import { describe, expect, it } from "vitest";
import {
  connectionName,
  integrationSettings,
  integrationsConnect,
  suggestConnectionName,
  toConnectionName,
} from "./integrations.js";

describe("suggestConnectionName", () => {
  it("names a remote server after its host", () => {
    expect(suggestConnectionName({ url: "https://mcp.notes.example.org/mcp" })).toBe("notes");
    expect(suggestConnectionName({ url: "https://mcp.example.org/sse" })).toBe("example");
    expect(suggestConnectionName({ url: "https://api.tracker-app.example/mcp" })).toBe("trackerapp");
    expect(suggestConnectionName({ url: "http://wiki:8080/mcp" })).toBe("wiki");
    expect(suggestConnectionName({ url: "http://localhost:3000/mcp" })).toBe("local");
  });

  it("names a local server after its program, past the runner and its flags", () => {
    expect(suggestConnectionName({ command: "npx", args: ["-y", "@acme/files-mcp"] })).toBe("files");
    expect(
      suggestConnectionName({ command: "npx", args: ["-y", "@modelcontextprotocol/server-memory@1.2.0"] }),
    ).toBe("memory");
    expect(suggestConnectionName({ command: "uvx", args: ["mcp-server-time"] })).toBe("time");
    expect(suggestConnectionName({ command: "docker", args: ["run", "-i", "--rm", "mcp/tracker"] })).toBe(
      "tracker",
    );
    expect(suggestConnectionName({ command: "/opt/tools/ledger-mcp" })).toBe("ledger");
  });

  it("offers nothing when nothing useful can be read", () => {
    expect(suggestConnectionName({ url: "https://10.0.0.9/mcp" })).toBeUndefined();
    expect(suggestConnectionName({ url: "not an address" })).toBeUndefined();
    expect(suggestConnectionName({ command: "npx" })).toBeUndefined();
    expect(suggestConnectionName({})).toBeUndefined();
  });

  it("only suggests names the server accepts", () => {
    for (const s of [
      { url: "https://123files.example.org" },
      { url: "https://a-very-long-host-name-that-goes-on-and-on.example.org" },
      { command: "python", args: ["-m", "mcp_server_9"] },
    ]) {
      const name = suggestConnectionName(s);
      if (name) expect(connectionName.safeParse(name).success).toBe(true);
    }
  });
});

describe("connectionName", () => {
  it("says what is wrong with an empty or badly formed name", () => {
    expect(connectionName.safeParse("").error?.issues[0]?.message).toBe("Give the connection a name.");
    expect(connectionName.safeParse("Notes").error?.issues[0]?.message).toContain("lowercase letters");
    expect(connectionName.safeParse("notes").success).toBe(true);
  });
});

describe("toConnectionName", () => {
  it("makes the names other MCP configs use into connection names", () => {
    expect(toConnectionName("turnpanel-founder-outreach")).toBe("turnpanelfounderoutreach");
    expect(toConnectionName("Notes_API")).toBe("notesapi");
    expect(toConnectionName("2fa-helper")).toBe("fahelper");
    expect(toConnectionName("a-very-long-server-name-for-outreach")).toBe("averylongservernameforou");
    expect(toConnectionName("notes")).toBe("notes");
    expect(toConnectionName("--42--")).toBeUndefined();
  });

  it("lets connect and update take such a name, and keeps it strict on a connection", () => {
    const input = { target: "custom", route: "remote", settings: { name: "founder-outreach" } };
    expect(integrationsConnect.input.safeParse(input).success).toBe(true);
    expect(integrationSettings.safeParse({ name: "founder-outreach" }).success).toBe(false);
  });
});
