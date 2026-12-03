import { realpathSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The undici pi loads (pnpm-workspace.yaml overrides pi's 8.10.2 pin).
type Undici = {
  Agent: new (options?: { eventSource?: { maxEventSize?: number } }) => { close(): Promise<void> };
  EventSource: new (
    url: string,
    init?: { dispatcher?: unknown },
  ) => EventTarget & { readyState: number; close(): void };
};
function piUndici(): Undici {
  const pi = new URL("../../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
  return createRequire(realpathSync(pi))("undici");
}

const CLOSED = 2;

// GHSA-4qv8-2p9j-2685: undici < 8.12.2 kept every chunk of an unfinished line, and every data line of an
// unfinished event, until the line or event ended, so a hostile event stream could grow the parser's memory
// without bound. Neither pi nor openai constructs an EventSource; these tests keep the parser bounded anyway.
describe("pi's undici EventSource against a stream that never ends its line or event", () => {
  let server: Server;
  let base: string;

  // Writes `chunk` up to `times` times, waiting for drain, until the client goes away. The vulnerable undici
  // buffers it all, then treats the end of the body as a dropped connection and reconnects (an error event
  // with readyState CONNECTING); the fixed one fails the connection (readyState CLOSED) for good.
  async function flood(res: ServerResponse, chunk: string, times: number) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (let i = 0; i < times && !res.destroyed; i++) {
      if (!res.write(chunk)) await new Promise((r) => res.once("drain", r).once("close", r));
    }
    res.end();
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/line") void flood(res, "x".repeat(4096), 256);
      else if (req.url === "/lines") void flood(res, "data:\n".repeat(1024), 256);
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  async function failsWith(path: string, maxEventSize?: number) {
    const { Agent, EventSource } = piUndici();
    const agent = new Agent(maxEventSize === undefined ? {} : { eventSource: { maxEventSize } });
    const source = new EventSource(`${base}${path}`, { dispatcher: agent });
    let messages = 0;
    source.addEventListener("message", () => messages++);
    try {
      const failed = await new Promise<boolean>((resolve) => {
        source.addEventListener("error", () => resolve(true));
        setTimeout(() => resolve(false), 10_000);
      });
      return { failed, closed: source.readyState === CLOSED, messages };
    } finally {
      source.close();
      await agent.close();
    }
  }

  it("fails the connection once an unfinished line passes maxEventSize", async () => {
    // 1 MiB of a line with no line ending, against a 1 KiB limit.
    const result = await failsWith("/line", 1024);
    expect(result).toEqual({ failed: true, closed: true, messages: 0 });
  });

  it("fails the connection once an unfinished event has too many data lines, even at the default size", async () => {
    // 262,144 empty data lines (1.5 MiB) with no blank line to end the event; the default limit is ~512 MiB.
    const result = await failsWith("/lines");
    expect(result).toEqual({ failed: true, closed: true, messages: 0 });
  });
});
