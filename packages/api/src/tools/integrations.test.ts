import { describe, expect, it } from "vitest";
import { connectionName, suggestConnectionName } from "./integrations.js";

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
