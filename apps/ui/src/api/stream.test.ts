import type { ClientFrame } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SocketLike, StreamClient } from "./stream";

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: ClientFrame[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as ClientFrame);
  }
  close() {
    this.readyState = 3;
  }
  // Test controls.
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  serverEvent(sub: string, event: unknown) {
    this.onmessage?.({ data: JSON.stringify({ op: "event", sub, event }) });
  }
}

const last = () => FakeSocket.all[FakeSocket.all.length - 1] as FakeSocket;
const client = () =>
  new StreamClient({
    url: "ws://test/api/v1/stream",
    socket: (url) => new FakeSocket(url),
    backoff: { baseMs: 100, maxMs: 1000, jitter: 0 },
  });

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("StreamClient", () => {
  it("sends a subscription once the socket opens and delivers its events", () => {
    const stream = client();
    const onEvent = vi.fn();
    stream.subscribe("workspace:rail", undefined, onEvent);
    last().open();
    expect(last().sent).toEqual([{ op: "sub", id: "s1", topic: "workspace:rail" }]);
    last().serverEvent("s1", { spaceId: "spc_marketing" });
    expect(onEvent).toHaveBeenCalledWith({ spaceId: "spc_marketing" });
  });

  it("resubscribes after a reconnect, resuming a job topic after the last event it saw", () => {
    const stream = client();
    const onJob = vi.fn();
    stream.subscribe("job:job_one", 4, onJob);
    stream.subscribe("workspace:rail", undefined, vi.fn());
    last().open();
    last().serverEvent("s1", { seq: 5 });
    last().serverEvent("s1", { seq: 6 });
    last().serverEvent("s1", { seq: 6 }); // a repeat must not move the cursor back or forward

    last().drop();
    expect(FakeSocket.all).toHaveLength(1); // waits for the backoff
    vi.advanceTimersByTime(100);
    expect(FakeSocket.all).toHaveLength(2);
    last().open();

    expect(last().sent).toEqual([
      { op: "sub", id: "s1", topic: "job:job_one", afterSeq: 6 },
      { op: "sub", id: "s2", topic: "workspace:rail" },
    ]);
    last().serverEvent("s1", { seq: 7 });
    expect(onJob).toHaveBeenLastCalledWith({ seq: 7 });
  });

  it("connects again at once when asked (a page back from the background), resuming job topics, and reads as a reconnect", () => {
    const statuses: string[] = [];
    const stream = new StreamClient({
      url: "ws://test/api/v1/stream",
      socket: (url) => new FakeSocket(url),
      backoff: { baseMs: 100, maxMs: 1000, jitter: 0 },
      onStatus: (s) => statuses.push(s),
    });
    const onJob = vi.fn();
    stream.subscribe("job:job_one", 4, onJob);
    last().open();
    last().serverEvent("s1", { seq: 9 });
    const stale = last();
    // The phone left the socket for dead without closing it.
    stream.reconnect();
    expect(stale.readyState).toBe(3);
    expect(FakeSocket.all).toHaveLength(2);
    last().open();
    expect(last().sent).toEqual([{ op: "sub", id: "s1", topic: "job:job_one", afterSeq: 9 }]);
    expect(statuses).toEqual(["connecting", "open", "reconnecting", "open"]);
    // The old socket saying anything now changes nothing.
    stale.serverEvent("s1", { seq: 3 });
    expect(onJob).toHaveBeenCalledTimes(1);
  });

  it("backs off further each time the connection fails, and starts over once it opens", () => {
    const stream = client();
    stream.subscribe("models", undefined, vi.fn());
    last().drop();
    vi.advanceTimersByTime(99);
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(2);
    last().drop();
    vi.advanceTimersByTime(199);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(3);
    last().open();
    last().drop();
    vi.advanceTimersByTime(100);
    expect(FakeSocket.all).toHaveLength(4);
  });

  it("stops delivering and tells the server when a subscription is dropped", () => {
    const stream = client();
    const onEvent = vi.fn();
    const stop = stream.subscribe("models", undefined, onEvent);
    stream.subscribe("workspace:rail", undefined, vi.fn());
    last().open();
    stop();
    expect(last().sent.at(-1)).toEqual({ op: "unsub", id: "s1" });
    last().serverEvent("s1", { anything: true });
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("closes the socket when the last subscription goes and doesn't reconnect", () => {
    const stream = client();
    const stop = stream.subscribe("models", undefined, vi.fn());
    last().open();
    const socket = last();
    stop();
    expect(socket.readyState).toBe(3);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("doesn't bring back a subscription the server ended", () => {
    const onSubscriptionError = vi.fn();
    const stream = new StreamClient({
      url: "ws://test",
      socket: (url) => new FakeSocket(url),
      backoff: { baseMs: 100, maxMs: 1000, jitter: 0 },
      onSubscriptionError,
    });
    stream.subscribe("job:job_one", undefined, vi.fn());
    stream.subscribe("models", undefined, vi.fn());
    last().open();
    last().onmessage?.({
      data: JSON.stringify({ op: "error", sub: "s1", code: "forbidden", message: "No access." }),
    });
    expect(onSubscriptionError).toHaveBeenCalledWith("job:job_one", "forbidden", "No access.");
    last().drop();
    vi.advanceTimersByTime(100);
    last().open();
    expect(last().sent.map((f) => f.op === "sub" && f.topic)).toEqual(["models"]);
  });

  it("pings a quiet socket and replaces one that stopped answering without closing", () => {
    const stream = new StreamClient({
      url: "ws://test",
      socket: (url) => new FakeSocket(url),
      backoff: { baseMs: 100, maxMs: 1000, jitter: 0 },
      heartbeat: { intervalMs: 20_000, timeoutMs: 10_000 },
    });
    const statuses: string[] = [];
    stream.onStatusChange((s) => statuses.push(s));
    stream.subscribe("job:job_one", undefined, vi.fn());
    last().open();
    vi.advanceTimersByTime(20_000);
    expect(last().sent.at(-1)).toEqual({ op: "ping" });
    // Answered: the socket stays.
    last().onmessage?.({ data: JSON.stringify({ op: "pong" }) });
    vi.advanceTimersByTime(20_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(last().sent.filter((f) => f.op === "ping")).toHaveLength(2);
    // Not answered: a new socket, with the subscription put back on it.
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(statuses.at(-1)).toBe("reconnecting");
    last().open();
    expect(last().sent[0]).toMatchObject({ op: "sub", topic: "job:job_one" });
  });

  it("tells a channel when the server ends its subscription", () => {
    const stream = client();
    const onError = vi.fn();
    stream.open("terminal:spc_1:term_1", { onEvent: vi.fn(), onBinary: vi.fn(), onError });
    last().open();
    last().onmessage?.({
      data: JSON.stringify({ op: "error", sub: "s1", code: "not_found", message: "Gone." }),
    });
    expect(onError).toHaveBeenCalledWith("not_found", "Gone.");
  });
});
