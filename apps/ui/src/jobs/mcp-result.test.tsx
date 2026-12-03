import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { McpResultView, words } from "./McpResult";
import { ToolRow } from "./ToolCalls";
import type { ToolCall } from "./transcript";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("structured content", () => {
  it("reads as labelled fields and a table, not JSON, with the raw JSON one click away", async () => {
    const structured = {
      room_name: "Juniper",
      floor: 2,
      hasProjector: true,
      bookings: [
        { who: "Sam Rivera", from: "09:00", people: 3 },
        { who: "Priya Shah", from: "11:30", people: 5 },
      ],
    };
    render(
      <McpResultView
        result={{
          content: [{ type: "text", text: JSON.stringify(structured) }],
          structuredContent: structured,
          outputSchema: { type: "object", properties: { floor: { type: "integer", title: "Floor number" } } },
        }}
      />,
    );
    expect(screen.getByText("Room name")).toBeInTheDocument();
    expect(screen.getByText("Juniper")).toBeInTheDocument();
    // A title from the tool's output schema wins over the key.
    expect(screen.getByText("Floor number")).toBeInTheDocument();
    expect(screen.getByText("Yes")).toBeInTheDocument();
    const table = screen.getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Who", "From", "People"]);
    expect(within(table).getByText("Priya Shah")).toBeInTheDocument();
    // The text block that only repeats the structured content as JSON isn't shown twice.
    expect(screen.queryByText(/"room_name"/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show raw JSON" }));
    expect(screen.getByText(/"room_name": "Juniper"/)).toBeInTheDocument();
  });

  it("turns keys into words", () => {
    expect(words("room_name")).toBe("Room name");
    expect(words("hasProjector")).toBe("Has projector");
  });
});

describe("content blocks", () => {
  it("shows text, images, audio, embedded resources and resource links", () => {
    render(
      <McpResultView
        result={{
          content: [
            { type: "text", text: "Booked the room." },
            { type: "image", mimeType: "image/png", data: PNG },
            { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
            {
              type: "resource",
              resource: {
                uri: "file:///space/notes/booking.md",
                mimeType: "text/markdown",
                text: "# Booking",
              },
            },
            {
              type: "resource_link",
              uri: "https://rooms.example.com/juniper",
              name: "juniper",
              title: "Juniper room",
              description: "Second floor, east side",
              mimeType: "text/html",
            },
            { type: "resource_link", uri: "file:///space/plan.pdf", name: "plan.pdf", size: 2048 },
          ],
        }}
      />,
    );
    expect(screen.getByText("Booked the room.")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Returned by the tool" })).toHaveAttribute(
      "src",
      `data:image/png;base64,${PNG}`,
    );
    expect(document.querySelector("audio")).toHaveAttribute("src", "data:audio/wav;base64,UklGRg==");
    expect(screen.getByText("# Booking")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Juniper room" })).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("Second floor, east side")).toBeInTheDocument();
    // A link that isn't a web page is named, not made clickable.
    expect(screen.queryByRole("link", { name: "plan.pdf" })).not.toBeInTheDocument();
    expect(screen.getByText("plan.pdf")).toBeInTheDocument();
  });

  it("never draws an SVG or an image that was too large to keep, and says what it was", () => {
    render(
      <McpResultView
        result={{
          content: [
            { type: "image", mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" },
            { type: "image", mimeType: "image/png", omittedBytes: 900_000 },
          ],
        }}
      />,
    );
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText(/An image \(image\/svg\+xml\)/)).toBeInTheDocument();
    expect(screen.getByText(/too large to keep here/)).toBeInTheDocument();
  });

  it("puts higher priority first and folds away what is only for the agent", async () => {
    render(
      <McpResultView
        result={{
          content: [
            { type: "text", text: "Second", annotations: { priority: 0.2 } },
            { type: "text", text: "First", annotations: { priority: 0.9, audience: ["user"] } },
            { type: "text", text: "Agent notes", annotations: { audience: ["assistant"] } },
          ],
        }}
      />,
    );
    const shown = screen.getAllByText(/First|Second/).map((n) => n.textContent);
    expect(shown).toEqual(["First", "Second"]);
    expect(screen.getByText("1 part meant for the agent")).toBeInTheDocument();
  });

  it("says when the tool reported an error", () => {
    render(
      <McpResultView
        result={{ content: [{ type: "text", text: "Room not found" }], isError: true, server: "bookings" }}
      />,
    );
    expect(screen.getByText("bookings reported an error.")).toBeInTheDocument();
    expect(screen.getByText("Room not found")).toBeInTheDocument();
  });
});

describe("content TurnPanel doesn't know yet", () => {
  it("is named by its type with what it sent one click away, never dropped", async () => {
    render(
      <McpResultView
        result={{
          content: [
            { type: "text", text: "Here is the model" },
            { type: "hologram", frames: 24, uri: "holo://lobby" },
            { type: "image" },
          ],
        }}
      />,
    );
    expect(screen.getByText("Here is the model")).toBeInTheDocument();
    expect(screen.getByText(/A "hologram" block TurnPanel can't show yet/)).toBeInTheDocument();
    // A known type that isn't well formed is unknown too.
    expect(screen.getByText(/A "image" block TurnPanel can't show yet/)).toBeInTheDocument();
    const [first] = screen.getAllByRole("button", { name: "Show what it sent" });
    if (!first) throw new Error("no button");
    await userEvent.click(first);
    expect(screen.getByText(/"frames": 24/)).toBeInTheDocument();
  });
});

describe("on a tool row", () => {
  const call: ToolCall = {
    type: "tool",
    key: "c:mcp_7",
    callId: "mcp_7",
    name: "bookings.reserve",
    title: "bookings: reserve",
    category: "other",
    input: { room: "Juniper" },
    locations: [],
    status: "running",
    startedAt: "2026-11-03T10:00:00.000Z",
    output: "",
  };

  it("shows the server's progress while the call runs", () => {
    render(
      <ToolRow call={{ ...call, progress: { message: "Checking the calendar", progress: 2, total: 5 } }} />,
    );
    expect(screen.getByText("Checking the calendar 40%")).toBeInTheDocument();
  });

  it("opens to the result's own view instead of its text", async () => {
    render(
      <ToolRow
        call={{
          ...call,
          status: "ok",
          endedAt: "2026-11-03T10:00:02.000Z",
          output: "Booked",
          result: { content: [{ type: "text", text: "Booked" }], structuredContent: { room: "Juniper" } },
        }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /bookings: reserve/ }));
    expect(screen.getByText("Room")).toBeInTheDocument();
    expect(document.querySelector("[data-mcp-result]")).not.toBeNull();
  });

  it("reads a TurnPanel tool's JSON answer as fields", async () => {
    render(
      <ToolRow
        call={{
          ...call,
          name: "mcp__turnpanel__jobs_get",
          title: "TurnPanel jobs get",
          category: "turnpanel",
          status: "ok",
          endedAt: "2026-11-03T10:00:02.000Z",
          output: '{"title":"Weekly report","status":"idle"}',
        }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /Read the job/ }));
    expect(screen.getByText("Weekly report")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show raw JSON" })).toBeInTheDocument();
  });
});
