import { ApiError, type JobEvent } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { FakeFacts, session } from "../testing/fakes.js";
import { Hub } from "./hub.js";
import { StreamServer, type StreamSocket } from "./server.js";

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .person("usr_priya", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "member");

const ev = (seq: number): JobEvent =>
  ({
    id: `evt_${seq}`,
    jobId: "job_a",
    spaceId: "spc_alpha",
    seq,
    at: "2026-10-25T00:00:00.000Z",
    kind: "message.delta",
    data: { messageId: "m", text: String(seq) },
  }) as JobEvent;

function setup(stored: JobEvent[] = []) {
  const hub = new Hub();
  const server = new StreamServer({
    hub,
    broker: new Broker(facts),
    locateJob: (id) => (id === "job_a" ? "spc_alpha" : undefined),
    replayJob: (_s, _j, after) => stored.filter((e) => e.seq > after),
  });
  const sent: { op: string; sub: string; event?: JobEvent; code?: string }[] = [];
  const socket: StreamSocket = { send: (d) => sent.push(JSON.parse(d)), close: () => {} };
  return { hub, server, sent, socket };
}

describe("the stream", () => {
  it("replays a job after afterSeq, then continues live without duplicates", () => {
    const { hub, server, sent, socket } = setup([ev(1), ev(2), ev(3)]);
    const conn = server.connect(socket, session("usr_sam"));
    conn.handle(JSON.stringify({ op: "sub", id: "s1", topic: "job:job_a", afterSeq: 1 }));
    hub.publish("job:job_a", ev(3));
    hub.publish("job:job_a", ev(4));
    expect(sent.map((f) => f.event?.seq)).toEqual([2, 3, 4]);
  });

  it("answers a heartbeat ping with pong", () => {
    const { server, sent, socket } = setup();
    const conn = server.connect(socket, session("usr_sam"));
    conn.handle(JSON.stringify({ op: "ping" }));
    expect(sent).toEqual([{ op: "pong" }]);
  });

  it("keeps a terminal subscription when the terminal refuses a keystroke", () => {
    const hub = new Hub();
    const server = new StreamServer({
      hub,
      broker: new Broker(facts),
      locateJob: () => undefined,
      replayJob: () => [],
      terminal: {
        attach: () => () => {},
        input: () => {
          throw new ApiError("forbidden", "This terminal is read-only until its owner hands you control.");
        },
      },
    });
    const sent: { op: string; sub: string; event?: unknown }[] = [];
    const conn = server.connect(
      { send: (d) => sent.push(JSON.parse(d)), close: () => {} },
      session("usr_sam"),
    );
    conn.handle(JSON.stringify({ op: "sub", id: "s1", topic: "terminal:spc_alpha:term_1" }));
    conn.handle(JSON.stringify({ op: "input", sub: "s1", input: { data: "x" } }));
    expect(sent.at(-1)).toMatchObject({
      op: "event",
      sub: "s1",
      event: { type: "notice", code: "forbidden" },
    });
    expect(conn.subscriptionCount).toBe(1);
  });

  it("refuses topics the person can't read", () => {
    const { server, sent, socket } = setup();
    const conn = server.connect(socket, session("usr_priya"));
    conn.handle(JSON.stringify({ op: "sub", id: "s1", topic: "space:spc_alpha:jobs" }));
    expect(sent[0]).toMatchObject({ op: "error", sub: "s1", code: "not_found" });
    expect(conn.subscriptionCount).toBe(0);
  });

  it("ends subscriptions when the person loses access", () => {
    const { server, sent, socket } = setup();
    const conn = server.connect(socket, session("usr_sam"));
    conn.handle(JSON.stringify({ op: "sub", id: "s1", topic: "space:spc_alpha:jobs" }));
    facts.members.delete("usr_sam/spc_alpha");
    server.accessChanged("usr_sam");
    expect(sent.at(-1)).toMatchObject({ op: "error", sub: "s1" });
    expect(conn.subscriptionCount).toBe(0);
    facts.member("usr_sam", "spc_alpha", "member");
  });

  it("hangs up the connections of a session that ended, and leaves the person's other sessions open", () => {
    const { server } = setup();
    const closed: { tab: string; code?: number }[] = [];
    const tab = (name: string): StreamSocket => ({
      send: () => {},
      close: (code) => closed.push({ tab: name, ...(code === undefined ? {} : { code }) }),
    });
    const ended = server.connect(tab("signed out"), { ...session("usr_sam"), sessionId: "ses_old" });
    ended.handle(JSON.stringify({ op: "sub", id: "s1", topic: "space:spc_alpha:jobs" }));
    server.connect(tab("other device"), { ...session("usr_sam"), sessionId: "ses_new" });
    server.connect(tab("someone else"), { ...session("usr_priya"), sessionId: "ses_old" });
    server.sessionsEnded("usr_sam", (id) => id === "ses_new");
    expect(closed).toEqual([{ tab: "signed out", code: 4401 }]);
    expect(ended.subscriptionCount).toBe(0);
  });

  it("delivers each person only their own notification events", () => {
    const { hub, server, sent, socket } = setup();
    server
      .connect(socket, session("usr_sam"))
      .handle(JSON.stringify({ op: "sub", id: "n1", topic: "workspace:notifications" }));
    hub.publish("workspace:notifications", {
      type: "notification.read",
      personId: "usr_priya",
      ids: ["ntf_1"],
    });
    hub.publish("workspace:notifications", {
      type: "notification.read",
      personId: "usr_sam",
      ids: ["ntf_2"],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.event).toMatchObject({ personId: "usr_sam" });
  });

  it("delivers each person only their own account changes", () => {
    const { hub, server, sent, socket } = setup();
    server
      .connect(socket, session("usr_sam"))
      .handle(JSON.stringify({ op: "sub", id: "a1", topic: "workspace:accounts" }));
    hub.publish("workspace:accounts", {
      type: "account.changed",
      personId: "usr_priya",
      service: "claude-code",
    });
    hub.publish("workspace:accounts", {
      type: "account.changed",
      personId: "usr_sam",
      service: "claude-code",
    });
    expect(sent).toEqual([
      {
        op: "event",
        sub: "a1",
        event: { type: "account.changed", personId: "usr_sam", service: "claude-code" },
      },
    ]);
  });

  it("lets a person follow only their own Director", () => {
    const { hub, server, sent, socket } = setup();
    const conn = server.connect(socket, session("usr_sam"));
    conn.handle(JSON.stringify({ op: "sub", id: "d1", topic: "director:usr_priya" }));
    expect(sent[0]).toMatchObject({ op: "error", sub: "d1", code: "forbidden" });
    conn.handle(JSON.stringify({ op: "sub", id: "d2", topic: "director:usr_sam" }));
    hub.publish("director:usr_priya", { type: "director.changed" });
    hub.publish("director:usr_sam", { type: "director.changed" });
    expect(sent.slice(1)).toEqual([{ op: "event", sub: "d2", event: { type: "director.changed" } }]);
  });

  it("answers malformed frames with an error", () => {
    const { server, sent, socket } = setup();
    server.connect(socket, session("usr_sam")).handle("{nope");
    expect(sent[0]).toMatchObject({ op: "error", code: "invalid_input" });
  });
});

it("relays a private desktop through the home node and closes the viewer on disconnect", async () => {
  const deps = { broker: new Broker(facts), hub: new Hub(), locateJob: () => undefined, replayJob: () => [] };
  const inputs: unknown[] = [];
  let closed = false;
  let watching = false;
  const home = new StreamServer({
    desktopJob(space, person, send) {
      expect(space).toBe("spc_alpha");
      expect(person).toBe("usr_sam");
      watching = true;
      send("job_demo");
      return () => {
        watching = false;
      };
    },
    ...deps,
    desktop: (space, person, viewer) => {
      expect(person).toBe("usr_sam");
      expect(space).toBe("spc_alpha");
      viewer.frame(Uint8Array.of(255, 216, 1));
      return {
        input: (value) => inputs.push(value),
        close: () => {
          closed = true;
        },
      };
    },
  });
  const origin = new StreamServer({
    ...deps,
    remote: {
      otherHome: () => "node_two",
      open: async ({ onFrame, principal, frame }) => {
        const peer = home.connect({ send: onFrame, close: () => {} }, principal);
        peer.handle(frame);
        return { send: (raw) => peer.handle(raw), close: () => home.disconnect(peer) };
      },
    },
  });
  const frames: Uint8Array[] = [];
  const notices: unknown[] = [];
  const conn = origin.connect(
    { send: (raw) => notices.push(JSON.parse(raw)), sendBinary: (f) => frames.push(f), close: () => {} },
    session("usr_sam"),
  );
  conn.handle(JSON.stringify({ op: "sub", id: "controller", topic: "desktop-job:spc_alpha" }));
  await Promise.resolve();
  expect(notices).toEqual([{ op: "event", sub: "controller", event: { jobId: "job_demo" } }]);
  expect(watching).toBe(true);
  conn.handle(JSON.stringify({ op: "sub", id: "desk", topic: "desktop:spc_alpha" }));
  await Promise.resolve();
  expect(Array.from(frames[0]?.slice(-3) ?? [])).toEqual([255, 216, 1]);
  conn.handle(JSON.stringify({ op: "input", sub: "desk", input: { action: "take" } }));
  expect(inputs).toEqual([{ action: "take" }]);
  origin.disconnect(conn);
  expect(closed).toBe(true);
  expect(watching).toBe(false);
});

it("redirects retired browser subscriptions to Desktop without attaching a viewer", () => {
  const server = new StreamServer({
    broker: new Broker(facts),
    hub: new Hub(),
    locateJob: () => undefined,
    replayJob: () => [],
  });
  const sent: unknown[] = [];
  const conn = server.connect({ send: (d) => sent.push(JSON.parse(d)), close: () => {} }, session("usr_sam"));
  conn.handle(JSON.stringify({ op: "sub", id: "old", topic: "browser:spc_alpha" }));
  expect(sent).toContainEqual({
    op: "error",
    sub: "old",
    code: "unavailable",
    message: "Open Desktop instead.",
  });
  server.disconnect(conn);
});

it("combines rail snapshots and live changes from remote homes without forwarding a second time", async () => {
  const hub = new Hub();
  const deps = { broker: new Broker(facts), hub: new Hub(), locateJob: () => undefined, replayJob: () => [] };
  const busy = { spaceId: "spc_alpha", running: true, attention: 0, offline: false };
  let join: (nodeId: string) => void = () => {};
  let drop = () => {};
  let open = 0;
  let detached = false;
  const home = new StreamServer({
    ...deps,
    hub,
    railSnapshot: () => [busy],
    remote: {
      otherHome: () => undefined,
      railPeers: () => {
        throw Error("rail loop");
      },
      open: async () => {
        throw Error("unexpected hop");
      },
    },
  });
  const origin = new StreamServer({
    ...deps,
    remote: {
      otherHome: (space) => (space === "spc_alpha" ? "worker" : undefined),
      railPeers: (listen) => {
        join = listen;
        join("worker");
        return () => {
          detached = true;
        };
      },
      open: async ({ principal, frame, onFrame, onEnd }) => {
        open++;
        const peer = home.connect({ send: onFrame, close: () => {} }, principal, { forwarded: true });
        peer.handle(frame);
        drop = () => {
          home.disconnect(peer);
          onEnd();
        };
        return { send: () => {}, close: () => home.disconnect(peer) };
      },
    },
  });
  const seen: unknown[] = [];
  const conn = origin.connect(
    { send: (raw) => seen.push(JSON.parse(raw).event), close: () => {} },
    session("usr_sam"),
  );
  conn.handle(JSON.stringify({ op: "sub", id: "r", topic: "workspace:rail" }));
  await Promise.resolve();
  expect(seen).toEqual([busy]);
  hub.publish("workspace:rail", { ...busy, personId: "usr_priya", attention: 3 });
  hub.publish("workspace:rail", { ...busy, personId: "usr_sam", spaceId: "spc_elsewhere" });
  expect(seen).toHaveLength(1);
  hub.publish("workspace:rail", { ...busy, personId: "usr_sam", attention: 1 });
  expect(seen.at(-1)).toEqual({ ...busy, attention: 1 });
  drop();
  expect(seen.at(-1)).toEqual({ ...busy, running: false });
  join("worker");
  join("worker");
  await Promise.resolve();
  expect(open).toBe(2);
  expect(seen.at(-1)).toEqual(busy);
  origin.disconnect(conn);
  expect(detached).toBe(true);
  hub.publish("workspace:rail", { ...busy, personId: "usr_sam", attention: 2 });
  expect(seen).toHaveLength(4);
});
