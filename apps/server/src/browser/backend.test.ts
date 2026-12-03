import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { GuestAgentConnection } from "../runtime/guest-client.js";
import { encodeControl, encodeData, FrameDecoder } from "../runtime/guest-protocol.js";
import { GuestBrowserBackend, type RawFrame } from "./backend.js";
import { CdpClient, frameCdp, NulFramer } from "./cdp.js";

const CDP_STREAM = 0x80000001;
const VIDEO_STREAM = 0x80000002;

/** An agent over loopback that plays Chromium's DevTools pipe: it answers NUL-terminated requests. */
async function fakeGuest() {
  const client = new GuestAgentConnection();
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const accepted = new Promise<net.Socket>((r) => server.once("connection", r));
  const agent = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
  const auth = client.accept(await accepted, "tok");
  agent.write(encodeControl({ t: "auth", token: "tok", protocol: 1 }));
  await auth;

  const decoder = new FrameDecoder();
  const framer = new NulFramer();
  const log: { method: string; params?: unknown }[] = [];
  let seq = 0;
  const sendCdp = (obj: unknown, split = 1 << 20) => {
    const bytes = frameCdp(JSON.stringify(obj));
    for (let at = 0; at < bytes.length; at += split)
      agent.write(encodeData(CDP_STREAM, ++seq, bytes.subarray(at, at + split)));
  };
  agent.on("data", (chunk) => {
    for (const f of decoder.push(chunk)) {
      if (f.kind === "data" && f.stream === CDP_STREAM) {
        for (const m of framer.push(f.bytes)) {
          const req = JSON.parse(m) as { id: number; method: string };
          if (req.method === "Browser.getVersion")
            sendCdp({ id: req.id, result: { product: "Chrome/155.0.0.0" } });
          else if (req.method === "Test.big")
            sendCdp({ id: req.id, result: { text: "x".repeat(150_000) } }, 40_000);
          else if (req.method === "Test.event") {
            sendCdp({
              method: "Page.frameNavigated",
              params: { url: "https://example.org/" },
              sessionId: "s1",
            });
            sendCdp({ id: req.id, result: {} });
          } else if (req.method === "Test.error")
            sendCdp({ id: req.id, error: { code: -32000, message: "no such thing" } });
        }
      } else if (f.kind === "control" && f.message.t === "req") {
        const { id, method, params } = f.message;
        log.push({ method, params });
        let result: unknown = {};
        if (method === "browser.start") result = { cdpStream: CDP_STREAM, width: 1280, height: 1024 };
        if (method === "browser.video") result = { videoStream: VIDEO_STREAM };
        agent.write(encodeControl({ t: "res", id, result }));
      }
    }
  });
  const sendVideo = (flags: number, time: number, au: Uint8Array) => {
    const head = Buffer.alloc(9);
    head[0] = flags;
    head.writeBigUInt64BE(BigInt(time), 1);
    agent.write(encodeData(VIDEO_STREAM, ++seq, Buffer.concat([head, au])));
  };
  return {
    client,
    agent,
    server,
    log,
    sendVideo,
    sendEvent: (event: string, data: unknown) => agent.write(encodeControl({ t: "evt", event, data })),
  };
}

const servers: net.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

describe("DevTools over the guest agent's stream", () => {
  it("round trips requests, replies and events, with messages split across data frames", async () => {
    const g = await fakeGuest();
    servers.push(g.server);
    const backend = new GuestBrowserBackend(() => g.client, { proxy: () => "192.168.127.254:3128" });
    const { transport, width, height } = await backend.start();
    expect([width, height]).toEqual([1280, 1024]);
    expect(g.log[0]).toEqual({ method: "browser.start", params: { proxy: "192.168.127.254:3128" } });

    const cdp = new CdpClient(transport);
    await expect(cdp.send("Browser.getVersion")).resolves.toEqual({ product: "Chrome/155.0.0.0" });
    const big = await cdp.send<{ text: string }>("Test.big");
    expect(big.text).toHaveLength(150_000);

    const seen: string[] = [];
    cdp.on("Page.frameNavigated", (p, sid) => seen.push(`${sid}:${String(p.url)}`));
    await cdp.send("Test.event");
    expect(seen).toEqual(["s1:https://example.org/"]);

    await expect(cdp.send("Test.error")).rejects.toMatchObject({
      code: -32000,
      message: expect.stringContaining("no such thing"),
    });
    g.agent.destroy();
  });

  it("ends the client and fails what is waiting when the connection drops", async () => {
    const g = await fakeGuest();
    servers.push(g.server);
    const backend = new GuestBrowserBackend(() => g.client);
    const { transport } = await backend.start();
    const cdp = new CdpClient(transport, 5000);
    const closed = new Promise<void>((r) => cdp.onClose(r));
    const pending = cdp.send("Test.never");
    g.agent.destroy();
    await closed;
    await expect(pending).rejects.toMatchObject({ code: "unavailable" });
    await expect(cdp.send("Browser.getVersion")).rejects.toMatchObject({ code: "unavailable" });
  });

  it("tells the service when the browser exits on its own", async () => {
    const g = await fakeGuest();
    servers.push(g.server);
    const backend = new GuestBrowserBackend(() => g.client);
    await backend.start();
    let exited = 0;
    backend.onExit(() => exited++);
    g.sendEvent("browser.exited", { cdpStream: CDP_STREAM - 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(exited).toBe(0);
    g.sendEvent("browser.exited", { cdpStream: CDP_STREAM });
    await expect.poll(() => exited).toBe(1);
    g.agent.destroy();
  });
  it("fails pending DevTools requests immediately when this browser exits", async () => {
    const g = await fakeGuest();
    servers.push(g.server);
    const backend = new GuestBrowserBackend(() => g.client);
    const cdp = new CdpClient((await backend.start()).transport);
    const pending = expect(cdp.send("Test.never")).rejects.toMatchObject({ code: "unavailable" });
    g.sendEvent("browser.exited", { cdpStream: CDP_STREAM });
    await pending;
    expect(cdp.closed).toBe(true);
    g.agent.destroy();
  });
});

describe("the video stream from the guest agent", () => {
  it("turns each chunk into a frame with its keyframe flag, capture time and size", async () => {
    const g = await fakeGuest();
    servers.push(g.server);
    const backend = new GuestBrowserBackend(() => g.client);
    await backend.start();
    const frames: RawFrame[] = [];
    backend.video.onFrame((f) => frames.push(f));

    await backend.video.request({
      on: true,
      bitrate: 1800,
      fps: 30,
      keyframe: true,
      width: 390,
      height: 844,
    });
    expect(g.log.at(-1)).toEqual({
      method: "browser.video",
      params: { on: true, bitrate: 1800, fps: 30, keyframe: true, width: 390, height: 844 },
    });
    g.sendEvent("browser.video", { stream: VIDEO_STREAM, width: 390, height: 844, fps: 30, bitrate: 1800 });
    await new Promise((r) => setTimeout(r, 20));
    g.sendVideo(1, 1_700_000_000_123, Uint8Array.from([0, 0, 0, 1, 9, 0xf0]));
    g.sendVideo(0, 1_700_000_000_156, Uint8Array.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 0, 1, 0x41]));
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[0]).toMatchObject({
      codec: "h264",
      keyframe: true,
      captureTime: 1_700_000_000_123,
      width: 390,
      height: 844,
    });
    expect(frames[1]?.keyframe).toBe(false);
    expect(Array.from(frames[0]?.payload ?? [])).toEqual([0, 0, 0, 1, 9, 0xf0]);

    await backend.video.request({ on: false });
    expect(g.log.at(-1)).toEqual({ method: "browser.video", params: { on: false } });
    g.sendVideo(1, 1, Uint8Array.from([0, 0, 0, 1, 9, 0xf0]));
    await new Promise((r) => setTimeout(r, 30));
    expect(frames).toHaveLength(2);
    g.agent.destroy();
  });
});

describe("NulFramer", () => {
  it("cuts messages however the bytes arrive, including multibyte characters split in the middle", () => {
    const f = new NulFramer();
    const bytes = frameCdp(JSON.stringify({ text: "café \u{1F331}" }));
    const out: string[] = [];
    for (let i = 0; i < bytes.length; i++) out.push(...f.push(bytes.subarray(i, i + 1)));
    expect(out).toEqual([JSON.stringify({ text: "café \u{1F331}" })]);
    expect(f.push(Buffer.concat([frameCdp("a"), frameCdp("b")]))).toEqual(["a", "b"]);
  });

  it("refuses a message that grows past the limit", () => {
    const f = new NulFramer(10);
    expect(() => f.push(Buffer.alloc(11, 65))).toThrow(/too large/);
  });
});
