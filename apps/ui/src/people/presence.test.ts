import { describe, expect, it } from "vitest";
import { type SocketLike, StreamClient } from "../api/stream";
import { PresenceStore, TYPING_REPEAT_MS } from "./presence";

class FakeSocket implements SocketLike {
  readyState = 1;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: Record<string, unknown>[] = [];
  send(data: string | Uint8Array) {
    this.sent.push(JSON.parse(data as string));
  }
  close() {}
  push(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function setup() {
  const socket = new FakeSocket();
  const stream = new StreamClient({ socket: () => socket });
  const store = new PresenceStore(stream);
  // The client connects on the first subscription; open the socket so frames flow.
  const open = () => socket.onopen?.({});
  return { socket, store, open };
}

describe("presence store", () => {
  it("joins a space once however many things ask, and leaves with the last", () => {
    const { socket, store, open } = setup();
    const a = store.join("spc_a");
    open();
    const b = store.join("spc_a");
    expect(socket.sent.filter((f) => f.op === "sub")).toHaveLength(1);
    a();
    expect(socket.sent.some((f) => f.op === "unsub")).toBe(false);
    b();
    expect(socket.sent.some((f) => f.op === "unsub")).toBe(true);
  });

  it("keeps the latest list of who is here and tells listeners", () => {
    const { socket, store, open } = setup();
    let calls = 0;
    store.subscribe("spc_a", () => calls++);
    store.join("spc_a");
    open();
    const sub = (socket.sent.find((f) => f.op === "sub") as { id: string }).id;
    socket.push({
      op: "event",
      sub,
      event: {
        type: "presence",
        people: [{ personId: "usr_p", name: "Priya Shah", jobId: "job_1", typingJobId: null }],
      },
    });
    expect(store.people("spc_a")).toEqual([
      { personId: "usr_p", name: "Priya Shah", jobId: "job_1", typingJobId: null },
    ]);
    expect(calls).toBe(1);
    socket.push({ op: "event", sub, event: { nonsense: true } });
    expect(store.people("spc_a")).toHaveLength(1);
  });

  it("reports the open job and throttles repeated typing", () => {
    const { socket, store, open } = setup();
    store.join("spc_a");
    open();
    store.viewing("spc_a", "job_1");
    store.typing("spc_a", "job_1", true, 1000);
    store.typing("spc_a", "job_1", true, 1000 + TYPING_REPEAT_MS - 1);
    store.typing("spc_a", "job_1", true, 1000 + TYPING_REPEAT_MS);
    store.typing("spc_a", "job_1", false);
    const inputs = socket.sent.filter((f) => f.op === "input").map((f) => f.input);
    expect(inputs).toEqual([
      { type: "viewing", jobId: "job_1" },
      { type: "typing", jobId: "job_1", typing: true },
      { type: "typing", jobId: "job_1", typing: true },
      { type: "typing", jobId: "job_1", typing: false },
    ]);
  });

  it("sends nothing while the socket is still connecting", () => {
    const { socket, store, open } = setup();
    socket.readyState = 0;
    store.join("spc_a");
    expect(() => store.viewing("spc_a", "job_1")).not.toThrow();
    socket.readyState = 1;
    open();
    expect(socket.sent.filter((f) => f.op === "input")).toEqual([]);
  });
});
