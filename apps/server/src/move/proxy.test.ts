import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { type MoveProxy, startMoveProxy } from "./proxy.js";

const proxies: MoveProxy[] = [];
afterEach(async () => {
  for (const p of proxies.splice(0)) await p.close();
});

const PACK = Buffer.alloc(7_113_291, 7);
const CONFIG = Buffer.from("fictional restic config");

/** The source as seen through its address: answers GET with Range, and HEAD without Content-Length, as the tunnel did. */
const source: typeof fetch = async (input, init) => {
  const url = String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  const range = new Headers(init?.headers).get("range");
  const file = url.endsWith("/config") ? CONFIG : url.endsWith("/data/46ac6abf") ? PACK : null;
  if (!file) return new Response(null, { status: 404 });
  if (method === "HEAD") return new Response(null, { status: 200 });
  const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
  if (m && !url.endsWith("/config")) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    // Streamed, so without Content-Length, as the tunnel sends a 206.
    const part = file.subarray(start, end + 1);
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(part));
          c.close();
        },
      }),
      { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${file.length}` } },
    );
  }
  return new Response(file, { status: 200 });
};

async function proxy(): Promise<MoveProxy> {
  const { privateKey } = generateKeyPairSync("ed25519");
  const p = await startMoveProxy({
    source: "https://harbour.example.org",
    moveId: "mov_fictional",
    authKey: randomBytes(32),
    targetPrivateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    fetch: source,
  });
  proxies.push(p);
  return p;
}

describe("the target's move proxy", () => {
  it("answers HEAD with the file's size even when the way to the source drops Content-Length", async () => {
    const p = await proxy();
    const pack = await fetch(`${p.url}data/46ac6abf`, { method: "HEAD" });
    expect(pack.status).toBe(200);
    expect(pack.headers.get("content-length")).toBe(String(PACK.length));
    const config = await fetch(`${p.url}config`, { method: "HEAD" });
    expect(config.headers.get("content-length")).toBe(String(CONFIG.length));
    expect((await fetch(`${p.url}data/missing`, { method: "HEAD" })).status).toBe(404);
  });

  it("passes ranged reads through, with the Content-Length restic checks", async () => {
    const p = await proxy();
    const part = await fetch(`${p.url}data/46ac6abf`, { headers: { Range: "bytes=0-99" } });
    expect(part.status).toBe(206);
    // restic checks it against the length it asked for.
    expect(part.headers.get("content-length")).toBe("100");
    expect((await part.arrayBuffer()).byteLength).toBe(100);
  });
});
