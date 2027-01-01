import type { JobEventDraft } from "@turnpanel/api";
import { findHarness, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { describe, expect, it } from "vitest";
import { readTarget } from "../../director/public-reads.js";
import type { HarnessSession, JobLaunch } from "../types.js";
import { AcpAdapter } from "./acp-adapter.js";
import { type AcpScript, FakeAcpLauncher } from "./fake-acp-agent.js";
import { AcpEventMapper, describePermission } from "./map-updates.js";

/** The heredoc from ticket #80's screenshot, as the agent wrote it. */
const HEREDOC = [
  "python3 - <<'PY'",
  "import openpyxl",
  "path='/space/.jobs/uploads/demo/Prospects.xlsx'",
  "wb=openpyxl.load_workbook(path, data_only=True)",
  "print('sheets:', wb.sheetnames)",
  "for name in wb.sheetnames:",
  "    ws=wb[name]",
  "    for i, row in enumerate(ws.iter_rows(values_only=True), 1):",
  "        if i>25: break",
  "        print(i, row)",
  "PY",
].join("\n");

/** Cursor 2026.10's options for every request (its `requestPermission`). */
const CURSOR_OPTIONS = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

/** Cursor's `formatOperation`: a shell command in backticks, its own backticks escaped. */
const shellTitle = (command: string) => `\`${command.replaceAll("`", "\\`")}\``;

describe("reading Cursor's permission requests", () => {
  it("gives a shell command back exactly, newlines and indentation kept, with the folder it runs in", () => {
    const view = describePermission(
      { toolCallId: "tc_1", title: shellTitle(HEREDOC), kind: "execute", status: "pending" },
      {},
      "/work",
    );
    expect(view).toEqual({
      title: "Run a command",
      detail: "",
      action: "command",
      command: HEREDOC,
      cwd: "/work",
    });
  });

  it("unescapes backticks in a command, and keeps Cursor's reason as the detail", () => {
    const command = "echo `date`\nls -la";
    const view = describePermission(
      {
        title: shellTitle(command),
        kind: "execute",
        content: [{ type: "content", content: { type: "text", text: "Lists the folder." } }],
      },
      {},
      "/work",
    );
    expect(view.command).toBe(command);
    expect(view.detail).toBe("Lists the folder.");
  });

  it("prefers the call's own input for the command and its folder", () => {
    const view = describePermission(
      { title: "`ls`", kind: "execute" },
      { title: "ls", rawInput: { command: "ls\n-la", cwd: "/work/app" } },
      "/work",
    );
    expect(view).toMatchObject({ command: "ls\n-la", cwd: "/work/app" });
  });

  it("names an MCP tool once, as people see it, with its arguments", () => {
    const view = describePermission({
      title: "turnpanel-apps_list: apps_list",
      kind: "other",
      content: [{ type: "content", content: { type: "text", text: '```json\n{\n  "limit": 5\n}\n```' } }],
    });
    expect(view).toEqual({
      title: "Use turnpanel: apps_list",
      detail: "",
      action: "tool",
      arguments: '{\n  "limit": 5\n}',
    });
  });

  it("reads an MCP tool from the call's input when Cursor announced it", () => {
    const view = describePermission(
      { title: "turnpanel-skills_use: skills_use", kind: "other" },
      {
        title: "turnpanel: skills_use",
        rawInput: { providerIdentifier: "turnpanel", toolName: "skills_use", args: { name: "build-apps" } },
      },
    );
    expect(view.title).toBe("Use turnpanel: skills_use");
    expect(view.arguments).toBe('{\n  "name": "build-apps"\n}');
  });

  it("shows an edit's path and change, and tells a new file from an edit", () => {
    const edit = describePermission({
      title: "Edit `src/app.ts`",
      kind: "edit",
      content: [{ type: "diff", path: "/work/src/app.ts", oldText: "a\n", newText: "b\n" }],
    });
    expect(edit).toEqual({
      title: "Edit a file",
      detail: "",
      action: "edit",
      path: "/work/src/app.ts",
      diff: [{ path: "/work/src/app.ts", before: "a\n", after: "b\n" }],
    });
    const write = describePermission({
      title: "Write /work/notes.md",
      kind: "edit",
      content: [{ type: "diff", path: "/work/notes.md", oldText: null, newText: "# Notes\n" }],
    });
    expect(write).toMatchObject({ title: "Write a file", action: "write", path: "/work/notes.md" });
    const del = describePermission({ title: "Delete `old.txt`", kind: "edit" });
    expect(del).toMatchObject({ title: "Delete a file", action: "delete", path: "old.txt" });
  });

  it("says what a read, a fetch and a web search are", () => {
    expect(describePermission({ title: "Read `/etc/hosts`", kind: "read" })).toMatchObject({
      title: "Read a file",
      path: "/etc/hosts",
    });
    expect(describePermission({ title: "Fetch https://example.org/a", kind: "fetch" })).toMatchObject({
      title: "Fetch a page",
      command: "https://example.org/a",
    });
    expect(describePermission({ title: "Web search: acp spec", kind: "search" })).toMatchObject({
      title: "Search the web",
      command: "acp spec",
    });
  });

  it("never makes a heading of something it can't describe", () => {
    expect(describePermission({ title: "Unknown operation", kind: "other" }).title).toBe(
      "Allow this action?",
    );
    expect(describePermission({ title: "a\nb", kind: "think" }).title).toBe("Allow this action?");
  });

  it("drops the backticks Cursor wraps a command call's title in", () => {
    const mapper = new AcpEventMapper({ newId: () => "x" });
    mapper.beginTurn("trn_1");
    const out = mapper.map({
      sessionUpdate: "tool_call",
      toolCallId: "tc_1",
      title: shellTitle("ls -la"),
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "ls -la" },
    });
    expect(out[0]).toMatchObject({ kind: "tool.started", data: { title: "ls -la" } });
    const edit = mapper.map({
      sessionUpdate: "tool_call",
      toolCallId: "tc_2",
      title: "Edit `src/app.ts`",
      kind: "edit",
      status: "in_progress",
    });
    expect(edit[0]).toMatchObject({ kind: "tool.started", data: { title: "Edit src/app.ts" } });
  });
});

const cursor = findHarness("cursor") as HarnessCatalogueEntry;
const cursorAdapter = new AcpAdapter({ entry: cursor, command: ["cursor-agent"], killAfterMs: 500 });

function launchFor(launcher: FakeAcpLauncher): JobLaunch {
  return {
    spaceId: "spc_test",
    jobId: "job_test",
    user: "m-sam",
    workdir: "/work",
    permissionMode: "ask",
    env: { TURNPANEL_JOB: "job_test" },
    files: [],
    mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_test", token: "tp_job_secret" },
    launcher,
    home: "/home/m-sam",
  };
}

async function collect(
  session: HarnessSession,
  until: (events: JobEventDraft[]) => boolean,
): Promise<JobEventDraft[]> {
  const events: JobEventDraft[] = [];
  const iterator = session.events[Symbol.asyncIterator]();
  while (!until(events)) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value as JobEventDraft);
  }
  return events;
}

/** A Cursor turn as cursor-agent 2026.10 sends it: the call announced with its summary title, then the request. */
function cursorTurn(call: Record<string, unknown>, request: Record<string, unknown>): AcpScript {
  return {
    newSession: () => ({ sessionId: "sess_1" }),
    prompt: async (params, agent) => {
      await agent.client.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "tc_1", status: "pending", ...call },
      });
      await agent.client.request("session/request_permission", {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "tc_1", status: "pending", ...request },
        options: CURSOR_OPTIONS,
      });
      return { stopReason: "end_turn" };
    },
  };
}

describe("a Cursor approval", () => {
  it.each(["direct", "nested", "mismatch", "title only", "command"])(
    "binds public reads to the actual Cursor call: %s",
    async (mode) => {
      const input = { url: "https://docs.example.org/guide", delegated: true };
      const nested = mode === "nested";
      const toolName = nested ? "tools_call" : "web_fetch";
      const args = nested ? { name: "web.fetch", input } : input;
      const rawInput = { providerIdentifier: "turnpanel", toolName, args };
      const launcher = new FakeAcpLauncher(
        cursorTurn(
          {
            title: `turnpanel: ${toolName}`,
            kind: mode === "command" ? "execute" : "other",
            ...(mode === "title only" ? {} : { rawInput }),
          },
          {
            title: `turnpanel-${toolName}: ${toolName}`,
            kind: "other",
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: `\x60\x60\x60json\n${JSON.stringify(mode === "mismatch" ? {} : args)}\n\x60\x60\x60`,
                },
              },
            ],
          },
        ),
      );
      const session = await cursorAdapter.start(launchFor(launcher));
      await session.send({ text: "read", attachments: [] }, { turnId: "trn_1", messageId: "msg_1" });
      const events = await collect(session, (e) => e.some((d) => d.kind === "approval.requested"));
      const request = events.find((e) => e.kind === "approval.requested");
      await session.close();
      expect((request?.data as { [readTarget]?: string } | undefined)?.[readTarget]).toBe(
        mode === "direct" || nested ? input.url : undefined,
      );
    },
  );

  it("asks to run the exact command, with every option Cursor offers", async () => {
    const launcher = new FakeAcpLauncher(
      cursorTurn(
        { title: shellTitle(HEREDOC), kind: "execute", rawInput: { command: HEREDOC } },
        { title: shellTitle(HEREDOC), kind: "execute" },
      ),
    );
    const session = await cursorAdapter.start(launchFor(launcher));
    await session.send({ text: "read the sheet", attachments: [] }, { turnId: "trn_1", messageId: "msg_1" });
    const events = await collect(session, (e) => e.some((d) => d.kind === "approval.requested"));
    const started = events.find((e) => e.kind === "tool.started");
    expect(started?.data).toMatchObject({ title: HEREDOC, input: { command: HEREDOC } });
    const approval = events.find((e) => e.kind === "approval.requested");
    expect(approval?.data).toMatchObject({
      callId: "tc_1",
      title: "Run a command",
      action: "command",
      command: HEREDOC,
      cwd: "/work",
      detail: "",
      options: [
        { id: "allow-once", label: "Allow once", kind: "allow_once" },
        { id: "allow-always", label: "Always allow this command", kind: "allow_always" },
        { id: "reject-once", label: "Reject", kind: "reject_once" },
      ],
    });
    // The request's arguments fence and title are not the call's output or name.
    expect(events.filter((e) => e.kind === "tool.output")).toEqual([]);
    await session.close();
  });

  it("keeps an MCP call's own name and names the tool once in the request", async () => {
    const args = { providerIdentifier: "turnpanel", toolName: "apps_list", args: {} };
    const launcher = new FakeAcpLauncher(
      cursorTurn(
        { title: "turnpanel: apps_list", kind: "other", rawInput: args },
        {
          title: "turnpanel-apps_list: apps_list",
          kind: "other",
          content: [{ type: "content", content: { type: "text", text: "```json\n{}\n```" } }],
        },
      ),
    );
    const session = await cursorAdapter.start(launchFor(launcher));
    await session.send({ text: "list apps", attachments: [] }, { turnId: "trn_1", messageId: "msg_1" });
    const events = await collect(session, (e) => e.some((d) => d.kind === "approval.requested"));
    expect(events.find((e) => e.kind === "tool.started")?.data).toMatchObject({
      title: "turnpanel: apps_list",
    });
    const approval = events.find((e) => e.kind === "approval.requested");
    expect(approval?.data).toMatchObject({ title: "Use turnpanel: apps_list", action: "tool" });
    expect(approval?.data).not.toHaveProperty("arguments");
    expect(events.filter((e) => e.kind === "tool.output")).toEqual([]);
    await session.close();
  });
});
