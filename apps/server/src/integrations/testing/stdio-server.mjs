// A tiny MCP server over stdio, started by tests through the process launcher.

import { env } from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fixture-stdio", version: "1.0.0" });
server.registerTool(
  "whoami",
  {
    description: "Says which greeting variable the server was started with.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => ({
    content: [
      {
        type: "text",
        text: `greeting=${env.GREETING ?? ""} secret=${env.TURNPANEL_TEST_SECRET ?? "absent"}`,
      },
    ],
  }),
);
server.registerTool(
  "add",
  { description: "Adds two numbers.", inputSchema: { a: z.number(), b: z.number() } },
  async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }),
);
await server.connect(new StdioServerTransport());
