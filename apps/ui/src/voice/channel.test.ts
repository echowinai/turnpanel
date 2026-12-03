import { describe, expect, it } from "vitest";
import { type SocketLike, StreamClient } from "../api/stream";

class FakeSocket implements SocketLike {
  readyState = 1;
  binaryType = "";
  sent: (string | Uint8Array)[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  send(data: string | Uint8Array) {
    this.sent.push(data);
  }
  close() {}
}

describe("StreamClient channels", () => {
  it("subscribes, sends input and binary up the same subscription, and routes binary down", () => {
    const socket = new FakeSocket();
    const client = new StreamClient({ socket: () => socket });
    const events: unknown[] = [];
    const binary: [Uint8Array, string][] = [];
    const channel = client.open("voice:vsn_1", {
      onEvent: (e) => events.push(e),
      onBinary: (d, id) => binary.push([d, id]),
    });
    socket.onopen?.({});
    expect(socket.binaryType).toBe("arraybuffer");
    expect(JSON.parse(socket.sent[0] as string)).toEqual({ op: "sub", id: channel.id, topic: "voice:vsn_1" });

    channel.input({ type: "mute", muted: true });
    expect(JSON.parse(socket.sent[1] as string)).toEqual({
      op: "input",
      sub: channel.id,
      input: { type: "mute", muted: true },
    });
    const bytes = new Uint8Array([1, 2, 3]);
    channel.sendBinary(bytes);
    expect(socket.sent[2]).toBe(bytes);

    socket.onmessage?.({
      data: JSON.stringify({ op: "event", sub: channel.id, event: { type: "state", state: "listening" } }),
    });
    expect(events).toEqual([{ type: "state", state: "listening" }]);
    socket.onmessage?.({ data: new Uint8Array([9, 8]).buffer });
    expect(binary[0]?.[0]).toEqual(new Uint8Array([9, 8]));
    expect(binary[0]?.[1]).toBe(channel.id);
  });

  it("stops sending once the channel is closed", () => {
    const socket = new FakeSocket();
    const client = new StreamClient({ socket: () => socket });
    const channel = client.open("voice:vsn_1", { onEvent: () => undefined, onBinary: () => undefined });
    socket.onopen?.({});
    channel.close();
    const before = socket.sent.length;
    channel.input({ type: "commit" });
    channel.sendBinary(new Uint8Array(2));
    expect(socket.sent.length).toBe(before);
  });
});
