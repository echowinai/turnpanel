import net from "node:net";
import { ApiError } from "@turnpanel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GuestAgentConnection } from "./guest-client.js";
import { encodeControl, encodeData, FrameDecoder } from "./guest-protocol.js";
import type { GuestProcess } from "./types.js";

/** A fake agent over loopback TCP: the client only needs a duplex socket. */
async function pair(client: GuestAgentConnection, token: string) {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  const accepted = new Promise<net.Socket>((r) => server.once("connection", r));
  const agent = net.connect(port, "127.0.0.1");
  const hostSide = await accepted;
  const auth = client.accept(hostSide, token);
  return { agent, auth, server, hostSide };
}

const text = (v: Uint8Array | undefined) => Buffer.from(v ?? []).toString();
const servers: net.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function reader(socket: net.Socket) {
  const decoder = new FrameDecoder();
  const frames: ReturnType<FrameDecoder["push"]> = [];
  socket.on("data", (c) => frames.push(...decoder.push(c)));
  return frames;
}

describe("GuestAgentConnection", () => {
  it("accepts the right token and answers res id 0", async () => {
    const client = new GuestAgentConnection();
    const { agent, auth, server } = await pair(client, "tok");
    servers.push(server);
    const frames = reader(agent);
    agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await auth;
    expect(client.connected).toBe(true);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toEqual({ kind: "control", message: { t: "res", id: 0, result: {} } });
    agent.destroy();
  });

  it("refuses a wrong token and an unsupported protocol", async () => {
    for (const [token, protocol] of [
      ["nope", 1],
      ["tok", 2],
    ] as const) {
      const client = new GuestAgentConnection();
      const { agent, auth, server } = await pair(client, "tok");
      servers.push(server);
      agent.on("error", () => undefined);
      agent.write(encodeControl({ t: "auth", token, protocol }));
      await expect(auth).rejects.toBeInstanceOf(ApiError);
      expect(client.connected).toBe(false);
    }
  });

  it("serves one connection at a time", async () => {
    const client = new GuestAgentConnection();
    const first = await pair(client, "tok");
    servers.push(first.server);
    first.agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await first.auth;
    const second = await pair(client, "tok");
    servers.push(second.server);
    second.agent.on("error", () => undefined);
    await expect(second.auth).rejects.toMatchObject({ code: "conflict" });
    expect(client.connected).toBe(true);
    first.agent.destroy();
  });

  it("acks a chunk only when the consumer asks for the next one", async () => {
    const client = new GuestAgentConnection();
    const { agent, auth, server } = await pair(client, "tok");
    servers.push(server);
    const frames = reader(agent);
    agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await auth;

    const started = client.startProcess({ user: "m-ada01", argv: ["x"] });
    await expect.poll(() => frames.length).toBe(2); // res 0, then the request
    agent.write(
      Buffer.concat([
        encodeControl({
          t: "res",
          id: 1,
          result: { procId: "p1", stream: 5, stderrStream: 6, pid: 42, lastSeq: 0 },
        }),
        encodeData(5, 1, Buffer.from("a")),
        encodeData(5, 2, Buffer.from("b")),
        encodeData(6, 1, Buffer.from("e")),
        encodeControl({ t: "evt", event: "proc.exit", data: { procId: "p1", code: 0, signal: null } }),
      ]),
    );
    const proc: GuestProcess = await started;
    const it = proc.output[Symbol.asyncIterator]();
    expect(text((await it.next()).value)).toBe("a");
    await new Promise((r) => setTimeout(r, 30));
    expect(frames.filter((f) => f.kind === "control" && f.message.t === "ack")).toHaveLength(0);

    expect(text((await it.next()).value)).toBe("b"); // acks seq 1
    await expect
      .poll(() => frames.filter((f) => f.kind === "control" && f.message.t === "ack").length)
      .toBe(1);
    expect(proc.output.lastAckedSeq).toBe(1);
    expect((await it.next()).done).toBe(true); // acks seq 2, then ends after the exit event
    expect(proc.output.lastAckedSeq).toBe(2);
    expect(await proc.exited).toEqual({ code: 0, signal: null });

    // stderr is its own stream with its own seqs.
    const errors = proc.errors?.[Symbol.asyncIterator]();
    expect(text((await errors?.next())?.value)).toBe("e");
    agent.destroy();
  });

  it("sends root's file operations as fs.exists, fs.move and fs.remove, with no user", async () => {
    const client = new GuestAgentConnection();
    const { agent, auth, server } = await pair(client, "tok");
    servers.push(server);
    const frames = reader(agent);
    agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await auth;
    const requests = () =>
      frames.flatMap((f) => (f.kind === "control" && f.message.t === "req" ? [f.message] : []));
    const answer = async (result: unknown, error?: { code: string; message: string }) => {
      const req = requests().at(-1);
      const id = req?.id ?? -1;
      agent.write(encodeControl(error ? { t: "res", id, error } : { t: "res", id, result }));
      return req;
    };

    const exists = client.rootFs.exists("/home/m-ben/private.txt");
    await expect.poll(() => requests().length).toBe(1);
    expect(await answer({ exists: true })).toMatchObject({
      method: "fs.exists",
      params: { path: "/home/m-ben/private.txt" },
    });
    await expect(exists).resolves.toBe(true);

    const moved = client.rootFs.move("/data/.turnpanel-restore-r1/a.txt", "/data/a.txt");
    await expect.poll(() => requests().length).toBe(2);
    expect(await answer({})).toMatchObject({
      method: "fs.move",
      params: { from: "/data/.turnpanel-restore-r1/a.txt", to: "/data/a.txt" },
    });
    await expect(moved).resolves.toBeUndefined();

    const refused = client.rootFs.remove("/data");
    await expect.poll(() => requests().length).toBe(3);
    expect(
      await answer(undefined, { code: "forbidden", message: "/data itself can't be moved or removed." }),
    ).toMatchObject({ method: "fs.remove", params: { path: "/data" } });
    await expect(refused).rejects.toMatchObject({ code: "forbidden" });
    agent.destroy();
  });

  describe("a process across a dropped connection", () => {
    const reqs = (frames: ReturnType<typeof reader>) =>
      frames.flatMap((f) => (f.kind === "control" && f.message.t === "req" ? [f.message] : []));

    /** Connects, starts process p1 (stdout 5, stderr 6) and sends stdout chunks 1 and 2. */
    async function started(options: ConstructorParameters<typeof GuestAgentConnection>[0] = {}) {
      const client = new GuestAgentConnection(options);
      const first = await pair(client, "tok");
      servers.push(first.server);
      const frames = reader(first.agent);
      first.agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
      await first.auth;
      const starting = client.startProcess({ user: "m-ada01", argv: ["x"] });
      await expect.poll(() => reqs(frames).length).toBe(1);
      first.agent.write(
        Buffer.concat([
          encodeControl({ t: "res", id: 1, result: { procId: "p1", stream: 5, stderrStream: 6, pid: 42 } }),
          encodeData(5, 1, Buffer.from("a")),
          encodeData(5, 2, Buffer.from("b")),
        ]),
      );
      const proc = await starting;
      return { client, first, proc };
    }

    async function reconnect(client: GuestAgentConnection) {
      const second = await pair(client, "tok");
      servers.push(second.server);
      const frames = reader(second.agent);
      second.agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
      await second.auth;
      await expect.poll(() => reqs(frames).find((r) => r.method === "proc.attach")).toBeDefined();
      const attach = reqs(frames).find((r) => r.method === "proc.attach");
      return { second, attach };
    }

    it("keeps the output open and reattaches it after the last chunk received", async () => {
      const { client, first, proc } = await started();
      const it = proc.output[Symbol.asyncIterator]();
      expect(text((await it.next()).value)).toBe("a");
      // Chunk 2 has arrived but isn't taken yet when the connection drops.
      await new Promise((r) => setTimeout(r, 20));
      first.agent.destroy();
      await expect.poll(() => client.connected).toBe(false);
      const next = it.next();

      const { second, attach } = await reconnect(client);
      expect(attach?.params).toEqual({ procId: "p1", afterSeq: 2, afterStderrSeq: 0 });
      second.agent.write(
        Buffer.concat([
          encodeControl({
            t: "res",
            id: attach?.id ?? -1,
            result: { procId: "p1", stream: 5, stderrStream: 6 },
          }),
          encodeData(5, 3, Buffer.from("c")),
          encodeControl({ t: "evt", event: "proc.exit", data: { procId: "p1", code: 0, signal: null } }),
        ]),
      );
      expect(text((await next).value)).toBe("b");
      expect(text((await it.next()).value)).toBe("c");
      expect((await it.next()).done).toBe(true);
      expect(await proc.exited).toEqual({ code: 0, signal: null });
      second.agent.destroy();
    });

    it("fails the output with space_offline when the agent no longer knows the process", async () => {
      const { client, first, proc } = await started();
      first.agent.destroy();
      await expect.poll(() => client.connected).toBe(false);
      const { second, attach } = await reconnect(client);
      second.agent.write(
        encodeControl({
          t: "res",
          id: attach?.id ?? -1,
          error: { code: "not_found", message: "no process" },
        }),
      );
      const chunks: string[] = [];
      await expect(
        (async () => {
          for await (const c of proc.output) chunks.push(text(c));
        })(),
      ).rejects.toMatchObject({ code: "space_offline" });
      expect(chunks).toEqual(["a", "b"]);
      expect(await proc.exited).toBeNull();
      second.agent.destroy();
    });

    it("fails the output with space_offline when the agent doesn't come back in time", async () => {
      const { client, first, proc } = await started({ reattachWaitMs: 50 });
      first.agent.destroy();
      await expect.poll(() => client.connected).toBe(false);
      await expect(
        (async () => {
          for await (const _ of proc.output);
        })(),
      ).rejects.toMatchObject({ code: "space_offline" });
      expect(await proc.exited).toBeNull();
    });
  });

  it("fails requests with space_offline when the connection is gone", async () => {
    const client = new GuestAgentConnection();
    await expect(client.hello()).rejects.toMatchObject({ code: "space_offline" });
    const { agent, auth, server } = await pair(client, "tok");
    servers.push(server);
    agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await auth;
    const pending = client.hello();
    agent.destroy();
    await expect(pending).rejects.toMatchObject({ code: "space_offline" });
    expect(client.connected).toBe(false);
  });

  it("drops a connection that goes quiet, so a dead channel doesn't pass for a live one", async () => {
    const client = new GuestAgentConnection({ idleTimeoutMs: 100 });
    const { agent, auth, server } = await pair(client, "tok");
    servers.push(server);
    // A paused socket never sees the end, so the fake agent reads (and drops) what it is sent.
    agent.resume();
    const closed = new Promise<void>((r) => agent.once("close", () => r()));
    agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await auth;
    // Frames keep it alive.
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 50));
      agent.write(encodeControl({ t: "evt", event: "system.metrics", data: {} }));
    }
    expect(client.connected).toBe(true);
    await closed;
    await expect.poll(() => client.connected).toBe(false);
  });

  it("holds a request made while the agent is reconnecting, and sends it once it is back", async () => {
    const client = new GuestAgentConnection();
    const first = await pair(client, "tok");
    servers.push(first.server);
    first.agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await first.auth;
    first.agent.destroy();
    await expect.poll(() => client.connected).toBe(false);

    const answer = client.hello();
    const second = await pair(client, "tok");
    servers.push(second.server);
    const frames = reader(second.agent);
    second.agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await second.auth;
    await expect.poll(() => frames.find((f) => f.kind === "control" && f.message.t === "req")).toBeDefined();
    const req = frames.find((f) => f.kind === "control" && f.message.t === "req");
    const id = req?.kind === "control" && req.message.t === "req" ? req.message.id : -1;
    second.agent.write(encodeControl({ t: "res", id, result: { agentVersion: "1", protocol: 1 } }));
    await expect(answer).resolves.toMatchObject({ agentVersion: "1" });
    second.agent.destroy();
  });

  it("fails a held request with space_offline when the agent doesn't come back in time", async () => {
    const client = new GuestAgentConnection({ reconnectWaitMs: 50 });
    const { agent, auth, server } = await pair(client, "tok");
    servers.push(server);
    agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await auth;
    agent.destroy();
    await expect.poll(() => client.connected).toBe(false);
    await expect(client.hello()).rejects.toMatchObject({ code: "space_offline" });
  });

  it("times out a request the agent never answers", async () => {
    const client = new GuestAgentConnection({ requestTimeoutMs: 50 });
    const { agent, auth, server } = await pair(client, "tok");
    servers.push(server);
    agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await auth;
    await expect(client.status()).rejects.toMatchObject({ code: "unavailable" });
    agent.destroy();
  });
});

describe("folder transfer deadlines", () => {
  async function setup() {
    const client = new GuestAgentConnection({ idleTimeoutMs: 0 });
    const { agent, auth, server, hostSide } = await pair(client, "tok");
    servers.push(server);
    agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
    await auth;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const reply = (id: number, result: unknown) =>
      hostSide.emit("data", encodeControl({ t: "res", id, result }));
    const progress = (id: number, count: number) =>
      hostSide.emit("data", encodeControl({ t: "evt", event: "fs.progress", data: { id, count } }));
    return { client, agent, reply, progress };
  }
  afterEach(() => vi.useRealTimers());
  async function* archive() {
    yield Buffer.from("story");
  }
  const counts = { files: 1, dirs: 0, links: 0 };

  it.each([true, false])("allows slow unpack on a guest with progress support %s", async (modern) => {
    const { client, reply, progress, agent } = await setup();
    try {
      const result = client.pack.write("/work", archive());
      reply(1, { unpackId: "up" });
      await vi.advanceTimersByTimeAsync(90000);
      if (modern) {
        progress(2, 42);
        await vi.advanceTimersByTimeAsync(90000);
      }
      reply(2, counts);
      await expect(result).resolves.toEqual(counts);
    } finally {
      agent.destroy();
    }
  });

  it.each(["stall", "stale", "limit", "cancel"])(
    "bounds an unpack on %s and ignores late replies",
    async (reason) => {
      const { client, reply, progress, agent } = await setup();
      const controller = new AbortController();
      try {
        const result = client.pack.write("/work", archive(), controller.signal);
        const failed = expect(result).rejects.toThrow(reason === "cancel" ? "stop" : "fs.unpack");
        reply(1, { unpackId: "up" });
        await vi.advanceTimersByTimeAsync(0);
        if (reason === "cancel") controller.abort(new Error("stop"));
        if (reason === "limit") {
          for (let i = 1; i <= 9; i++) {
            await vi.advanceTimersByTimeAsync(60000);
            progress(2, i);
          }
        } else if (reason === "stale") {
          progress(2, 3);
          await vi.advanceTimersByTimeAsync(90000);
          progress(1, 55);
          progress(2, 3);
          progress(2, 1);
          await vi.advanceTimersByTimeAsync(30001);
        } else if (reason === "stall") await vi.advanceTimersByTimeAsync(120001);
        await vi.advanceTimersByTimeAsync(0);
        reply(2, counts);
        reply(3, {});
        await failed;
        const again = client.pack.write("/work", archive());
        reply(4, { unpackId: "new" });
        await vi.advanceTimersByTimeAsync(0);
        reply(5, counts);
        await expect(again).resolves.toEqual(counts);
      } finally {
        agent.destroy();
      }
    },
  );

  it("owns the remainder when a producer reuses a multi-chunk array", async () => {
    const { client, agent, reply } = await setup();
    try {
      vi.useRealTimers();
      const frames = reader(agent);
      const n = 512 * 1024;
      async function* reused() {
        const b = new Uint8Array(n + 3).fill(65);
        yield b;
        b.fill(66);
        yield b.subarray(0, 2);
      }
      const result = client.pack.write("/work", reused());
      reply(1, { unpackId: "up" });
      await expect.poll(() => frames.length).toBeGreaterThanOrEqual(2);
      reply(2, {});
      const tail = () =>
        frames.find((f) => f.kind === "control" && f.message.t === "req" && f.message.id === 3);
      await expect.poll(tail).toBeDefined();
      expect(tail()).toMatchObject({
        message: { params: { bytes: Buffer.from("AAABB").toString("base64"), eof: true } },
      });
      reply(3, counts);
      await result;
    } finally {
      agent.destroy();
    }
  });
});
