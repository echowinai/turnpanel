import { describe, expect, it } from "vitest";
import type { TauriGlobal } from "../shell/desktop";
import {
  DesktopForwards,
  fromBase64,
  type LanAddress,
  lanOf,
  reachableAt,
  sameLan,
  toBase64,
} from "./desktop-forwards";

const SPACE = "spc_marketing";

/** The shell's side: commands answered in memory, and a way to send its events to the page. */
function fakeShell() {
  const calls: { command: string; args: Record<string, unknown> | undefined }[] = [];
  let emit: (payload: unknown) => void = () => {};
  const shell: TauriGlobal = {
    core: {
      invoke: async <T>(command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === "forward_open")
          return { port: 3001, host: "127.0.0.1", owner: "main", existing: false, mine: true } as T;
        if (command === "forward_list") return { open: [], seen: [`${SPACE}:3000`] } as T;
        if (command === "forward_rebind") {
          if (args?.bindAddress === "192.168.1.99")
            throw "Port 3001 is in use on 192.168.1.99 by another program";
          const host = !args?.allowLan ? "127.0.0.1" : ((args?.bindAddress as string | undefined) ?? "::");
          return { port: 3001, host, owner: "main", existing: true, mine: true } as T;
        }
        return undefined as T;
      },
    },
    event: {
      listen: async <T>(_event: string, handler: (e: { payload: T }) => void) => {
        emit = (payload) => handler({ payload: payload as T });
        return () => {};
      },
    },
  };
  return { shell, calls, emit: (p: unknown) => emit(p) };
}

/** A WebSocket that stays connecting until the test opens it. */
class FakeSocket extends EventTarget {
  static made: FakeSocket[] = [];
  binaryType = "blob";
  sent: Uint8Array[] = [];
  closed = false;
  constructor(readonly url: string) {
    super();
    FakeSocket.made.push(this);
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.dispatchEvent(new Event("open"));
  }
  receive(text: string) {
    const m = new MessageEvent("message", { data: new TextEncoder().encode(text).buffer });
    this.dispatchEvent(m);
  }
  end(code: number, reason = "") {
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe("the desktop app's forwards", () => {
  it("opens on this computer and carries each connection through its own tunnel", async () => {
    FakeSocket.made = [];
    const { shell, calls, emit } = fakeShell();
    const fw = new DesktopForwards(
      shell,
      "https://turnpanel.example.org",
      (url) => new FakeSocket(url) as never,
    );
    const opened = await fw.open(SPACE, 3000);
    expect(opened).toMatchObject({ localPort: 3001, host: "127.0.0.1", elsewhere: false });
    expect(calls[0]).toEqual({
      command: "forward_open",
      args: { id: `${SPACE}:3000`, port: 3000, allowLan: false },
    });

    emit({ kind: "accept", id: `${SPACE}:3000`, conn: 7 });
    const ws = FakeSocket.made[0] as FakeSocket;
    expect(ws.url).toBe(`wss://turnpanel.example.org/api/v1/spaces/${SPACE}/ports/3000/connect`);
    expect(fw.get(SPACE, 3000)?.connections).toBe(1);

    // Bytes from the program wait until the tunnel is open, then go in order.
    emit({ kind: "data", conn: 7, data: toBase64(new TextEncoder().encode("GET / HTTP/1.1\r\n")) });
    expect(ws.sent).toEqual([]);
    ws.open();
    emit({ kind: "data", conn: 7, data: toBase64(new TextEncoder().encode("\r\n")) });
    expect(ws.sent.map(text)).toEqual(["GET / HTTP/1.1\r\n", "\r\n"]);

    ws.receive("HTTP/1.1 200 OK");
    await settle();
    const write = calls.find((c) => c.command === "forward_write");
    expect(write?.args?.conn).toBe(7);
    expect(text(fromBase64(write?.args?.data as string))).toBe("HTTP/1.1 200 OK");
    expect(fw.get(SPACE, 3000)).toMatchObject({ bytesIn: 15, bytesOut: 18 });

    emit({ kind: "end", conn: 7 });
    expect(ws.closed).toBe(true);
  });

  it("says why when the space can't be reached, and ends the connection on this computer", async () => {
    FakeSocket.made = [];
    const { shell, calls, emit } = fakeShell();
    const fw = new DesktopForwards(shell, "http://127.0.0.1:7337", (url) => new FakeSocket(url) as never);
    await fw.open(SPACE, 5432);
    emit({ kind: "accept", id: `${SPACE}:5432`, conn: 1 });
    const ws = FakeSocket.made[0] as FakeSocket;
    expect(ws.url.startsWith("ws://127.0.0.1:7337/")).toBe(true);
    ws.end(1006);
    await settle();
    expect(fw.get(SPACE, 5432)?.problem).toMatch(/Couldn't reach port 5432/);
    expect(fw.get(SPACE, 5432)?.connections).toBe(0);
    expect(calls.some((c) => c.command === "forward_end" && c.args?.conn === 1)).toBe(true);
  });

  it("stops listening and asks which forwards this run of the app opened", async () => {
    const { shell, calls } = fakeShell();
    const fw = new DesktopForwards(shell, "http://127.0.0.1:7337", (url) => new FakeSocket(url) as never);
    await fw.open(SPACE, 3000);
    await fw.close(SPACE, 3000);
    expect(fw.list()).toEqual([]);
    expect(calls.at(-1)).toEqual({ command: "forward_close", args: { id: `${SPACE}:3000` } });
    expect(await fw.openedThisRun([`${SPACE}:3000`, `${SPACE}:4000`])).toEqual(new Set([`${SPACE}:3000`]));
  });

  it("round-trips bytes through base64", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255, 10]);
    expect([...fromBase64(toBase64(bytes))]).toEqual([...bytes]);
  });
});

const address = (a: string, fields: Partial<LanAddress> = {}): LanAddress => ({
  address: a,
  ipv6: a.includes(":"),
  interface: "en0",
  vpn: false,
  active: false,
  ...fields,
});

describe("sharing on the local network", () => {
  it("opens shared on every interface or on one address, and moves without dropping connections", async () => {
    FakeSocket.made = [];
    const { shell, calls, emit } = fakeShell();
    const fw = new DesktopForwards(shell, "http://127.0.0.1:7337", (url) => new FakeSocket(url) as never);
    await fw.open(SPACE, 3000, { allowLan: true, bindAddress: "192.168.1.23" });
    expect(calls[0]?.args).toEqual({
      id: `${SPACE}:3000`,
      port: 3000,
      allowLan: true,
      bindAddress: "192.168.1.23",
    });
    // An address without sharing isn't sent: the forward stays on this computer.
    await fw.open(SPACE, 4000, { allowLan: false, bindAddress: "192.168.1.23" });
    expect(calls[1]?.args).toEqual({ id: `${SPACE}:4000`, port: 4000, allowLan: false });

    emit({ kind: "accept", id: `${SPACE}:3000`, conn: 3 });
    const moved = await fw.rebind(SPACE, 3000, { allowLan: true, bindAddress: null });
    expect(calls.at(-1)).toEqual({
      command: "forward_rebind",
      args: { id: `${SPACE}:3000`, allowLan: true },
    });
    expect(moved).toMatchObject({ host: "::", localPort: 3001, connections: 1 });
    expect((FakeSocket.made[0] as FakeSocket).closed).toBe(false);
    const back = await fw.rebind(SPACE, 3000, { allowLan: false, bindAddress: "192.168.1.23" });
    expect(calls.at(-1)?.args).toEqual({ id: `${SPACE}:3000`, allowLan: false });
    expect(back.host).toBe("127.0.0.1");
    await expect(fw.rebind(SPACE, 3000, { allowLan: true, bindAddress: "192.168.1.99" })).rejects.toMatch(
      /in use/,
    );
    expect(fw.get(SPACE, 3000)?.host).toBe("127.0.0.1");
  });

  it("reads where a listener is and which addresses reach it", () => {
    expect(lanOf("127.0.0.1")).toEqual({ allowLan: false, bindAddress: null });
    expect(lanOf("::")).toEqual({ allowLan: true, bindAddress: null });
    expect(lanOf("0.0.0.0")).toEqual({ allowLan: true, bindAddress: null });
    expect(lanOf("192.168.1.23")).toEqual({ allowLan: true, bindAddress: "192.168.1.23" });
    expect(sameLan("::", { allowLan: true, bindAddress: null })).toBe(true);
    expect(sameLan("127.0.0.1", { allowLan: false, bindAddress: "192.168.1.23" })).toBe(true);
    expect(sameLan("::", { allowLan: true, bindAddress: "192.168.1.23" })).toBe(false);

    const all = [
      address("192.168.1.23", { active: true }),
      address("fd00::23"),
      address("10.8.0.2", { vpn: true }),
    ];
    expect(reachableAt("127.0.0.1", all)).toEqual([]);
    expect(reachableAt("::", all).map((a) => a.address)).toEqual(["192.168.1.23", "fd00::23", "10.8.0.2"]);
    // IPv4 alone on a computer without IPv6.
    expect(reachableAt("0.0.0.0", all).map((a) => a.address)).toEqual(["192.168.1.23", "10.8.0.2"]);
    expect(reachableAt("fd00::23", all).map((a) => a.address)).toEqual(["fd00::23"]);
  });
});
