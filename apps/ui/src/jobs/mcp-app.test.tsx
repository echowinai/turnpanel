import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  AppViewButton,
  AppViewContext,
  type AppViewHost,
  answerAppMessage,
  isIntegrationCall,
  sandboxedDocument,
} from "./McpApp";
import type { ToolCall } from "./transcript";

const call: ToolCall = {
  type: "tool",
  key: "c:toolu_9",
  callId: "toolu_9",
  name: "mcp__turnpanel__int_bookings_room_view",
  title: "bookings: room view",
  category: "turnpanel",
  input: { room: "juniper" },
  locations: [],
  status: "ok",
  startedAt: "2026-11-03T10:00:00.000Z",
  endedAt: "2026-11-03T10:00:01.000Z",
  output: "Booked Juniper for 4.",
  result: {
    content: [{ type: "text", text: "Booked Juniper for 4." }],
    structuredContent: { room: "Juniper", people: 4 },
  },
};

describe("an MCP Apps view (ui://)", () => {
  it("runs under TurnPanel's policy, placed before anything of the server's, with only the domains it declared", () => {
    const doc = sandboxedDocument("<html><body><script>1</script></body></html>", {
      connectDomains: ["https://api.example.com", "'unsafe-eval'"],
      resourceDomains: ["https://cdn.example.com"],
    });
    expect(doc.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain("connect-src https://api.example.com;");
    expect(doc).toContain("img-src data: https://cdn.example.com");
    expect(doc).not.toContain("unsafe-eval");
    expect(sandboxedDocument("<p>x</p>", undefined)).toContain("connect-src 'none'");
  });

  it("answers the view's handshake with the call's input and result, and refuses what it doesn't offer", () => {
    const ctx = {
      theme: "dark" as const,
      input: call.input,
      result: call.result as { content: unknown[]; structuredContent?: unknown },
      openLink: vi.fn(() => true),
      resize: vi.fn(),
    };
    const out = answerAppMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }, ctx);
    expect(out[0]).toMatchObject({ id: 1, result: { hostContext: { theme: "dark" } } });
    expect(out[1]).toEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { room: "juniper" } },
    });
    expect(out[2]).toMatchObject({
      method: "ui/notifications/tool-result",
      params: { structuredContent: { room: "Juniper", people: 4 } },
    });
    expect(
      answerAppMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} }, ctx)[0],
    ).toMatchObject({
      id: 2,
      error: { code: -32601 },
    });
    answerAppMessage(
      { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 420 } },
      ctx,
    );
    expect(ctx.resize).toHaveBeenCalledWith(420);
    expect(
      answerAppMessage(
        { jsonrpc: "2.0", id: 3, method: "ui/open-link", params: { url: "https://rooms.example.com" } },
        ctx,
      )[0],
    ).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {},
    });
    expect(ctx.openLink).toHaveBeenCalledWith("https://rooms.example.com");
  });

  it("offers a button only on an integration call whose tool declares a view, and opens it sandboxed", async () => {
    expect(isIntegrationCall("mcp__turnpanel__int_bookings_room_view")).toBe(true);
    expect(isIntegrationCall("turnpanel.int_bookings_room_view")).toBe(true);
    expect(isIntegrationCall("mcp__turnpanel__files_read")).toBe(false);
    const host: AppViewHost = {
      view: vi.fn(async (_tool: string, read: boolean) =>
        read
          ? { available: true, uri: "ui://bookings/room-view", server: "bookings", html: "<h1>Room</h1>" }
          : { available: true, uri: "ui://bookings/room-view", server: "bookings" },
      ),
    };
    render(
      <AppViewContext.Provider value={host}>
        <AppViewButton call={call} />
      </AppViewContext.Provider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Open the tool's view" }));
    const frame = await screen.findByTitle("bookings's view (ui://bookings/room-view)");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain("<h1>Room</h1>");
    expect(host.view).toHaveBeenCalledWith("mcp__turnpanel__int_bookings_room_view", true);
  });

  it("shows nothing for a tool without a view", async () => {
    const host: AppViewHost = { view: vi.fn(async () => ({ available: false })) };
    render(
      <AppViewContext.Provider value={host}>
        <AppViewButton call={call} />
      </AppViewContext.Provider>,
    );
    await Promise.resolve();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
