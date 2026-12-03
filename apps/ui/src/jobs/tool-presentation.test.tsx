import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ToolRow } from "./ToolCalls";
import type { ToolCall } from "./transcript";

const call: ToolCall = {
  type: "tool",
  key: "c:search",
  callId: "search",
  name: "mcp__turnpanel__web_search",
  title: "mcp__turnpanel__web_search",
  category: "turnpanel",
  input: { query: "garden plans", limit: 4 },
  locations: [],
  status: "ok",
  startedAt: "2026-11-01T12:00:00.000Z",
  endedAt: "2026-11-01T12:00:00.002Z",
  output: "",
};

describe("friendly tool steps", () => {
  it("copies a readable step and its full arguments", async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    render(<ToolRow call={call} />);
    await user.click(screen.getByRole("button", { name: /Searched the web/ }));
    await user.click(screen.getByRole("button", { name: "Copy step" }));
    expect(copy).toHaveBeenCalledWith(
      expect.stringMatching(/^Searched the web for garden plans using TurnPanel\n\n/),
    );
    expect(copy.mock.calls[0]?.[0]).toContain('"limit": 4');
  });
  it("renders the label, argument, duration and debugging tooltip", async () => {
    render(<ToolRow call={call} />);
    const row = screen.getByRole("button", { name: /Searched the web.*garden plans.*2ms/ });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("garden plans").parentElement).toHaveAttribute(
      "title",
      expect.stringContaining("TurnPanel · Web search"),
    );
    await userEvent.click(row);
    expect(screen.getByText("TurnPanel · Web search")).toBeInTheDocument();
    expect(screen.queryByText(call.name)).not.toBeInTheDocument();
    expect(screen.getByText(/"limit": 4/)).toBeInTheDocument();
  });
  it("shows an app's name, icon and tool title", () => {
    render(
      <ToolRow
        call={{
          ...call,
          name: `apps_app_${"a".repeat(26)}_list_tickets`,
          display: { name: "Garden", title: "Listed tickets", iconUrl: "/garden.svg" },
        }}
      />,
    );
    expect(
      screen.getByRole("button", { name: /Garden · Listed tickets/ }).querySelector("img"),
    ).toHaveAttribute("src", "/garden.svg");
  });
  it("updates the running wording and shows the failure reason", () => {
    const view = render(<ToolRow call={{ ...call, status: "running", endedAt: undefined }} />);
    expect(screen.getByRole("button", { name: /Searching the web for garden plans…/ })).toBeInTheDocument();
    view.rerender(<ToolRow call={{ ...call, status: "error", summary: "Connection lost" }} />);
    expect(
      screen.getByRole("button", { name: /Web search failed for garden plans using TurnPanel/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("Connection lost")).toBeInTheDocument();
  });
});

it.each(["running", "error"] as const)("keeps status styling around an app icon when %s", (status) => {
  render(
    <ToolRow
      call={{
        ...call,
        name: `apps_app_${"a".repeat(26)}_list_tickets`,
        status,
        display: { name: "Garden", title: "List tickets", iconUrl: "/garden.svg" },
      }}
    />,
  );
  const icon = screen.getByRole("button", { name: /Garden/ }).querySelector("img");
  expect(icon?.parentElement).toHaveClass(status === "running" ? "working-ring" : "bg-error/15");
});

it("renders Cursor wrappers with the same label and argument as direct calls", () => {
  render(
    <ToolRow
      call={{
        ...call,
        name: "other",
        title: "turnpanel: skills_use",
        input: { providerIdentifier: "turnpanel", toolName: "skills_use", args: { name: "gardening" } },
      }}
    />,
  );
  expect(screen.getByRole("button", { name: /Used skill.*gardening/ })).toBeInTheDocument();
});
