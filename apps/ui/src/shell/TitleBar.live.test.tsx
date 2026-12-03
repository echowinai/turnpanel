import { act, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { StreamProvider, useWorkspaceStream } from "../api/hooks";
import { type SocketLike, StreamClient } from "../api/stream";
import { renderPage } from "../testing/harness";
import { TitleBar } from "./TitleBar";

class Socket implements SocketLike {
  readyState = 0;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  sent: { op: string; id: string; topic?: string }[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
}
function Bar() {
  useWorkspaceStream();
  return <TitleBar nav={null} recentsToggle={null} searchHint="Ctrl K" onSearch={() => {}} />;
}
it("a member's existing title bar follows shared appearance events without a reload", async () => {
  const socket = new Socket();
  const stream = new StreamClient({ url: "ws://example.test/stream", socket: () => socket });
  let colour = "default";
  const rendered = renderPage(
    <StreamProvider client={stream}>
      <Bar />
    </StreamProvider>,
    {
      me: { id: "usr_priya", role: "member" },
      getJson: () => ({ organization: "Northwind Studio", titleBarColour: colour }),
    },
  );
  await screen.findByText("Northwind Studio");
  expect(document.querySelector("header")).toHaveAttribute("data-title-bar-colour", "default");
  act(() => {
    socket.readyState = 1;
    socket.onopen?.({});
  });
  const sub = socket.sent.find((frame) => frame.topic === "workspace:appearance");
  expect(sub).toBeDefined();
  colour = "berry";
  act(() =>
    socket.onmessage?.({
      data: JSON.stringify({ op: "event", sub: sub?.id, event: { titleBarColour: colour } }),
    }),
  );
  await waitFor(() =>
    expect(document.querySelector("header")).toHaveAttribute("data-title-bar-colour", "berry"),
  );
  expect(rendered.callTool.mock.calls.some(([name]) => name === "settings.set")).toBe(false);
  act(() => stream.close());
});
