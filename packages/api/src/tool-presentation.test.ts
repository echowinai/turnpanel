import { describe, expect, it } from "vitest";
import { TOOLS } from "./registry.js";
import {
  humanizeToolName,
  normalizeToolName,
  readableToolNames,
  TOOL_LABELS,
  toolPresentation,
} from "./tool-presentation.js";

describe("shared harness tool identities", () => {
  it.each([
    "mcp__turnpanel__web_search",
    "mcp.turnpanel.web_search",
    "mcp.turnpanel.web.search",
    "turnpanel: web_search",
    "turnpanel-web_search: web_search",
    "turnpanel.web.search",
    "turnpanel.web_search",
    "web.search",
    "web_search",
    "turnpanel_web_search",
  ])("normalizes %s", (name) => {
    expect(normalizeToolName(name)).toMatchObject({ id: "web.search", source: "turnpanel" });
    expect(toolPresentation({ name, status: "ok", input: { query: "garden plans" } }).text).toBe(
      "Searched the web for garden plans using TurnPanel",
    );
  });
  it.each([
    "jobs.start",
    "jobs_start",
    "turnpanel.jobs.start",
    "mcp__turnpanel__jobs_start",
    "turnpanel-jobs_start: jobs_start",
  ])("normalizes helper calls: %s", (name) => {
    expect(normalizeToolName(name).id).toBe("jobs.start");
  });
  it("preserves app IDs and multiword tool names", () => {
    const appId = `app_${"a".repeat(26)}`;
    for (const name of [
      `apps.${appId}.list_tickets`,
      `apps_${appId}_list_tickets`,
      `mcp__turnpanel__apps_${appId}_list_tickets`,
    ]) {
      expect(normalizeToolName(name)).toMatchObject({
        id: `apps.${appId}.list_tickets`,
        source: "app",
        appId,
        tool: "list_tickets",
      });
      expect(
        toolPresentation({
          name,
          status: "ok",
          display: { name: "Garden", title: "Listed tickets", iconUrl: "/garden.svg" },
          input: { status: "in progress" },
        }),
      ).toMatchObject({ title: "Garden · Listed tickets", meta: "in progress", iconUrl: "/garden.svg" });
    }
  });
  it("does not mistake another server's tool for a TurnPanel tool", () => {
    expect(normalizeToolName("mcp__atlas__web_search")).toMatchObject({
      source: "mcp",
      server: "atlas",
      tool: "web_search",
    });
    expect(
      toolPresentation({ name: "mcp__atlas__web_search", status: "ok", display: { name: "Team research" } })
        .title,
    ).toBe("Team research · Web search");
    expect(normalizeToolName("int_atlas_list_tickets").id).toBe("int.atlas.list_tickets");
  });
});

describe("tool activity copy", () => {
  it("gives every registered tool a label and icon", () => {
    for (const tool of TOOLS) {
      const entry = TOOL_LABELS[tool.name];
      expect(entry, tool.name).toBeDefined();
      expect(entry?.running).toMatch(/…$/);
      expect(entry?.done).toBeTruthy();
      expect(entry?.failed).toMatch(/failed$/);
      expect(entry?.icon).toBeTruthy();
    }
  });
  it("changes tense and keeps an error's reason", () => {
    const call = { name: "mcp__turnpanel__web_search", input: { query: "garden plans" } };
    expect(toolPresentation({ ...call, status: "running" }).title).toBe("Searching the web…");
    expect(toolPresentation({ ...call, status: "ok" }).title).toBe("Searched the web");
    expect(toolPresentation({ ...call, status: "error", summary: "Connection lost" }).text).toBe(
      "Web search failed for garden plans using TurnPanel · Connection lost",
    );
  });
  it("humanises unknown names without losing the server", () => {
    expect(humanizeToolName("list_tickets")).toBe("List tickets");
    expect(toolPresentation({ name: "mcp__atlas__list_tickets", status: "ok" }).title).toBe(
      "Atlas · List tickets",
    );
    expect(toolPresentation({ name: "mcp__turnpanel__future_action", status: "ok" }).title).toBe(
      "Future action",
    );
    expect(toolPresentation({ name: "custom_tool", status: "ok" }).title).toBe("Custom tool");
    expect(toolPresentation({ name: "Bash", title: "Run checks", status: "ok" }).title).toBe("Run checks");
  });
  it("shows only the key argument, shortening URLs and leaving full input untouched", () => {
    const input = { url: "https://garden.example/plans?q=flowers", extra: "details" };
    expect(toolPresentation({ name: "web_fetch", status: "ok", input }).meta).toBe("garden.example/plans");
    expect(input.extra).toBe("details");
  });
});

it.each(["tools.call", "tools_call", "mcp__turnpanel__tools_call"])("unwraps Pi meta-tool %s", (name) => {
  const input = { name: "web.search", input: { query: "garden plans" } };
  expect(
    toolPresentation({ name, title: "TurnPanel call: web.search", status: "running", input }),
  ).toMatchObject({ id: "web.search", title: "Searching the web…", meta: "garden plans" });
  expect(input.input.query).toBe("garden plans");
});

it("unwraps Cursor's ACP tool envelope and nested arguments", () => {
  expect(
    toolPresentation({
      name: "other",
      title: "turnpanel: skills_use",
      status: "ok",
      input: { providerIdentifier: "turnpanel", toolName: "skills_use", args: { name: "gardening" } },
    }),
  ).toMatchObject({ id: "skills.use", title: "Used skill", meta: "gardening" });
  expect(toolPresentation({ name: "other", title: "turnpanel: skills_use", status: "running" }).title).toBe(
    "Using skill…",
  );
});

it("keeps native command titles containing colons native", () => {
  expect(normalizeToolName("Read: /a/b.txt").source).toBe("native");
  expect(normalizeToolName("atlas-list_tickets: list_tickets")).toMatchObject({
    source: "mcp",
    server: "atlas",
    tool: "list_tickets",
  });
  expect(humanizeToolName("setModel")).toBe("Set model");
});

it("uses natural, consistent copy for common agent tools", () => {
  for (const tool of TOOLS.filter((t) => /^(browser|jobs|tools|state|integrations)\./.test(t.name))) {
    const entry = TOOL_LABELS[tool.name];
    expect(entry?.done, tool.name).not.toMatch(/[·:]|^Used (browser|jobs|tools|state|integrations)/);
    expect(entry?.running, tool.name).not.toMatch(/[·:]|^Using (browser|jobs|tools|state|integrations)/);
  }
  expect(TOOL_LABELS["jobs.get"]).toMatchObject({
    running: "Reading the job…",
    done: "Read the job",
    failed: "Job read failed",
  });
  expect(TOOL_LABELS["state.get"]).toMatchObject({
    running: "Reading saved state…",
    done: "Read saved state",
    failed: "State read failed",
  });
});

it.each(["tools_search", "tools_describe"])(
  "uses Pi's registry tool identity for %s in every state",
  (name) => {
    const id = name.replace("_", ".");
    const expected = TOOL_LABELS[id];
    for (const status of ["running", "ok", "error"]) {
      const direct = toolPresentation({ name, title: "TurnPanel adapter title", status });
      const claude = toolPresentation({ name: `mcp__turnpanel__${name}`, status });
      expect(direct.id).toBe(id);
      expect(direct.title).toBe(claude.title);
      expect(direct.icon).toBe(claude.icon);
      expect(direct.title).toBe(
        status === "running" ? expected?.running : status === "ok" ? expected?.done : expected?.failed,
      );
    }
    expect(toolPresentation({ name, status: "running" }).title).toBe(
      name === "tools_search" ? "Searching tools…" : "Reading tool details…",
    );
  },
);

it("resolves OpenCode's ACP title and app prefixes", () => {
  expect(
    toolPresentation({
      name: "other",
      title: "turnpanel_web_search",
      status: "ok",
      input: { query: "garden plans" },
    }),
  ).toMatchObject({ id: "web.search", title: "Searched the web", meta: "garden plans" });
  const appId = `app_${"a".repeat(26)}`;
  expect(
    toolPresentation({ name: "other", title: `turnpanel_apps_${appId}_create_ticket`, status: "running" }),
  ).toMatchObject({ id: `apps.${appId}.create_ticket`, source: "app", appId });
  expect(normalizeToolName("turnpanel_int_notes_list_documents")).toMatchObject({
    id: "int.notes.list_documents",
    source: "mcp",
    server: "notes",
  });
});

describe("tool names in free text", () => {
  it("names a tool search's raw tool names in words", () => {
    expect(
      toolPresentation({
        name: "ToolSearch",
        status: "ok",
        input: { query: "select:mcp__turnpanel__terminal_stop,mcp__atlas__lookup" },
      }).meta,
    ).toBe("TurnPanel · Terminal stop, Atlas · Lookup");
    expect(readableToolNames("Called mcp__turnpanel__jobs_get twice")).toBe(
      "Called TurnPanel · Jobs get twice",
    );
    expect(readableToolNames("select:Read,Edit")).toBe("select:Read,Edit");
  });
});
