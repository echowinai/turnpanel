import { ApiError } from "@turnpanel/api";
import { decodeLiveFrame, type LiveFrame } from "@turnpanel/api/browser-live";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import type { LiveViewer } from "../browser/live.js";
import { FakeFacts, session } from "../testing/fakes.js";
import { Hub } from "./hub.js";
import { type BrowserStreamPort, StreamServer, type StreamSocket } from "./server.js";

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .person("usr_ana", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "member")
  .member("usr_ana", "spc_alpha", "viewer");

const frame: LiveFrame = {
  seq: 3,
  keyframe: true,
  codec: "h264",
  captureTime: 1_761_400_000_000,
  width: 390,
  height: 844,
  payload: Uint8Array.from([0, 0, 0, 1, 9, 0xf0]),
};

function setup() {
  const attached: { spaceId: string; viewer: LiveViewer; canControl: boolean; detached: boolean }[] = [];
  const inputs: unknown[] = [];
  const port: BrowserStreamPort = {
    attach(spaceId, viewer, opts) {
      const entry = { spaceId, viewer, canControl: opts.canControl, detached: false };
      attached.push(entry);
      return () => {
        entry.detached = true;
      };
    },
    async input(_spaceId, _viewer, input) {
      inputs.push(input);
      return (input as { type: string }).type === "take"
        ? { code: "forbidden", message: "Nope." }
        : undefined;
    },
  };
  const server = new StreamServer({
    hub: new Hub(),
    broker: new Broker(facts),
    locateJob: () => undefined,
    replayJob: () => [],
    browser: port,
  });
  const text: { op: string; sub: string; event?: unknown; code?: string }[] = [];
  const binary: Uint8Array[] = [];
  let buffered = 0;
  const socket: StreamSocket = {
    send: (d) => text.push(JSON.parse(d)),
    sendBinary: (d) => binary.push(d),
    bufferedAmount: () => buffered,
    close: () => {},
  };
  return { server, socket, attached, inputs, text, binary, setBuffered: (n: number) => (buffered = n) };
}

describe("the browser topic on the stream", () => {
  it("sends frames as binary messages carrying the subscription id, and events as JSON", () => {
    const { server, socket, attached, text, binary } = setup();
    const conn = server.connect(socket, session("usr_sam"));
    conn.handle(JSON.stringify({ op: "sub", id: "s7", topic: "browser:spc_alpha" }));
    expect(attached).toHaveLength(1);
    expect(attached[0]?.canControl).toBe(true);
    const viewer = attached[0]?.viewer as LiveViewer;
    expect(viewer.personId).toBe("usr_sam");
    viewer.sendFrame(frame);
    viewer.sendEvent({ type: "notice", code: "x", message: "hello" });
    expect(binary).toHaveLength(1);
    expect(decodeLiveFrame(binary[0] as Uint8Array)).toMatchObject({
      sub: "s7",
      seq: 3,
      keyframe: true,
      width: 390,
    });
    expect(text).toEqual([
      { op: "event", sub: "s7", event: { type: "notice", code: "x", message: "hello" } },
    ]);
  });

  it("lets someone who can only read watch, but not take control", () => {
    const { server, socket, attached } = setup();
    const conn = server.connect(socket, session("usr_ana"));
    conn.handle(JSON.stringify({ op: "sub", id: "s1", topic: "browser:spc_alpha" }));
    expect(attached[0]?.canControl).toBe(false);
  });

  it("refuses someone who isn't in the space", () => {
    const { server, socket, attached, text } = setup();
    facts.person("usr_zed", "member");
    const conn = server.connect(socket, session("usr_zed"));
    conn.handle(JSON.stringify({ op: "sub", id: "s1", topic: "browser:spc_alpha" }));
    expect(attached).toHaveLength(0);
    expect(text[0]).toMatchObject({ op: "error", sub: "s1" });
  });

  it("reports how much the socket still has to send, for per-viewer pacing", () => {
    const { server, socket, attached, setBuffered } = setup();
    const conn = server.connect(socket, session("usr_sam"));
    conn.handle(JSON.stringify({ op: "sub", id: "s1", topic: "browser:spc_alpha" }));
    const viewer = attached[0]?.viewer as LiveViewer;
    expect(viewer.buffered()).toBe(0);
    setBuffered(123_456);
    expect(viewer.buffered()).toBe(123_456);
  });

  it("routes input up the same subscription and shows a refusal to the viewer", async () => {
    const { server, socket, inputs, text } = setup();
    const conn = server.connect(socket, session("usr_sam"));
    conn.handle(JSON.stringify({ op: "sub", id: "s1", topic: "browser:spc_alpha" }));
    conn.handle(
      JSON.stringify({ op: "input", sub: "s1", input: { type: "mouse", action: "move", x: 1, y: 2 } }),
    );
    conn.handle(JSON.stringify({ op: "input", sub: "s1", input: { type: "take" } }));
    await new Promise((r) => setTimeout(r, 0));
    expect(inputs).toHaveLength(2);
    // A notice, not an error frame, so the subscription stays.
    expect(text).toEqual([
      { op: "event", sub: "s1", event: { type: "notice", code: "forbidden", message: "Nope." } },
    ]);
  });

  it("detaches the viewer on unsubscribe, on disconnect and when access is lost", () => {
    const a = setup();
    const c1 = a.server.connect(a.socket, session("usr_sam"));
    c1.handle(JSON.stringify({ op: "sub", id: "s1", topic: "browser:spc_alpha" }));
    c1.handle(JSON.stringify({ op: "unsub", id: "s1" }));
    expect(a.attached[0]?.detached).toBe(true);

    const b = setup();
    const c2 = b.server.connect(b.socket, session("usr_sam"));
    c2.handle(JSON.stringify({ op: "sub", id: "s2", topic: "browser:spc_alpha" }));
    b.server.disconnect(c2);
    expect(b.attached[0]?.detached).toBe(true);

    const c = setup();
    const c3 = c.server.connect(c.socket, session("usr_sam"));
    c3.handle(JSON.stringify({ op: "sub", id: "s3", topic: "browser:spc_alpha" }));
    facts.members.delete("usr_sam/spc_alpha");
    c.server.accessChanged("usr_sam");
    facts.member("usr_sam", "spc_alpha", "member");
    expect(c.attached[0]?.detached).toBe(true);
    expect(c.text.at(-1)).toMatchObject({ op: "error", sub: "s3" });
  });

  it("ends only that subscription with an error when the browser can't attach, and the connection keeps working", () => {
    const c = setup();
    const unavailable = new ApiError("unavailable", "A space on this computer needs Chrome on this machine.");
    const failing: BrowserStreamPort = {
      attach() {
        throw unavailable;
      },
      input: async () => undefined,
    };
    const server = new StreamServer({
      hub: new Hub(),
      broker: new Broker(facts),
      locateJob: () => undefined,
      replayJob: () => [],
      browser: failing,
    });
    const conn = server.connect(c.socket, session("usr_sam"));
    expect(() =>
      conn.handle(JSON.stringify({ op: "sub", id: "b1", topic: "browser:spc_alpha" })),
    ).not.toThrow();
    expect(c.text.at(-1)).toMatchObject({ op: "error", sub: "b1", code: "unavailable" });
    conn.handle(JSON.stringify({ op: "sub", id: "n1", topic: "notifications" }));
    expect(c.text.filter((t) => t.sub === "n1" && t.op === "error")).toHaveLength(0);
  });
});
