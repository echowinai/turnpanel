import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// The undici whose fetch pi installs as globalThis.fetch (pnpm-workspace.yaml overrides pi's 8.10.2 pin).
function piUndiciPath(): string {
  const pi = new URL("../../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
  return createRequire(realpathSync(pi)).resolve("undici");
}

// A server answers with six content codings and a Content-Length, then closes before the body.
// Runs in a child process: on the vulnerable undici the crash is an unhandled 'error' event.
const CHILD = `
const net = require("node:net");
const { fetch } = require(process.argv[1]);
const server = net.createServer((s) => s.once("data", () =>
  s.end("HTTP/1.1 200 OK\\r\\nContent-Encoding: gzip, gzip, gzip, gzip, gzip, gzip\\r\\nContent-Length: 100\\r\\n\\r\\n")));
server.listen(0, "127.0.0.1", async () => {
  try {
    await fetch("http://127.0.0.1:" + server.address().port + "/");
    console.log("resolved");
  } catch (e) {
    console.log("rejected: " + (e.cause?.message ?? e.message));
  }
  setTimeout(() => { server.close(); console.log("survived"); }, 300);
});
`;

// GHSA-xjj6-f33q-929c: undici < 8.12.2 built the response body stream before rejecting more than five
// content codings and never aborted it, so the early close crashed the process even when fetch's
// rejection was caught.
describe("pi's undici fetch with excessive content-encodings", () => {
  it("rejects the response without crashing the process", () => {
    const run = spawnSync(process.execPath, ["-e", CHILD, piUndiciPath()], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/rejected: too many content-encodings/);
    expect(run.stdout).toContain("survived");
  });
});
