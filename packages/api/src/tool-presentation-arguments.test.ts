import { describe, expect, it } from "vitest";
import {
  directorToolSummary,
  normalizeToolName,
  toolGroupSummary,
  toolPermissionPresentation,
  toolPresentation,
} from "./tool-presentation.js";

// Sanitized protocol shapes from the ACP mapper, Cursor permission recordings and Pi map-events.
// These are replay fixtures, not claims of live executions on every vendor's service.
const fixtures = [
  { harness: "Claude Code", name: "mcp__turnpanel__files_read", input: { path: "/work/readme.md" } },
  { harness: "Codex", name: "mcp.turnpanel.files_read", input: '{"path":"/work/readme.md"}' },
  {
    harness: "Cursor",
    name: "other",
    title: "turnpanel: files_read",
    input: { providerIdentifier: "turnpanel", toolName: "files_read", args: { path: "/work/readme.md" } },
  },
  { harness: "Gemini", name: "tool", title: "turnpanel: files_read", input: { path: "/work/readme.md" } },
  { harness: "Grok", name: "mcp.turnpanel.files_read", input: { path: "/work/readme.md" } },
  { harness: "OpenCode", name: "other", title: "turnpanel_files_read", input: { path: "/work/readme.md" } },
  { harness: "Pi", name: "tools_call", input: { name: "files.read", input: { path: "/work/readme.md" } } },
];

it("ranks failures and actions ahead of routine checks, grouping repeated calls safely", () => {
  const check = { name: "mcp.turnpanel.director_work", status: "ok" };
  expect(directorToolSummary([check, { name: "jobs_respond", status: "running" }])).toMatch(
    /^Answering the request/,
  );
  const answer = {
    name: "tools_call",
    status: "ok",
    input: { name: "jobs.respond", input: { answer: "private answer" } },
  };
  expect(directorToolSummary([check, answer, answer])).toBe("Answered 2 requests · Checked active work");
  expect(
    directorToolSummary([
      check,
      check,
      answer,
      answer,
      { name: "terminal_run", status: "error", input: { command: "private command" } },
    ]),
  ).toBe("Command failed · Answered 2 requests · +2 more");
  expect(
    directorToolSummary([
      check,
      { name: "jobs_start", input: { title: "Review release notes" }, status: "ok" },
    ]),
  ).toBe("Started Review release notes · Checked active work");
});

describe("harness replay labels", () => {
  it.each(fixtures)("labels $harness calls without raw IDs", (fixture) => {
    const call = { ...fixture, status: "ok" };
    const label = toolPresentation(call);
    expect(label.sentence).toBe("Read readme.md using TurnPanel");
    expect(label.tooltip).toBe("/work/readme.md");
    expect(label.text).not.toMatch(/mcp[._]|files_read|files\.read/);
    expect(toolPresentation({ ...call, status: "running" }).sentence).toBe("Reading readme.md…");
  });
  it("keeps other dotted MCP servers distinct", () => {
    expect(normalizeToolName("mcp.atlas.files_read")).toMatchObject({
      source: "mcp",
      server: "atlas",
      tool: "files_read",
    });
  });
  it.each([
    ["files_write", { path: "/work/src/app.tsx" }, "Wrote app.tsx using TurnPanel"],
    ["apps_write", { appId: "app_demo" }, "Updated app Leads tracker using TurnPanel"],
    ["apps_test", { appId: "app_demo" }, "Tested app Leads tracker using TurnPanel"],
    ["apps_install", { appId: "app_demo" }, "Installed app Leads tracker using TurnPanel"],
    ["web_search", { query: "garden plans" }, "Searched the web for garden plans using TurnPanel"],
    ["jobs_start", { title: "Research gardens" }, "Started helper Research gardens using TurnPanel"],
  ])("includes the object for %s", (name, input, sentence) => {
    expect(
      toolPresentation({ name, status: "ok", input, display: { objectName: "Leads tracker" } }).sentence,
    ).toBe(sentence);
  });
  it("summarizes the screenshot group and falls back when arguments are absent", () => {
    const calls = [
      { name: "mcp.turnpanel.files_read", input: { path: "/work/readme.md" }, status: "ok" },
      ...["write", "test"].map((action) => ({
        name: `mcp.turnpanel.apps_${action}`,
        input: { appId: "app_demo" },
        display: { objectName: "Leads tracker" },
        status: "ok",
      })),
    ];
    expect(toolGroupSummary(calls)).toBe(
      "Read readme.md · Updated app Leads tracker · Tested app Leads tracker using TurnPanel",
    );
    expect(toolGroupSummary([{ name: "files_read", status: "ok" }])).toBeUndefined();
    expect(toolGroupSummary(Array(5).fill(calls[0]))).toBeUndefined();
  });
});

it("uses permission wording with the key object without claiming execution", () => {
  for (const status of ["running", "ok", "error"]) {
    expect(
      toolPermissionPresentation({
        name: "mcp.turnpanel.files_read",
        input: { path: "/work/readme.md" },
        status,
      }).sentence,
    ).toBe("Allow reading readme.md using TurnPanel");
  }
});
it("uses the same running attribution rule for groups and rows", () => {
  const call = { name: "files_read", input: { path: "/work/readme.md" }, status: "running" };
  expect(toolGroupSummary([call])).toBe(toolPresentation(call).sentence);
  expect(toolPresentation({ name: "files_list", input: { path: "/work/src" }, status: "ok" }).sentence).toBe(
    "Listed files in src using TurnPanel",
  );
});
