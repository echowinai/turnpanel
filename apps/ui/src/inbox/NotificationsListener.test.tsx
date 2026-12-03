import { act, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { StreamProvider } from "../api/hooks";
import { type SocketLike, StreamClient } from "../api/stream";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { InboxBadge, useInboxCounts } from "./counts";
import { NotificationsListener } from "./NotificationsListener";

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

function Badge() {
  return <InboxBadge counts={useInboxCounts().data} />;
}

it("refreshes the inbox badges when a notification arrives on the stream", async () => {
  const socket = new Socket();
  const stream = new StreamClient({ url: "ws://example.test/stream", socket: () => socket });
  let unread = 0;
  const { callTool } = renderPage(
    <StreamProvider client={stream}>
      <NotificationsListener />
      <Badge />
    </StreamProvider>,
    {
      tools: {
        "notifications.counts": () => ({ unread, urgent: 0, spaces: {} }),
        "notifications.preferences.get": () => ({
          rules: [],
          quietHours: null,
          popups: false,
          emailUnavailable: null,
        }),
      },
    },
  );
  await waitFor(() =>
    expect(callTool.mock.calls.some(([name]) => name === "notifications.counts")).toBe(true),
  );
  act(() => {
    socket.readyState = 1;
    socket.onopen?.({});
  });
  const sub = socket.sent.find((frame) => frame.topic === "workspace:notifications");
  expect(sub).toBeDefined();
  expect(document.querySelector("[data-inbox-badge]")).toBeNull();
  unread = 1;
  act(() =>
    socket.onmessage?.({
      data: JSON.stringify({
        op: "event",
        sub: sub?.id,
        event: {
          type: "notification.created",
          personId: "usr_sam",
          notification: {
            id: "ntf_1",
            personId: "usr_sam",
            type: "job_finished",
            kind: "job.finished",
            priority: "info",
            spaceId: marketing.id,
            title: "Draft the post finished",
            body: null,
            link: null,
            source: { kind: "job" },
            request: null,
            createdAt: "2026-11-19T09:00:00.000Z",
            readAt: null,
          },
        },
      }),
    }),
  );
  await waitFor(() => expect(document.querySelector("[data-inbox-badge]")).toHaveTextContent("1"));
  act(() => stream.close());
});
