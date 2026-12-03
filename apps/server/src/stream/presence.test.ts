import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { FakeFacts, session } from "../testing/fakes.js";
import { Hub } from "./hub.js";
import { StreamServer, type StreamSocket } from "./server.js";

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .person("usr_priya", "member")
  .person("usr_lee", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "member")
  .member("usr_priya", "spc_alpha", "member");

const names: Record<string, string> = { usr_sam: "Sam Rivera", usr_priya: "Priya Shah" };

function client(server: StreamServer, personId: string) {
  const sent: {
    op: string;
    sub: string;
    event?: { people: { name: string; jobId: string | null; typingJobId: string | null }[] };
  }[] = [];
  const socket: StreamSocket = { send: (d) => sent.push(JSON.parse(d)), close: () => {} };
  const conn = server.connect(socket, session(personId));
  return {
    conn,
    sent,
    last: () => sent.at(-1)?.event?.people ?? [],
    sub: () => conn.handle(JSON.stringify({ op: "sub", id: "p", topic: "space:spc_alpha:presence" })),
    say: (input: unknown) => conn.handle(JSON.stringify({ op: "input", sub: "p", input })),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("space presence", () => {
  const make = () =>
    new StreamServer({
      hub: new Hub(),
      broker: new Broker(facts),
      locateJob: () => undefined,
      replayJob: () => [],
      personName: (id) => names[id],
    });

  it("tells a new subscriber who is here, including themselves, and everyone when someone joins or leaves", () => {
    const server = make();
    const sam = client(server, "usr_sam");
    sam.sub();
    expect(sam.last().map((p) => p.name)).toEqual(["Sam Rivera"]);
    const priya = client(server, "usr_priya");
    priya.sub();
    expect(sam.last().map((p) => p.name)).toEqual(["Sam Rivera", "Priya Shah"]);
    expect(priya.last()).toHaveLength(2);
    priya.conn.handle(JSON.stringify({ op: "unsub", id: "p" }));
    expect(sam.last().map((p) => p.name)).toEqual(["Sam Rivera"]);
  });

  it("drops someone whose socket closed", () => {
    const server = make();
    const sam = client(server, "usr_sam");
    sam.sub();
    const priya = client(server, "usr_priya");
    priya.sub();
    server.disconnect(priya.conn);
    expect(sam.last().map((p) => p.name)).toEqual(["Sam Rivera"]);
  });

  it("shows which job someone has open and that they are typing, and lets typing lapse", () => {
    const server = make();
    const sam = client(server, "usr_sam");
    sam.sub();
    const priya = client(server, "usr_priya");
    priya.sub();
    priya.say({ type: "viewing", jobId: "job_a" });
    priya.say({ type: "typing", jobId: "job_a", typing: true });
    expect(sam.last().find((p) => p.name === "Priya Shah")).toMatchObject({
      jobId: "job_a",
      typingJobId: "job_a",
    });
    const before = sam.sent.length;
    priya.say({ type: "typing", jobId: "job_a", typing: true });
    expect(sam.sent.length).toBe(before);
    vi.advanceTimersByTime(7000);
    expect(sam.last().find((p) => p.name === "Priya Shah")?.typingJobId).toBeNull();
  });

  it("refuses people who can't read the space and ignores malformed reports", () => {
    const server = make();
    const lee = client(server, "usr_lee");
    lee.sub();
    expect(lee.sent[0]).toMatchObject({ op: "error", code: "not_found" });
    const sam = client(server, "usr_sam");
    sam.sub();
    sam.say({ type: "dance" });
    expect(sam.last()).toHaveLength(1);
  });
});
