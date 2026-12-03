import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// The undici whose WebSocket pi installs as globalThis.WebSocket, which pi-ai's Codex transport
// opens (pnpm-workspace.yaml overrides pi's 8.10.2 pin).
function piUndiciPath(): string {
  const pi = new URL("../../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
  return createRequire(realpathSync(pi)).resolve("undici");
}

// A server accepts the WebSocket upgrade, then floods PINGs and never reads the PONGs.
// Prints how many PINGs the client answered out of how many were sent.
const CHILD = `
const crypto = require("node:crypto");
const dc = require("node:diagnostics_channel");
const net = require("node:net");
const { WebSocket } = require(process.argv[1]);
const PINGS = 400000;
const ping = Buffer.concat([Buffer.from([0x89, 125]), Buffer.alloc(125)]);
const server = net.createServer((s) => s.once("data", (head) => {
  const key = /Sec-WebSocket-Key: (\\S+)/i.exec(head.toString())[1];
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  s.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  s.pause();
  s.write(Buffer.concat(Array(PINGS).fill(ping)));
}));
let answered = 0;
dc.subscribe("undici:websocket:ping", ({ websocket }) => { if (websocket === ws) answered++; });
let ws;
server.listen(0, "127.0.0.1", () => {
  ws = new WebSocket("ws://127.0.0.1:" + server.address().port + "/");
  ws.onerror = (e) => console.log("error: " + e.message);
  setTimeout(() => {
    console.log(JSON.stringify({ answered, sent: PINGS, rss: process.memoryUsage().rss }));
    process.exit(0);
  }, 3000);
});
`;

// GHSA-9fm3-97px-rjf6: undici < 8.12.2 wrote a PONG for every PING without waiting for the socket to
// drain, so a server that sends PINGs but never reads queued PONGs in client memory without bound.
// The fix stops parsing until the socket drains, so the client stops answering once its buffers fill.
describe("pi's undici WebSocket under a PING flood the server never reads", () => {
  it("stops answering PINGs until the socket drains", () => {
    const run = spawnSync(process.execPath, ["-e", CHILD, piUndiciPath()], {
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const { answered, sent } = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}");
    // Some PONGs fit in the kernel's socket buffers; a vulnerable client answers every PING.
    expect(answered).toBeGreaterThan(0);
    expect(answered).toBeLessThan(sent / 2);
  }, 30_000);
});
