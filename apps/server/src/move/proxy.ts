import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { authHeader, signEd25519 } from "./code.js";

/**
 * The target's loopback proxy for the `direct` transport (migration.md section 4.1): restic's `rest` backend sends
 * no headers of its own, so restic reaches `http://127.0.0.1:<port>/` and this forwards each read to the source's
 * `/api/v1/move/restic/...` with the move's signatures (section 3.2). Only GET and HEAD go through.
 */

export interface MoveProxy {
  url: string;
  close(): Promise<void>;
}

export interface MoveProxyOptions {
  /** The source's base URL, e.g. `https://harbour.example.org`. */
  source: string;
  moveId: string;
  authKey: Buffer;
  /** The target's move key (PKCS#8 base64), which signs the auth header (section 3.2's binding). */
  targetPrivateKey: string;
  fetch?: typeof fetch;
}

export async function startMoveProxy(o: MoveProxyOptions): Promise<MoveProxy> {
  const doFetch = o.fetch ?? fetch;
  const base = o.source.replace(/\/+$/, "");
  const signed = (method: string, path: string): Record<string, string> => {
    const auth = authHeader(o.authKey, o.moveId, { method, path, body: "" });
    return { Authorization: auth, "X-TurnPanel-Move-Target": signEd25519(o.targetPrivateKey, auth) };
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    const path = `/api/v1/move/restic${req.url ?? "/"}`;
    // restic learns a file's size from HEAD's Content-Length, which the way through the source's address can drop on
    // an answer without a body (found 2026-11-13: through the tunnel every HEAD came without it, and restic retried
    // until the move stalled). So a HEAD is asked as a GET of the first byte, and the size read from Content-Range
    // (or, for a small file the source doesn't range, the body itself).
    if (method === "HEAD") {
      const headers = { ...signed("GET", path), Range: "bytes=0-0" };
      doFetch(`${base}${path}`, { method: "GET", headers })
        .then(async (up) => {
          if (up.status !== 200 && up.status !== 206) {
            await up.body?.cancel();
            res.writeHead(up.status).end();
            return;
          }
          const total = /\/(\d+)$/.exec(up.headers.get("content-range") ?? "")?.[1];
          const size = up.status === 206 && total ? total : String((await up.arrayBuffer()).byteLength);
          if (up.status === 206) await up.body?.cancel();
          res.writeHead(200, {
            "content-length": size,
            "content-type": up.headers.get("content-type") ?? "application/octet-stream",
          });
          res.end();
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
      return;
    }
    const headers = signed(method, path);
    if (req.headers.range) headers.Range = String(req.headers.range);
    if (req.headers.accept) headers.Accept = String(req.headers.accept);
    doFetch(`${base}${path}`, { method, headers })
      .then(async (up) => {
        const out: Record<string, string> = {};
        for (const h of ["content-length", "content-range", "content-type"]) {
          const v = up.headers.get(h);
          if (v) out[h] = v;
        }
        // restic refuses a ranged read whose Content-Length isn't the length it asked for ("partial out of bounds
        // read", which it doesn't retry), and through the tunnel a 206 can come chunked, without one (found
        // 2026-11-13). Its Content-Range says how long it is.
        const part = /^bytes (\d+)-(\d+)\//.exec(out["content-range"] ?? "");
        if (up.status === 206 && part) out["content-length"] = String(Number(part[2]) - Number(part[1]) + 1);
        res.writeHead(up.status, out);
        if (!up.body) {
          res.end();
          return;
        }
        Readable.fromWeb(up.body as never).pipe(res);
      })
      .catch(() => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
