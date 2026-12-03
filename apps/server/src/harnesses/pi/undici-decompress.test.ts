import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// The undici pi loads (pnpm-workspace.yaml overrides pi's 8.10.2 pin).
function piUndiciPath(): string {
  const pi = new URL("../../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
  return createRequire(realpathSync(pi)).resolve("undici");
}

// A server sends 64 KiB of gzip to an Agent composed with decompress() in front of a 1 KiB dump(),
// so dump's handler throws from inside the decompressor's 'readable' event.
// Runs in a child process: on the vulnerable undici the throw is an uncaught exception.
const CHILD = `
const http = require("node:http");
const zlib = require("node:zlib");
const { Agent, interceptors } = require(process.argv[1]);
const body = zlib.gzipSync(Buffer.alloc(64 * 1024, 97));
const server = http.createServer((_req, res) => {
  res.writeHead(200, { "content-encoding": "gzip", "content-length": body.length });
  res.end(body);
});
server.listen(0, "127.0.0.1", async () => {
  const agent = new Agent().compose(interceptors.decompress(), interceptors.dump({ maxSize: 1024 }));
  try {
    const res = await agent.request({ origin: "http://127.0.0.1:" + server.address().port, path: "/", method: "GET" });
    await res.body.dump();
    console.log("resolved");
  } catch (e) {
    console.log("rejected: " + e.message);
  }
  setTimeout(() => { server.close(); agent.close(); console.log("survived"); }, 300);
});
`;

// GHSA-55wc-3pg8-jfw6: undici < 8.12.2 called the downstream onResponseData from the decompressor's
// 'readable' listener without catching, so a throwing handler such as a bounded dump crashed the
// process. Neither pi, openai nor TurnPanel composes these interceptors; this keeps the locked
// undici safe if one ever does.
describe("pi's undici decompress interceptor with a throwing downstream handler", () => {
  it("contains the handler's error instead of crashing the process", () => {
    const run = spawnSync(process.execPath, ["--no-warnings", "-e", CHILD, piUndiciPath()], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^(resolved|rejected: )/);
    expect(run.stdout).toContain("survived");
  });
});
